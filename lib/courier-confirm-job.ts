/**
 * courier-confirm-job.ts
 * The daily job (Vercel Cron, /api/cron/courier-confirmations): for every
 * scope, finish what the courier handover left waiting.
 *
 *  1. Signed copies not all filed (OneDrive was down) — file them; the email
 *     follows by itself once they are.
 *  2. A first email that has not gone: never tried, no address yet (one may
 *     have been added), failed (up to MAX_AUTO_ATTEMPTS), or a stale claim.
 *
 * There is no reminder email any more (removed 2026-11-12: customers were not
 * answering them and they ran up the Brevo bill), and since 2026-11-18 nothing
 * waits on the customer at all — a sheet is complete when the courier signs.
 *
 * Bounded by a time budget so one slow OneDrive never runs the function out;
 * whatever is left is the next day's work (or the office's Send).
 */

import type { CourierStatus, EmailStatus } from "@prisma/client";
import { UNSAFE_unscopedPrisma } from "./db-scoped";
import { fileCourierSheet } from "./courier-collect";
import { MAX_AUTO_ATTEMPTS, sendCourierConfirmation } from "./courier-confirm";
import { COURIER_COMPLETED_STATUSES } from "./courier-sheet";

const BATCH = 200;
/** Of BATCH, at most this many customers still waiting on an address. */
const NO_ADDRESS_SHARE = 50;
const STALE_CLAIM_MS = 2 * 60 * 1000;

export interface JobSummary {
  looked: number;
  filed: number;
  sent: number;
  failed: number;
  /** Rows left for the next run because the time budget ran out. */
  deferred: number;
}

export async function runCourierConfirmationJob(now = new Date(), budgetMs = 45_000): Promise<JobSummary> {
  const started = Date.now();
  // SCOPE-EXEMPT: the scheduled job serves every scope and has no session.
  // It only picks row ids here (sheets and customers); each is then handled
  // through its own scope's client, exactly as the office's own actions would be.
  // Emails are per customer (a sheet may carry several since 2026-12-08), so
  // what is due is read off the customers; a sheet the previous bundle wrote
  // with no customer rows is read off the sheet, as before.
  const stale = new Date(now.getTime() - STALE_CLAIM_MS);
  // To try again: never tried, failed (up to MAX_AUTO_ATTEMPTS), a stale claim.
  const retry = [
    { emailStatus: "NOT_SENT" as EmailStatus },
    { emailStatus: "FAILED" as EmailStatus, emailAttempts: { lt: MAX_AUTO_ATTEMPTS } },
    { emailStatus: "SENDING" as EmailStatus, emailLastAttemptAt: { lt: stale } },
  ];
  const noAddressYet = { emailStatus: "NO_EMAIL" as EmailStatus };
  const completed = { in: [...COURIER_COMPLETED_STATUSES] as CourierStatus[] };
  const sendable = { courierSheet: { status: completed, filingCompletedAt: { not: null } } };
  // Customers waiting on an address (NO_EMAIL) stay due until a contact is
  // fixed, so they get their own share of the batch, least recently tried
  // first (each try moves updatedAt) — and so do the retries: a pile of
  // NO_EMAIL customers must never crowd a failed send out for good.
  const [sheets, retries, noAddress] = await Promise.all([
    UNSAFE_unscopedPrisma.courierTripSheet.findMany({
      where: {
        status: completed,
        OR: [
          { filingCompletedAt: null, driverSignature: { not: null } },
          { filingCompletedAt: { not: null }, customers: { none: {} }, OR: [...retry, noAddressYet] },
        ],
      },
      orderBy: { collectedAt: "asc" },
      take: BATCH,
      select: { id: true, tenantId: true, filingCompletedAt: true },
    }),
    UNSAFE_unscopedPrisma.courierTripSheetCustomer.findMany({
      where: { ...sendable, OR: retry },
      orderBy: { updatedAt: "asc" },
      take: BATCH,
      select: { id: true, tenantId: true, courierSheetId: true },
    }),
    UNSAFE_unscopedPrisma.courierTripSheetCustomer.findMany({
      where: { ...sendable, ...noAddressYet },
      orderBy: { updatedAt: "asc" },
      take: NO_ADDRESS_SHARE,
      select: { id: true, tenantId: true, courierSheetId: true },
    }),
  ]);
  type Row = { id: string; tenantId: string; filingCompletedAt: Date | null; customerId?: string };
  const forCustomer = (c: { id: string; tenantId: string; courierSheetId: string }): Row => ({
    id: c.courierSheetId,
    tenantId: c.tenantId,
    filingCompletedAt: new Date(),
    customerId: c.id,
  });
  // Filing and retries first, but never past the NO_EMAIL share.
  const rows: Row[] = [
    ...[...sheets, ...retries.map(forCustomer)].slice(0, BATCH - noAddress.length),
    ...noAddress.map(forCustomer),
  ];

  const summary: JobSummary = { looked: rows.length, filed: 0, sent: 0, failed: 0, deferred: 0 };
  for (const [i, row] of rows.entries()) {
    if (Date.now() - started > budgetMs) {
      summary.deferred = rows.length - i;
      break;
    }
    try {
      if (!row.filingCompletedAt) {
        const filing = await fileCourierSheet(row.tenantId, row.id, "Daily check");
        if (filing.complete) summary.filed++;
        else summary.failed++;
      } else {
        const r = await sendCourierConfirmation(row.tenantId, row.id, { userName: "Daily check", customerId: row.customerId });
        if (r.outcome === "sent") summary.sent++;
        else if (r.outcome === "failed") summary.failed++;
      }
    } catch (err) {
      summary.failed++;
      console.error(`[courier-confirm-job] Sheet ${row.id}:`, err);
    }
  }
  return summary;
}
