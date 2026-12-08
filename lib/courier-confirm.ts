/**
 * courier-confirm.ts
 * The customer's side of a courier delivery: the email telling them their
 * invoices were collected by a courier — which courier, which driver, which
 * waybills — with the signed copies attached. It is a delivery confirmation,
 * like the one a customer gets when one of our own drivers delivers: the
 * customer is asked for nothing (user decision, 2026-11-18). The sheet is
 * complete the moment the courier driver signs; there is no Confirm received
 * and no reminder (removed 2026-11-12). The office's Resend is the only way a
 * second email goes.
 *
 * The email goes out by itself once every signed copy is filed (it carries
 * them). Like the delivery confirmation, nothing here throws and nothing here
 * can undo the handover: a failure is recorded on the sheet and picked up by
 * the office's Send or the daily job (lib/courier-confirm-job.ts). Sending
 * CLAIMS the sheet first with the same lease as Stop.emailStatus, so the
 * automatic send, the daily job and the office's Send never double-mail.
 *
 * ── Links already sent ────────────────────────────────────────────────────
 * Emails sent before 2026-11-18 carry a /delivery/<token> link (30 days). The
 * page still opens, read-only, showing the delivery; nothing confirms any
 * more and no new link is issued. The token is looked up by its SHA-256
 * (`confirmTokenHash`) and is the credential, the way a session token is: the
 * scope is the scope of the row it finds. Once the last link has expired the
 * page, the lookup and the token columns can go (expand/contract).
 */

import crypto from "crypto";
import { after } from "next/server";
import { scopedPrisma, UNSAFE_unscopedPrisma } from "./db-scoped";
import { logAudit } from "./audit";
import { sendCourierDispatch } from "./email";
import { readSignedPdf } from "./delivery-notify";
import { readDispatchCompany } from "./config";
import {
  COURIER_ACTIVE_STATUSES,
  COURIER_COMPLETED_STATUSES,
  companyKey,
  confirmationState,
  EMAIL_OVERDUE_MS,
  NEEDS_OFFICE,
  type ConfirmationState,
} from "./courier-sheet";
import { formatStampTime, STAMP_TIME_ZONE } from "./courier-stamp-text";
import { adoptOrphanLines, adoptSheetSend, rollUpCourierEmail } from "./courier-customers";

/** Failed emails the daily job retries by itself; past this, the office's Send. */
export const MAX_AUTO_ATTEMPTS = 5;
const STALE_CLAIM_MS = 2 * 60 * 1000;
/** Mail relays refuse large messages; copies past this are named instead of attached. */
const MAX_ATTACHMENT_BYTES = 15_000_000;

const COMPLETED = [...COURIER_COMPLETED_STATUSES];

// ─── Pure parts ──────────────────────────────────────────────────────────

/** The lookup hash, or null when the string cannot be one of our tokens. */
export function hashConfirmToken(token: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(token ?? ""))) return null;
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** "22 Nov 2026" in Johannesburg. */
export function formatDay(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: STAMP_TIME_ZONE, day: "numeric", month: "short", year: "numeric" }).format(d);
}

// ─── Sending ─────────────────────────────────────────────────────────────

export type CourierEmailOutcome =
  | "sent"
  | "failed"
  | "no_email"
  | "already_sent"
  | "in_flight"
  /** Not collected yet, or its signed copies are not all filed. */
  | "not_ready"
  | "not_found"
  /** A Resend that names no customer on a several-customer sheet (a tab on the previous bundle). */
  | "choose_customer"
  /** Not tried: the automatic send ran out of its time budget first. */
  | "deferred";

export interface CourierEmailResult {
  outcome: CourierEmailOutcome;
  recipient?: string;
  error?: string;
  /** One entry per customer tried, when the sheet has several. */
  customers?: { customerId: string; customerName: string; outcome: CourierEmailOutcome; recipient?: string; error?: string }[];
}

const SHEET_SELECT = {
  id: true,
  status: true,
  courierSheetNo: true,
  courierCompany: true,
  courierDriverName: true,
  dispatchCompany: true,
  parcels: true,
  collectedAt: true,
  filingCompletedAt: true,
  customers: {
    orderBy: { position: "asc" as const },
    select: { id: true, customerName: true, contactId: true, emailStatus: true, emailRecipient: true },
  },
  invoices: {
    orderBy: { lineNo: "asc" as const },
    select: { invoiceNo: true, signedAt: true, signedFileName: true, waybillNo: true, parcels: true, customerId: true },
  },
} as const;

type SheetForEmail = NonNullable<Awaited<ReturnType<typeof readSheetForEmail>>>;
type CustomerForEmail = SheetForEmail["customers"][number];

const readSheetForEmail = (tenantId: string, id: string) =>
  scopedPrisma(tenantId).courierTripSheet.findFirst({ where: { id }, select: SHEET_SELECT });

/**
 * Who the email goes to, as of now: the linked contact, else the one whose
 * company name matches exactly (never fuzzily — an email goes to it). Read
 * at send time, so an address added after the handover is the one used.
 */
async function resolveRecipient(tenantId: string, customer: { contactId: string | null; customerName: string }) {
  const db = scopedPrisma(tenantId);
  if (customer.contactId) {
    const c = await db.contact.findFirst({
      where: { id: customer.contactId, deletedAt: null },
      select: { id: true, email: true, contactPerson: true },
    });
    return c ? { contactId: c.id, email: c.email?.trim() || null, contactPerson: c.contactPerson } : null;
  }
  const key = companyKey(customer.customerName);
  const named = (
    await db.contact.findMany({ where: { deletedAt: null }, select: { id: true, companyName: true, email: true, contactPerson: true } })
  ).filter((c) => companyKey(c.companyName) === key);
  const c = named.find((x) => x.email?.trim()) ?? named[0];
  return c ? { contactId: c.id, email: c.email?.trim() || null, contactPerson: c.contactPerson } : null;
}

/**
 * Send (or with `force`, re-send) the customers' emails for one completed
 * sheet — every customer's, or only `customerId`'s. Each customer is sent
 * only its own invoices, waybills, parcels and signed copies (a sheet may
 * carry several customers since 2026-12-08). Never throws.
 */
export async function sendCourierConfirmation(
  tenantId: string,
  id: string,
  opts: {
    force?: boolean;
    userName?: string | null;
    customerId?: string | null;
    /** No customer is started after this long (the automatic send, inside its request's time). */
    budgetMs?: number;
  } = {}
): Promise<CourierEmailResult> {
  const startedAt = Date.now();
  try {
    await adoptOrphanLines(tenantId, id);
    await adoptSheetSend(tenantId, id);
    const sheet = await readSheetForEmail(tenantId, id);
    if (!sheet) return { outcome: "not_found" };
    // DELIVERED: a sheet a customer confirmed before confirming was retired —
    // completed all the same, and the office may still resend its email.
    if (!(COMPLETED as string[]).includes(sheet.status) || !sheet.filingCompletedAt) return { outcome: "not_ready" };

    const targets = opts.customerId ? sheet.customers.filter((c) => c.id === opts.customerId) : sheet.customers;
    // Another sheet's (or scope's) customer is not on this one.
    if (targets.length === 0) return { outcome: "not_found" };
    // A Resend re-mails what already went: on a several-customer sheet it
    // must say whose, or every customer is mailed again.
    if (opts.force && !opts.customerId && sheet.customers.length > 1) return { outcome: "choose_customer" };

    const results: NonNullable<CourierEmailResult["customers"]> = [];
    for (const customer of targets) {
      // Out of time: the rest stay as they are (not sent) rather than be cut
      // off mid-send by the platform. The daily job sends them, the office's
      // Send can now, and the dashboard lists them once overdue.
      if (opts.budgetMs !== undefined && results.length > 0 && Date.now() - startedAt > opts.budgetMs) {
        results.push({ customerId: customer.id, customerName: customer.customerName, outcome: "deferred" });
        continue;
      }
      const r = await sendToCustomer(tenantId, sheet, customer, opts);
      results.push({ customerId: customer.id, customerName: customer.customerName, ...r });
      // After each one, not once at the end: a run cut short (the function's
      // time limit) still leaves the sheet showing what went.
      await rollUpCourierEmail(tenantId, id);
    }

    if (results.length === 1) return { ...results[0], customers: undefined };
    // Several: the one the office must hear about first.
    const rank: CourierEmailOutcome[] = ["failed", "no_email", "in_flight", "deferred", "sent", "already_sent"];
    const outcome = rank.find((o) => results.some((r) => r.outcome === o)) ?? results[0].outcome;
    const first = results.find((r) => r.outcome === outcome);
    return { outcome, recipient: first?.recipient, error: first?.error, customers: results };
  } catch (err) {
    console.error(`[courier-confirm] Sheet ${id}:`, err);
    return { outcome: "failed", error: err instanceof Error ? err.message : "Unknown error" };
  }
}

/** One customer's email: claim, build from that customer's invoices only, send, record. Never throws. */
async function sendToCustomer(
  tenantId: string,
  sheet: SheetForEmail,
  customer: CustomerForEmail,
  opts: { force?: boolean; userName?: string | null }
): Promise<{ outcome: CourierEmailOutcome; recipient?: string; error?: string }> {
  const db = scopedPrisma(tenantId);
  const id = customer.id;
  try {
    // Before the address is looked up: a customer already emailed stays SENT
    // even if its contact has lost the address since (a send for the sheet's
    // other customers comes through here too).
    if (customer.emailStatus === "SENT" && !opts.force) {
      return { outcome: "already_sent", recipient: customer.emailRecipient ?? undefined };
    }
    const recipient = await resolveRecipient(tenantId, customer);
    if (recipient && recipient.contactId !== customer.contactId) {
      await db.courierTripSheetCustomer.updateMany({ where: { id }, data: { contactId: recipient.contactId } });
    }
    if (!recipient?.email) {
      // Not a failure to retry: no resend invents an address. A customer
      // already emailed stays SENT (a Resend after its contact lost the
      // address must not turn a delivered email into one waiting to go).
      await db.courierTripSheetCustomer.updateMany({
        where: { id, emailStatus: { notIn: ["SENDING", "SENT"] } },
        data: { emailStatus: "NO_EMAIL", emailError: null, customerEmail: null },
      });
      return { outcome: "no_email" };
    }

    // ── Claim ──
    const claimable: Record<string, unknown>[] = [
      { emailStatus: { in: ["NOT_SENT", "FAILED", "NO_EMAIL"] } },
      { emailStatus: "SENDING", OR: [{ emailLastAttemptAt: null }, { emailLastAttemptAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) } }] },
    ];
    if (opts.force) claimable.push({ emailStatus: "SENT" });
    const claim = await db.courierTripSheetCustomer.updateMany({
      where: { id, courierSheet: { status: { in: COMPLETED } }, OR: claimable },
      data: { emailStatus: "SENDING", emailLastAttemptAt: new Date(), emailAttempts: { increment: 1 }, customerEmail: recipient.email },
    });
    if (claim.count === 0) return { outcome: "in_flight", recipient: recipient.email };

    // ── Build and send: this customer's invoices, nobody else's ──
    const own = sheet.invoices.filter((i) => i.customerId === id);
    const attachments: { filename: string; content: Buffer }[] = [];
    const notAttached: string[] = [];
    let bytes = 0;
    for (const inv of own) {
      const pdf = inv.signedAt && inv.signedFileName ? await readSignedPdf(tenantId, inv.signedFileName) : undefined;
      if (pdf && bytes + pdf.content.length <= MAX_ATTACHMENT_BYTES) {
        attachments.push(pdf);
        bytes += pdf.content.length;
      } else {
        notAttached.push(inv.invoiceNo);
      }
    }
    const companyName = sheet.dispatchCompany || (await readDispatchCompany(tenantId)) || "Signex";
    const { waybills, parcels } = consignmentOf(
      own,
      sheet.customers.length === 1 ? sheet.parcels : null,
      unsplittableWaybills(sheet.invoices)
    );

    const result = await sendCourierDispatch({
      customerEmail: recipient.email,
      customerName: customer.customerName,
      contactPerson: recipient.contactPerson ?? undefined,
      companyName,
      courierCompany: sheet.courierCompany || "the courier",
      courierDriverName: sheet.courierDriverName ?? undefined,
      courierSheetNo: sheet.courierSheetNo,
      waybills,
      parcels,
      invoiceNos: own.map((i) => i.invoiceNo),
      collectedAt: formatStampTime(sheet.collectedAt ?? new Date()),
      attachments,
      notAttached,
    });

    const forWhom = sheet.customers.length > 1 ? ` for ${customer.customerName}` : "";
    if (result.success) {
      await db.courierTripSheetCustomer.updateMany({
        where: { id },
        data: { emailStatus: "SENT", emailSentAt: new Date(), emailRecipient: recipient.email, emailError: null },
      });
      await logAudit({
        action: "STATUS_CHANGE",
        entity: "courier_sheet",
        entityId: sheet.id,
        userName: opts.userName ?? undefined,
        details: `${customer.emailStatus === "SENT" ? "Confirmation email sent again" : "Confirmation email sent"}${forWhom} to ${recipient.email} (${attachments.length} signed cop${attachments.length === 1 ? "y" : "ies"} attached)`,
        tenantId,
      });
      return { outcome: "sent", recipient: recipient.email };
    }

    const error = result.error ?? "The mail server rejected the message";
    await db.courierTripSheetCustomer.updateMany({ where: { id }, data: { emailStatus: "FAILED", emailError: error } });
    return { outcome: "failed", recipient: recipient.email, error };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Unknown error";
    console.error(`[courier-confirm] Sheet ${sheet.id}, customer ${id}:`, err);
    try {
      await db.courierTripSheetCustomer.updateMany({ where: { id, emailStatus: "SENDING" }, data: { emailStatus: "FAILED", emailError: error } });
    } catch {
      // The lease lets the office retry regardless.
    }
    return { outcome: "failed", error };
  }
}

/**
 * One customer's waybills (sheet order) and parcels (every counted row of
 * theirs added up, as the sheet's total is). `fallbackParcels`: the sheet's
 * own total, used for a one-customer sheet whose rows give no count.
 */
export function consignmentOf(
  invoices: { waybillNo: string; parcels: number | null }[],
  fallbackParcels: number | null = null,
  /**
   * Waybills shared with another customer on the sheet whose rows do not all
   * carry a count: the 1–2 parcels written on one row are packed for both,
   * so no count can be told to either. Parcels are then left out.
   */
  unsplittable: Set<string> = new Set()
): { waybills: string[]; parcels: number | null } {
  const waybills = [...new Set(invoices.map((i) => i.waybillNo).filter(Boolean))];
  if (waybills.some((w) => unsplittable.has(w))) return { waybills, parcels: null };
  const counted = invoices.filter((i) => i.parcels !== null);
  const parcels = counted.length ? counted.reduce((sum, i) => sum + i.parcels!, 0) : fallbackParcels;
  return { waybills, parcels };
}

/**
 * Waybills on more than one customer's rows where some row has no count —
 * whose parcels cannot be divided between those customers.
 */
export function unsplittableWaybills(
  invoices: { waybillNo: string; parcels: number | null; customerId: string | null }[]
): Set<string> {
  const byWaybill = new Map<string, { customers: Set<string | null>; blank: boolean }>();
  for (const i of invoices) {
    const w = byWaybill.get(i.waybillNo) ?? { customers: new Set(), blank: false };
    w.customers.add(i.customerId);
    if (i.parcels === null) w.blank = true;
    byWaybill.set(i.waybillNo, w);
  }
  return new Set([...byWaybill].filter(([, w]) => w.customers.size > 1 && w.blank).map(([waybill]) => waybill));
}

/**
 * The automatic send runs after a response that has already spent some of
 * its 60 s (filing every signed copy): no customer is started after this.
 */
export const AUTO_SEND_BUDGET_MS = 25_000;

/**
 * Send the email after the response, falling back to inline where there is
 * no request to defer past (after() throws there) — as
 * scheduleDeliveryConfirmation.
 */
export async function scheduleCourierConfirmation(tenantId: string, id: string, customerId?: string): Promise<void> {
  const run = async () => {
    const r = await sendCourierConfirmation(tenantId, id, { customerId, budgetMs: AUTO_SEND_BUDGET_MS });
    if (r.outcome === "failed") console.warn(`[courier-confirm] Email for sheet ${id} failed (${r.error}); the office can resend`);
  };
  try {
    after(run);
  } catch {
    await run();
  }
}

/**
 * Customers whose email waits for an address — sent as soon as one may exist
 * (a contact was saved). Only those customers: the sheet's others may have
 * FAILED past the daily job's cap, and a contact save must not mail them
 * again. Bounded; the daily job catches the rest.
 */
export async function scheduleWaitingCourierEmails(tenantId: string): Promise<void> {
  const db = scopedPrisma(tenantId);
  const waiting = { in: ["NO_EMAIL", "NOT_SENT"] as ("NO_EMAIL" | "NOT_SENT")[] };
  const sendable = { status: { in: COMPLETED }, filingCompletedAt: { not: null } };
  const [customers, legacy] = await Promise.all([
    db.courierTripSheetCustomer.findMany({
      where: { courierSheet: sendable, emailStatus: waiting },
      orderBy: { updatedAt: "asc" },
      select: { id: true, courierSheetId: true },
      take: 20,
    }),
    // Written by the previous bundle, with no customer rows yet: one customer.
    db.courierTripSheet.findMany({
      where: { ...sendable, customers: { none: {} }, emailStatus: waiting },
      select: { id: true },
      take: 20,
    }),
  ]);
  for (const c of customers) await scheduleCourierConfirmation(tenantId, c.courierSheetId, c.id);
  for (const s of legacy) await scheduleCourierConfirmation(tenantId, s.id);
}

// ─── Links already sent (read-only) ──────────────────────────────────────

export interface DeliveryView {
  companyName: string;
  customerName: string;
  courierSheetNo: string;
  courierCompany: string | null;
  courierDriverName: string | null;
  waybills: string[];
  parcels: number | null;
  invoiceNos: string[];
  collectedAt: string;
}

export type DeliveryLookup =
  | { state: "not_found" }
  | { state: "expired"; companyName: string }
  | { state: "open"; view: DeliveryView };

/** What an older email's link shows. Read-only: nothing is confirmed. */
export async function readDelivery(token: string, now = new Date()): Promise<DeliveryLookup> {
  const hash = hashConfirmToken(token);
  if (!hash) return { state: "not_found" };
  // SCOPE-EXEMPT: the link is the credential (no session exists on a
  // customer's visit), like a session token check. It finds exactly one row
  // by a 256-bit secret; everything after is done in that row's own scope.
  const row = await UNSAFE_unscopedPrisma.courierTripSheet.findUnique({
    where: { confirmTokenHash: hash },
    select: { id: true, tenantId: true },
  });
  if (!row) return { state: "not_found" };
  const sheet = await scopedPrisma(row.tenantId).courierTripSheet.findFirst({
    where: { id: row.id },
    select: {
      courierSheetNo: true,
      customerName: true,
      courierCompany: true,
      courierDriverName: true,
      dispatchCompany: true,
      waybills: true,
      parcels: true,
      collectedAt: true,
      confirmTokenExpiresAt: true,
      invoices: { orderBy: { lineNo: "asc" }, select: { invoiceNo: true } },
    },
  });
  if (!sheet) return { state: "not_found" };
  const companyName = sheet.dispatchCompany || (await readDispatchCompany(row.tenantId)) || "Signex";
  if (!sheet.confirmTokenExpiresAt || sheet.confirmTokenExpiresAt <= now) return { state: "expired", companyName };
  return {
    state: "open",
    view: {
      companyName,
      customerName: sheet.customerName,
      courierSheetNo: sheet.courierSheetNo,
      courierCompany: sheet.courierCompany,
      courierDriverName: sheet.courierDriverName,
      waybills: sheet.waybills,
      parcels: sheet.parcels,
      invoiceNos: sheet.invoices.map((i) => i.invoiceNo),
      collectedAt: formatStampTime(sheet.collectedAt ?? now),
    },
  };
}

// ─── The office's view ───────────────────────────────────────────────────

export interface CourierAttentionItem {
  id: string;
  courierSheetNo: string;
  customerName: string;
  /** NEEDS_ATTENTION before the handover, else what still follows it. */
  state: "needs_attention" | ConfirmationState;
}

export interface CourierOverview {
  needsAttention: number;
  awaitingCollection: number;
  /** Signed for by the courier since the start of today. */
  completedToday: number;
  /** Still open: needs attention + awaiting collection — the nav badge. */
  active: number;
  /** What the office has to act on: fixes before the handover, copies not filed, emails not sent. */
  attention: number;
  items: CourierAttentionItem[];
  /** For dashboards on the previous bundle: nothing awaits a confirmation now. */
  awaitingConfirmation: 0;
  /** For dashboards on the previous bundle: the same figure as completedToday. */
  confirmedToday: number;
}

/**
 * The scope's courier sheets as the dashboard card and the branch overview
 * read them. Database only (the dashboard is polled all day) and scoped.
 * Completed sheets are read only while something still follows them — the
 * card used to read every collected sheet ever, waiting for a confirmation.
 */
export async function courierOverview(tenantId: string, todayStart: Date): Promise<CourierOverview> {
  const db = scopedPrisma(tenantId);
  const [grouped, completedToday, open, followUps] = await Promise.all([
    db.courierTripSheet.groupBy({
      by: ["status"],
      where: { status: { in: [...COURIER_ACTIVE_STATUSES] } },
      _count: { _all: true },
    }),
    db.courierTripSheet.count({ where: { status: { in: COMPLETED }, collectedAt: { gte: todayStart } } }),
    db.courierTripSheet.findMany({
      where: { status: "NEEDS_ATTENTION" },
      orderBy: { sheetDate: "asc" },
      take: 8,
      select: { id: true, courierSheetNo: true, customerName: true },
    }),
    db.courierTripSheet.findMany({
      where: {
        status: { in: COMPLETED },
        OR: [
          { filingCompletedAt: null },
          { emailStatus: { in: ["FAILED", "NO_EMAIL"] } },
          // Still not out well after filing (confirmationState: overdue).
          { emailStatus: { in: ["NOT_SENT", "SENDING"] }, filingCompletedAt: { lt: new Date(Date.now() - EMAIL_OVERDUE_MS) } },
        ],
      },
      orderBy: { collectedAt: "asc" },
      take: 500,
      select: { id: true, courierSheetNo: true, customerName: true, status: true, filingCompletedAt: true, emailStatus: true },
    }),
  ]);

  const count = (s: string) => grouped.find((g) => g.status === s)?._count._all ?? 0;
  const needsAttention = count("NEEDS_ATTENTION");
  const awaitingCollection = count("AWAITING_COLLECTION");
  const items: CourierAttentionItem[] = open.map((r) => ({ ...r, state: "needs_attention" }));
  let followUpCount = 0;
  for (const r of followUps) {
    const state = confirmationState(r);
    if (!state || !NEEDS_OFFICE.includes(state)) continue;
    followUpCount++;
    items.push({ id: r.id, courierSheetNo: r.courierSheetNo, customerName: r.customerName, state });
  }
  return {
    needsAttention,
    awaitingCollection,
    completedToday,
    active: needsAttention + awaitingCollection,
    attention: needsAttention + followUpCount,
    items: items.slice(0, 8),
    awaitingConfirmation: 0,
    confirmedToday: completedToday,
  };
}
