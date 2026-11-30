/**
 * The invoice folder as the office's screens read it: the Invoices tab and the
 * invoice picker (lib/invoice-picker.ts) both start here, so they list the
 * same files and agree on what each one is.
 *
 *   1. The files — from the folder index (lib/invoice-index.ts, no Graph) once
 *      its first pass is done, else by listing the folder as it always was. A
 *      folder that cannot be read throws InvoiceFolderUnreadable, never an
 *      empty list: "0 invoices" would be shown as fact.
 *   2. Their registry rows (lib/invoice-registry.ts) — the invoice date and
 *      customer. A file with no row yet gets one here ("fill": a listing never
 *      re-points an invoice at another copy of itself), and headers not read
 *      yet are read after the response.
 *
 * Both schedule the background looks (index catch-up, header reading) the tab
 * already scheduled; each is claimed per scope, so a second caller inside the
 * window costs one conditional update.
 */

import { getInvoiceFolderPath, listInvoiceFiles, InvoiceFolderUnreadable, type InvoiceFile } from "./invoices";
import { getCloudAccountStatus } from "./microsoft-graph";
import { readInvoiceIndex, type InvoiceIndexStatus } from "./invoice-index";
import { after } from "next/server";
import { INVOICE_INDEX_SYNC_LEASE_MS, scheduleInvoiceIndexSync, syncInvoiceIndex } from "./invoice-index-sync";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo, type InvoiceNoPattern } from "./invoice-number";
import { ensureInvoices, scheduleInvoiceHeaders } from "./invoice-registry";
import { scopedPrisma } from "./db-scoped";

export interface InvoiceFolderListing {
  files: InvoiceFile[];
  index: InvoiceIndexStatus;
  isOneDrive: boolean;
  /** What the screen names as the folder. */
  folderLabel: string;
  pattern: InvoiceNoPattern;
}

/**
 * How long a screen that asked for a fresh listing waits for OneDrive's
 * "what changed" before answering from the index as it stands. Usually one
 * small request well under a second; the wait only caps a slow Graph.
 */
export const FRESH_CHECK_WAIT_MS = 4_000;

/**
 * Ask OneDrive what changed, now, before the index is read — so a PDF the
 * accounting software saved a moment ago is in the list the office is
 * building a trip from, not two minutes later.
 *
 * Only for an index whose first pass is complete (until then the screens list
 * the folder itself, which is already current, and a first pass belongs to
 * the background with its longer budget). Claimed with the Sync button's short
 * lease, so a picker's searches cost at most one request per few seconds per
 * scope. A slow check is left to finish after the response; the index is read
 * as it stands. Never throws: a failed check is recorded on the account (the
 * tab shows "Last check failed") and the last-seen list is still served.
 */
async function checkFolderBeforeRead(tenantId: string): Promise<void> {
  const account = await scopedPrisma(tenantId).cloudAccount.findFirst({
    where: { provider: "onedrive" },
    select: { invoiceFolderItemId: true, invoiceIndexFolderId: true, invoiceIndexReadyAt: true },
  });
  const ready =
    !!account?.invoiceFolderItemId &&
    !!account.invoiceIndexReadyAt &&
    account.invoiceIndexFolderId === account.invoiceFolderItemId;
  if (!ready) return;

  const look = syncInvoiceIndex(tenantId, { minIntervalMs: INVOICE_INDEX_SYNC_LEASE_MS, budgetMs: FRESH_CHECK_WAIT_MS }).catch(
    (err) => console.error(`Invoice folder check before read failed for scope ${tenantId}:`, err)
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    look.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), FRESH_CHECK_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (late) {
    try {
      after(() => look); // let it finish, and save its progress
    } catch {
      // No request scope.
    }
  }
}

/**
 * The invoice folder's files. `startedAt` is when the request began: what is
 * left of a 60s function after the listing is the index catch-up's budget.
 */
export async function readInvoiceFolderListing(
  tenantId: string,
  startedAt = Date.now(),
  /**
   * false: schedule no look at the folder after the response. The Invoices
   * tab's automatic reload passes it — the look that moved its stamp has
   * just run (lib/invoice-folder-autosync.ts).
   */
  {
    background = true,
    fresh = false,
  }: {
    background?: boolean;
    /**
     * Bring a complete index up to date before reading it (checkFolderBeforeRead):
     * the screens a trip is built from — the invoice picker, the Invoices tab
     * opening or Sync — must show what is in OneDrive now.
     */
    fresh?: boolean;
  } = {}
): Promise<InvoiceFolderListing> {
  const cloudStatus = await getCloudAccountStatus(tenantId);
  const isOneDrive = !!cloudStatus?.invoiceFolderItemId;
  if (isOneDrive && fresh) await checkFolderBeforeRead(tenantId);

  // The folder as the index last saw it — no Graph at all. Until the index
  // has finished its first pass, or after another folder is chosen, the
  // folder is listed here as it always was.
  const [indexed, folderPath, pattern] = await Promise.all([
    isOneDrive ? readInvoiceIndex(tenantId) : null,
    getInvoiceFolderPath(tenantId),
    readInvoiceNoPattern(tenantId),
  ]);
  const index: InvoiceIndexStatus = indexed?.status ?? { state: "off", syncedAt: null, error: null };

  let files: InvoiceFile[];
  if (indexed?.files) {
    files = indexed.files;
  } else {
    try {
      files = await listInvoiceFiles(tenantId, { strict: true });
    } catch (err) {
      if (err instanceof InvoiceFolderUnreadable && isOneDrive) scheduleInvoiceIndexSync(tenantId, 40_000);
      throw err;
    }
  }
  // Catch up with the folder after the response: usually one small request,
  // the whole first pass on a branch that has none yet. Progress is saved
  // page by page.
  if (isOneDrive && background) {
    scheduleInvoiceIndexSync(tenantId, Math.max(10_000, 50_000 - (Date.now() - startedAt)));
  }

  return {
    files,
    index,
    isOneDrive,
    folderLabel: isOneDrive ? `OneDrive: ${cloudStatus!.invoiceFolderPath}` : folderPath,
    pattern,
  };
}

export const INVOICE_RECORD_SELECT = {
  id: true,
  invoiceNoNormalized: true,
  pdfFilename: true,
  customerName: true,
  deliverToName: true,
  billToName: true,
  invoiceDate: true,
  headerSource: true,
  headerError: true,
  isStub: true,
} as const;

export interface InvoiceRecordRow {
  id: string;
  invoiceNoNormalized: string;
  pdfFilename: string | null;
  customerName: string | null;
  deliverToName: string | null;
  billToName: string | null;
  invoiceDate: Date | null;
  headerSource: string | null;
  headerError: string | null;
  isStub: boolean;
}

/**
 * Every listed file's registry row, by normalized number. Only files that
 * need it are registered — no row yet, or a row with no PDF recorded (a stub
 * whose PDF has turned up) — not every file on every load.
 */
export async function registerListedInvoices(
  tenantId: string,
  files: InvoiceFile[],
  pattern: InvoiceNoPattern,
  /**
   * Read headers not read yet, after the response. A caller answering every
   * keystroke (the picker's search) asks only on its opening request: a read
   * that fails spends one of an invoice's few attempts.
   */
  { readHeaders = true }: { readHeaders?: boolean } = {}
): Promise<Map<string, InvoiceRecordRow>> {
  const db = scopedPrisma(tenantId);
  const read = async () =>
    new Map<string, InvoiceRecordRow>(
      (await db.invoice.findMany({ select: INVOICE_RECORD_SELECT })).map((r) => [r.invoiceNoNormalized, r])
    );

  let byKey = await read();
  const needRow = files.filter((f) => {
    const key = normalizeInvoiceNo(f.name, pattern);
    if (!key) return false; // no number in the name: never gets a row
    const r = byKey.get(key);
    return !r || !r.pdfFilename;
  });
  if (needRow.length > 0) {
    await ensureInvoices(
      tenantId,
      needRow.map((f) => ({ invoiceNo: f.name, pdfFilename: f.filename })),
      pattern,
      { fileAuthority: "fill" }
    );
    byKey = await read();
  }
  // Headers not read yet are read after the response — no screen waits on PDFs.
  if (readHeaders) scheduleInvoiceHeaders(tenantId, { limit: 25 });
  return byKey;
}
