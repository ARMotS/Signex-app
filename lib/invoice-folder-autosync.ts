/**
 * Keeps the invoice folder index — and the invoice registry that reports read
 * — current every couple of minutes, without anyone opening the Invoices tab.
 *
 * Before this, the index caught up only when someone opened the Invoices tab
 * (or the invoice picker) or pressed Sync. A PDF the accounting software
 * dropped into OneDrive at 09:00 was in no list, total or report until then,
 * and its invoice date (what every date filter and report keys on) was read
 * only 25 at a time, per opening of the tab.
 *
 * No scheduler (Vercel Hobby runs crons once a day): the office's change-feed
 * poll (/api/sync, every 30–60 s from every open office tab) schedules a look
 * after its response. Two throttles keep that cheap:
 *
 *   - in memory, per instance: at most one scheduled look per scope per
 *     AUTO_SCHEDULE_MS, so nearly every poll costs nothing extra;
 *   - in the database, across instances: syncInvoiceIndex's claim on
 *     CloudAccount.invoiceCheckedAt, so many instances and tabs still cost
 *     one look per scope per interval.
 *
 * Three stages, in order (user decision, 2026-11-30: the index is complete
 * before any recheck begins):
 *
 *   1. NOT STARTED — no index for the folder configured now (a new branch, or
 *      another folder chosen in Settings). Nothing happens here: the first
 *      read of the Invoices tab (or the invoice picker) starts the first pass.
 *   2. FIRST PASS — started, not complete. Each look carries the pass on
 *      (about once a minute, with the time to itself: no header reads), until
 *      both the invoice folder and signed/ are read. The look that completes
 *      it registers every file in the registry.
 *   3. READY — the rechecks: one small delta request per scope every couple
 *      of minutes, then every indexed file with no registry row yet gets one
 *      (whoever found it: this look, the tab's own look, Sync, or a look
 *      cut off before it registered), then a few headers are read, so a
 *      branch's backlog of undated invoices drains while the office has
 *      Signex open.
 *
 * Nothing here can fail the poll that scheduled it.
 */

import { after } from "next/server";
import { scopedPrisma } from "./db-scoped";
import { readInvoiceIndex } from "./invoice-index";
import { INVOICE_INDEX_RECHECK_MS, syncInvoiceIndex, type InvoiceIndexSyncResult } from "./invoice-index-sync";
import { registerListedInvoices } from "./invoice-folder-listing";
import { readInvoiceNoPattern } from "./config";
import { fillInvoiceHeaders } from "./invoice-registry";

/** How often a READY index is rechecked while any office tab of the branch is open. */
export const INVOICE_AUTO_LOOK_MS = 2 * 60_000;
/** How often an instance schedules a look at all — a first pass moves on this often. */
export const AUTO_SCHEDULE_MS = INVOICE_INDEX_RECHECK_MS;
/** Headers read per recheck: ~600 an hour drains a big backlog in a working day. */
const AUTO_HEADER_LIMIT = 20;
/** A recheck is usually one request. */
const RECHECK_BUDGET_MS = 15_000;
/**
 * A first-pass look reads pages for this long, then saves where it got to. It
 * runs in the poll's after(), inside /api/sync's 60 s, and the look that
 * completes the pass still has the registry to fill.
 */
export const FIRST_PASS_BUDGET_MS = 30_000;
/**
 * No header read is STARTED after this much of the poll's 60 s: a scan sent
 * to Claude can take a while, and a read cut off by the time limit spends one
 * of the invoice's three attempts without recording why. What is left waits
 * for the next look.
 */
export const AUTO_HEADER_DEADLINE_MS = 30_000;
/**
 * …and a read still running at this point of the poll's 60 s is abandoned —
 * the Claude request cancelled — and its attempt handed back, so the
 * platform's time limit never cuts one off unrecorded.
 */
export const AUTO_HEADER_STOP_MS = 50_000;

export type AutomaticLookResult = InvoiceIndexSyncResult | { outcome: "not_started" };

/** When this instance last scheduled a look for each scope. */
const lastScheduled = new Map<string, number>();

/** New PDFs get their registry rows now, not when the tab is next opened. */
async function registerIndexedFiles(tenantId: string): Promise<void> {
  const [indexed, pattern] = await Promise.all([readInvoiceIndex(tenantId), readInvoiceNoPattern(tenantId)]);
  if (indexed.files) await registerListedInvoices(tenantId, indexed.files, pattern, { readHeaders: false });
}

/**
 * One automatic look, in whichever stage the scope's index is. Claimed per
 * scope (invoiceCheckedAt), so a second caller inside the interval is answered
 * "throttled" and does nothing else.
 */
export async function catchUpInvoiceFolder(tenantId: string, startedAt = Date.now()): Promise<AutomaticLookResult> {
  const account = await scopedPrisma(tenantId).cloudAccount.findFirst({
    where: { provider: "onedrive" },
    select: { invoiceFolderItemId: true, invoiceIndexFolderId: true, invoiceIndexReadyAt: true },
  });
  if (!account?.invoiceFolderItemId) return { outcome: "not_configured" };
  // syncInvoiceIndex stamps the folder on the account when it starts a pass,
  // so a different (or no) folder there means no pass for this one yet.
  if (account.invoiceIndexFolderId !== account.invoiceFolderItemId) return { outcome: "not_started" };

  if (!account.invoiceIndexReadyAt) {
    const result = await syncInvoiceIndex(tenantId, { minIntervalMs: INVOICE_INDEX_RECHECK_MS, budgetMs: FIRST_PASS_BUDGET_MS });
    // The pass just completed: everything in it is new to the registry. (This
    // look may have read only the last, empty page — so not `changed`.)
    if (result.outcome === "synced" && result.ready) await registerIndexedFiles(tenantId);
    return result;
  }

  const result = await syncInvoiceIndex(tenantId, { minIntervalMs: INVOICE_AUTO_LOOK_MS, budgetMs: RECHECK_BUDGET_MS });
  if (result.outcome !== "synced") return result;
  // Graph answered 410 and the pass started again: stage 2 from the next look.
  if (!result.ready) return result;
  // Every recheck, not only when this one saw a change: a change the tab's
  // own look or Sync picked up, or a registration cut off last time, would
  // otherwise wait for the tab to be opened. Cheap when nothing is missing —
  // registerListedInvoices writes only files with no row (two reads).
  try {
    await registerIndexedFiles(tenantId);
  } catch (err) {
    console.error(`Registering indexed invoices failed for scope ${tenantId}:`, err);
  }
  await fillInvoiceHeaders(tenantId, {
    limit: AUTO_HEADER_LIMIT,
    deadline: startedAt + AUTO_HEADER_DEADLINE_MS,
    stopBy: startedAt + AUTO_HEADER_STOP_MS,
  });
  return result;
}

/**
 * Schedule an automatic look after the current response, unless this instance
 * scheduled one for the scope within AUTO_SCHEDULE_MS. Returns whether it did.
 * Without a request scope (scripts, tests) it does nothing.
 */
export function scheduleAutomaticInvoiceLook(tenantId: string, now = Date.now()): boolean {
  const last = lastScheduled.get(tenantId);
  if (last !== undefined && now - last < AUTO_SCHEDULE_MS) return false;
  try {
    // The clock starts at the poll, not when after() runs: it is the poll's
    // function the time limit belongs to.
    after(() =>
      catchUpInvoiceFolder(tenantId, now).catch((err) =>
        console.error(`Automatic invoice folder look failed for scope ${tenantId}:`, err)
      )
    );
  } catch {
    return false; // No request scope.
  }
  lastScheduled.set(tenantId, now);
  return true;
}
