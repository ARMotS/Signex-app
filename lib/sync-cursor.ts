/**
 * Change-feed cursor.
 *
 * Clients poll for a cheap stamp describing the current state of their data and
 * refetch the real payload only when it moves. An idle tab therefore costs two
 * indexed aggregates rather than a full trip-sheet-with-stops read — which is
 * what makes polling affordable for a hundred drivers at once.
 *
 * ── Why a timestamp alone is not enough ───────────────────────────────────
 * MAX(updatedAt) misses deletions. Completing a trip sheet removes it and
 * cascades its stops away; none of that advances a maximum, and it can even
 * move it BACKWARDS when the newest row is the one deleted. A driver would sit
 * looking at stops that no longer exist.
 *
 * Pairing the maximum with a COUNT closes it:
 *   - a create or update advances the maximum;
 *   - a delete changes the count;
 *   - a delete of the newest row changes both.
 *
 * `updatedAt` is maintained by Prisma's @updatedAt and only ever moves forward
 * on write, so a state the client has already seen cannot reproduce a cursor it
 * has already seen.
 */

import { scopedPrisma } from "./db-scoped";

export interface SyncCursor {
  /**
   * Opaque. Clients MUST compare it for equality and nothing else — the shape
   * is free to change without a client release.
   */
  cursor: string;
  /** Number of trip sheets in view. Exposed for UI, not for change detection. */
  tripSheets: number;
  /** Number of stops in view. */
  stops: number;
  /** Number of collections in view. */
  collections: number;
}

interface TableStamp {
  max: Date | null;
  count: number;
}

/**
 * Pure formatting, split out so the cursor rules can be tested without a
 * database.
 *
 * Collections are a third table in the stamp rather than folded into the stop
 * one. A driver recording a collection outcome does not touch the stop row, so
 * without this the run sheet would keep showing a collection as outstanding —
 * and on another device, a collection an office correction had changed. The
 * cursor is opaque, so widening it needs no client release.
 */
export function formatCursor(
  tripSheets: TableStamp,
  stops: TableStamp,
  collections: TableStamp,
  /** The office's cursor only: courier sheets are no driver's work. */
  courier?: TableStamp
): string {
  const stamp = (t: TableStamp) => `${t.max ? t.max.getTime() : 0}.${t.count}`;
  const base = `${stamp(tripSheets)}-${stamp(stops)}-${stamp(collections)}`;
  return courier ? `${base}-${stamp(courier)}` : base;
}

/**
 * Build the cursor for one scope.
 *
 * @param tenantId The caller's scope. Required, as everywhere in lib/.
 * @param opts.driverId When set, narrows to that driver's own trip sheets and
 *   stops. Passing it for a DRIVER session is what stops one driver's signature
 *   from waking every other device in the fleet.
 */
export async function buildSyncCursor(
  tenantId: string,
  opts: { driverId?: string } = {}
): Promise<SyncCursor> {
  const db = scopedPrisma(tenantId);
  const { driverId } = opts;

  const [sheetAgg, stopAgg, collectionAgg, courierAgg] = await Promise.all([
    db.tripSheet.aggregate({
      where: driverId ? { driverId } : {},
      _max: { updatedAt: true },
      _count: true,
    }),
    db.stop.aggregate({
      // Filtering through the relation is safe across the scope boundary: the
      // composite foreign key makes a stop pointing at another scope's trip
      // sheet unrepresentable, and the scoped client has already constrained
      // the top level to this tenant.
      where: driverId ? { tripSheet: { driverId } } : {},
      _max: { updatedAt: true },
      _count: true,
    }),
    db.collection.aggregate({
      // Narrowed through the trip sheet, not through Collection.driverId: that
      // column records who COLLECTED and is null until someone has, so keying
      // on it would leave every outstanding collection out of the driver's own
      // cursor — the exact rows they are polling for.
      //
      // Archived collections (detached when their trip completed) still count
      // in the office's cursor; completion moves it anyway, because detaching
      // bumps their updatedAt. A driver's cursor drops them, through the same
      // relation filter, exactly as when they used to be deleted.
      where: driverId ? { tripSheet: { driverId } } : {},
      _max: { updatedAt: true },
      _count: true,
    }),
    // A customer confirming a courier delivery moves the office's dashboard;
    // a driver's cursor never carries it, so it wakes no phone.
    driverId ? Promise.resolve(null) : db.courierTripSheet.aggregate({ _max: { updatedAt: true }, _count: true }),
  ]);

  const tripSheets: TableStamp = {
    max: sheetAgg._max.updatedAt,
    count: sheetAgg._count,
  };
  const stops: TableStamp = {
    max: stopAgg._max.updatedAt,
    count: stopAgg._count,
  };
  const collections: TableStamp = {
    max: collectionAgg._max.updatedAt,
    count: collectionAgg._count,
  };

  return {
    cursor: formatCursor(
      tripSheets,
      stops,
      collections,
      courierAgg ? { max: courierAgg._max.updatedAt, count: courierAgg._count } : undefined
    ),
    tripSheets: tripSheets.count,
    stops: stops.count,
    collections: collections.count,
  };
}

/**
 * The Invoices tab's topic (`?watch=invoices` on /api/sync): what its list is
 * built from, so the tab reloads when — and only when — that moves.
 *
 *   - the invoice folder index (a PDF added, removed or signed — Signex's own
 *     writes are recorded the moment they succeed);
 *   - the invoice registry (a date or customer read off a PDF, a correction);
 *   - collections and credit notes (where each invoice's chain stands);
 *   - courier sheets (an invoice's Courier chip and delivery method).
 *
 * `checkedAt` / `error` say when the folder was last looked at. They change on
 * every automatic look without the list changing, so the page updates its
 * "Checked …" line from them and reloads only when `stamp` moves.
 *
 * Office only, and only for the tab watching it: nothing else pays for these
 * aggregates, and a new PDF wakes no other page.
 */
export interface InvoicesTopic {
  stamp: string;
  checkedAt: string | null;
  error: string | null;
}

/**
 * Built ONLY from what the list shows, never from updatedAt on Invoice,
 * Collection or CreditNote: those move on housekeeping that changes nothing on
 * screen — a header read claiming an invoice (headerAttempts), a collection
 * sheet check (sheetCheckedAt), the credit-note look re-checking live notes.
 * A stamp that moved with them reloaded the tab on nearly every poll, and each
 * reload asked for more header reads, which moved it again.
 *
 * So: counts of the fields the list renders (a date read, a customer named, a
 * PDF attached or detached), the decisions that set a chain status, quantity
 * SUMS (a corrected count changes no count), and updatedAt only on invoices
 * whose header is already read — no claim touches those (a read claims only
 * unread rows), so it moves for what does: a customer renamed by a later
 * trip sheet, a hand correction.
 */
export async function buildInvoicesTopic(tenantId: string): Promise<InvoicesTopic> {
  const db = scopedPrisma(tenantId);
  const account = await db.cloudAccount.findFirst({
    where: { provider: "onedrive" },
    select: {
      invoiceFolderItemId: true,
      invoiceSignedFolderId: true,
      invoiceIndexFolderId: true,
      invoiceIndexSyncedAt: true,
      invoiceIndexError: true,
      invoiceIndexReadyAt: true,
    },
  });
  // The index counts only once its first pass is complete — until then the
  // tab lists the folder itself, and every page of the pass would reload it
  // (a full Graph listing each time). Then only the two folders the tab
  // shows: the index also keeps PDFs in other subfolders (processed/ …).
  const ready =
    !!account?.invoiceFolderItemId &&
    !!account.invoiceIndexReadyAt &&
    account.invoiceIndexFolderId === account.invoiceFolderItemId;
  const shown = ready
    ? [account!.invoiceFolderItemId, account!.invoiceSignedFolderId].filter((id): id is string => !!id)
    : [];
  const [files, invoices, readRows, collections, collectionLines, collectionStates, credits, creditStates, creditLinks, courierLines, courierStates] = await Promise.all([
    // Index rows change only when OneDrive (or Signex's own write) changed a file.
    shown.length
      ? db.invoiceFolderFile.aggregate({ where: { parentId: { in: shown } }, _max: { updatedAt: true }, _count: true })
      : { _max: { updatedAt: null }, _count: 0 },
    db.invoice.aggregate({
      _count: {
        _all: true,
        pdfFilename: true,
        invoiceDate: true,
        customerName: true,
        deliverToName: true,
        billToName: true,
        headerSource: true,
        headerError: true,
      },
    }),
    db.invoice.aggregate({ where: { headerSource: { not: null } }, _max: { updatedAt: true }, _count: true }),
    db.collection.aggregate({
      _count: { _all: true, invoiceId: true },
      _sum: { collectedQty: true },
      _max: { collectedAt: true, creditReviewedAt: true },
    }),
    db.collectionLine.aggregate({ _count: true, _sum: { qtyCollected: true } }),
    db.collection.groupBy({ by: ["status", "creditReview"], _count: true }),
    db.creditNote.aggregate({
      _count: { _all: true, invoiceId: true },
      _max: { signedAt: true, rejectedAt: true, createdAt: true },
    }),
    db.creditNote.groupBy({ by: ["status"], _count: true }),
    // Which collections a note credits (AUTO / MANUAL / EXCLUDED) sets the chain too.
    db.creditNoteCollection.groupBy({ by: ["source"], _count: true }),
    db.courierTripSheetInvoice.aggregate({ _count: true, _max: { createdAt: true } }),
    db.courierTripSheet.groupBy({ by: ["status"], _count: true }),
  ]);
  const t = (d: Date | null | undefined) => (d ? d.getTime() : 0);
  const counts = (c: Record<string, number>) => Object.keys(c).sort().map((k) => c[k]).join(".");
  const groups = (rows: { _count: number }[], key: (r: never) => string) =>
    rows.map((r) => `${key(r as never)}:${r._count}`).sort().join(",");
  const stamp = [
    `${t(files._max.updatedAt)}.${files._count}`,
    counts(invoices._count),
    `${t(readRows._max.updatedAt)}.${readRows._count}`,
    `${counts(collections._count)}.${collections._sum.collectedQty ?? 0}.${t(collections._max.collectedAt)}.${t(collections._max.creditReviewedAt)}`,
    `${collectionLines._count}.${collectionLines._sum.qtyCollected ?? 0}`,
    groups(collectionStates, (r: { status: string; creditReview: string | null }) => `${r.status}/${r.creditReview ?? ""}`),
    `${counts(credits._count)}.${t(credits._max.signedAt)}.${t(credits._max.rejectedAt)}.${t(credits._max.createdAt)}`,
    groups(creditStates, (r: { status: string }) => r.status),
    groups(creditLinks, (r: { source: string }) => r.source),
    `${courierLines._count}.${t(courierLines._max.createdAt)}`,
    groups(courierStates, (r: { status: string }) => r.status),
    // The first pass completing switches the tab from the folder listing to the index.
    ready ? 1 : 0,
  ].join("|");
  return {
    stamp,
    checkedAt: account?.invoiceIndexSyncedAt?.toISOString() ?? null,
    error: account?.invoiceIndexError ?? null,
  };
}
