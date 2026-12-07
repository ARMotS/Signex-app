/**
 * draft-collections.ts
 * The facts a draft's collections against an invoice are checked by: the
 * invoice's lines (read on demand, lib/invoice-lines.ts), what is already
 * booked against them (lib/collection-booking.ts), and whether Signex holds
 * proof the invoice was delivered.
 *
 * Proof of delivery (user decision, 2026-12-01): a credit return should
 * normally follow a signed delivery — the signature is the proof. An invoice
 * delivered before Signex has none and may still need a credit, so an
 * unproven invoice is WARNED about (picker, builder, preview), never refused.
 * Proven = signed for (a signed stop, or a signed copy filed) or handed to a
 * courier on a completed courier sheet.
 */

import { scopedPrisma } from "./db-scoped";
import { readInvoiceAllocations, type InvoiceAllocation } from "./invoice-allocation";
import { nameKeyOf } from "./invoice-index";
import { signedCopyExists } from "./invoices";
import { bookedPerLine, type Booking, type InvoiceLineQty } from "./collection-booking";
import { mapWithConcurrency } from "./concurrency";

/**
 * The tables these reads touch, on the scoped client or on a transaction
 * opened from it — a save re-checks its booking inside its own transaction.
 */
export type BookingReader = Pick<
  ReturnType<typeof scopedPrisma>,
  "invoice" | "collection" | "tripDraftCollection" | "tripSheet" | "completedTripSheet"
>;

/** The invoice behind a collection, as its lines stand. */
export interface CollectionInvoice {
  id: string;
  invoiceNo: string;
  invoiceNoNormalized: string;
  pdfFilename: string | null;
  /** Null = not read yet · OK · NEEDS_REVIEW · FAILED. */
  linesStatus: string | null;
  linesSource: string | null;
  lines: InvoiceLineQty[];
}

/** Registry rows (with their lines) for these normalized numbers. */
export async function readCollectionInvoices(
  tenantId: string,
  keys: string[],
  db: BookingReader = scopedPrisma(tenantId)
): Promise<Map<string, CollectionInvoice>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  if (wanted.length === 0) return new Map();
  const rows = await db.invoice.findMany({
    where: { invoiceNoNormalized: { in: wanted } },
    select: {
      id: true,
      invoiceNo: true,
      invoiceNoNormalized: true,
      pdfFilename: true,
      linesStatus: true,
      linesSource: true,
      lines: {
        orderBy: { lineNo: "asc" },
        select: { lineNo: true, itemCode: true, shortName: true, description: true, qty: true, uom: true },
      },
    },
  });
  return new Map(
    rows.map((r) => [
      r.invoiceNoNormalized,
      {
        ...r,
        lines: r.lines.map((l) => ({ ...l, qty: Number(l.qty) })),
      },
    ])
  );
}

/** One line of a draft collection as stored (TripDraftCollection.lines). */
export interface StoredDraftLine {
  /** The invoice line it was booked from — a hint (see DraftCollectionLineInput). */
  lineNo?: number | null;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qty: number;
  uom: string | null;
}

/** Read the JSON column defensively: a row is never trusted to be well formed. */
export function storedDraftLines(raw: unknown): StoredDraftLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => (l ?? {}) as Record<string, unknown>)
    .map((l) => ({
      ...(Number.isInteger(l.lineNo) ? { lineNo: l.lineNo as number } : {}),
      itemCode: typeof l.itemCode === "string" ? l.itemCode : null,
      shortName: typeof l.shortName === "string" ? l.shortName : null,
      description: String(l.description ?? ""),
      qty: Number(l.qty) || 0,
      uom: typeof l.uom === "string" ? l.uom : null,
    }))
    .filter((l) => l.description && l.qty > 0);
}

/**
 * What is booked against each invoice, other than by `exceptDraftId`:
 * collections (every one, live or archived) and other drafts' collections.
 */
export async function readInvoiceBookings(
  tenantId: string,
  keys: string[],
  opts: { exceptDraftId?: string; db?: BookingReader } = {}
): Promise<Map<string, Booking[]>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  const result = new Map<string, Booking[]>(wanted.map((k) => [k, []]));
  if (wanted.length === 0) return result;
  const db = opts.db ?? scopedPrisma(tenantId);

  const [collections, drafts] = await Promise.all([
    db.collection.findMany({
      where: {
        invoiceNoNormalized: { in: wanted },
        type: "CREDIT_RETURN",
        status: { in: ["PENDING", "COLLECTED", "PARTIAL"] },
      },
      select: {
        invoiceNoNormalized: true,
        status: true,
        lines: {
          where: { type: "CREDIT_RETURN" },
          select: { itemCode: true, shortName: true, description: true, qtyListed: true, qtyCollected: true },
        },
      },
    }),
    db.tripDraftCollection.findMany({
      where: {
        invoiceNoNormalized: { in: wanted },
        ...(opts.exceptDraftId ? { draftId: { not: opts.exceptDraftId } } : {}),
      },
      select: { invoiceNoNormalized: true, lines: true, draft: { select: { tripNumber: true } } },
    }),
  ]);

  // A draft left behind by a deploy whose delete failed: its trip is live (or
  // completed) and its collections are counted there. Counting the draft too
  // would refuse other drafts units that are free.
  const tripNumbers = [...new Set(drafts.map((d) => d.draft.tripNumber))];
  const deployed = new Set<string>();
  if (tripNumbers.length > 0) {
    const [live, archived] = await Promise.all([
      db.tripSheet.findMany({ where: { source: "MANUAL", sourceFilename: { in: tripNumbers } }, select: { sourceFilename: true } }),
      db.completedTripSheet.findMany({ where: { source: "MANUAL", sourceFilename: { in: tripNumbers } }, select: { sourceFilename: true } }),
    ]);
    for (const t of [...live, ...archived]) deployed.add(t.sourceFilename);
  }

  for (const c of collections) {
    const list = result.get(c.invoiceNoNormalized!);
    if (!list) continue;
    for (const l of c.lines) {
      // On its way: what the line lists. Back: what actually came back — and
      // when the outcome was recorded without per-line counts (the direct
      // path: no sheet on the phone, or an older screen), what the line
      // listed, so goods already back are never offered again.
      const qty = c.status === "PENDING" ? l.qtyListed : l.qtyCollected ?? l.qtyListed;
      if (qty > 0) list.push({ itemCode: l.itemCode, shortName: l.shortName, description: l.description, qty });
    }
  }
  for (const d of drafts) {
    if (deployed.has(d.draft.tripNumber)) continue;
    const list = result.get(d.invoiceNoNormalized!);
    if (!list) continue;
    for (const l of storedDraftLines(d.lines)) list.push(l);
  }
  return result;
}

/** Above this many unproven invoices, the by-name look at signed/ stops. */
const SIGNED_LOOKUPS_MAX = 20;

/**
 * Invoice numbers with proof of delivery in Signex, for these few invoices
 * only — never by listing the folder (CLAUDE.md: address files by path).
 *
 *   1. The database: a signed stop on a live run, or a completed courier sheet.
 *   2. What is left, by its own filename in signed/ — a completed trip's stop
 *      is gone and its signed copy (filed under the original's name) is what
 *      remains: the folder index when it is ready (one query), else one
 *      addressed lookup per invoice.
 *
 * Anything unreadable reads as unproven: it is a warning, never a block.
 */
export async function provenDeliveries(tenantId: string, keys: string[]): Promise<Set<string>> {
  return (await readDeliveryProof(tenantId, keys)).proven;
}

/** What could be told about these invoices' delivery. */
export interface DeliveryProof {
  /** Proof of delivery found. */
  proven: Set<string>;
  /**
   * Could not be told: a lookup failed, or was not made (past `lookups`).
   * A key in neither set has none — a definite answer.
   */
  unknown: Set<string>;
}

/**
 * provenDeliveries, telling "no proof" apart from "could not look": a failed
 * or skipped signed/ lookup lands in `unknown`, never in "not delivered".
 * `lookups` caps the addressed Graph lookups (when the index is not ready);
 * `allocations` reuses a read the caller already made.
 */
export async function readDeliveryProof(
  tenantId: string,
  keys: string[],
  opts: { lookups?: number; allocations?: Map<string, InvoiceAllocation> } = {}
): Promise<DeliveryProof> {
  const wanted = [...new Set(keys.filter(Boolean))];
  const unknown = new Set<string>();
  if (wanted.length === 0) return { proven: new Set(), unknown };
  const db = scopedPrisma(tenantId);
  const allocations = opts.allocations ?? (await readInvoiceAllocations(tenantId, wanted));
  const proven = new Set(
    wanted.filter((k) => {
      const a = allocations.get(k);
      return !!a && (a.signed || !!a.courierSheet?.completed);
    })
  );
  const rest = wanted.filter((k) => !proven.has(k));
  if (rest.length === 0) return { proven, unknown };

  const records = await db.invoice.findMany({
    where: { invoiceNoNormalized: { in: rest }, pdfFilename: { not: null } },
    select: { invoiceNoNormalized: true, pdfFilename: true },
  });
  if (records.length === 0) return { proven, unknown };

  try {
    const account = await db.cloudAccount.findFirst({
      where: { provider: "onedrive" },
      select: { invoiceFolderItemId: true, invoiceIndexFolderId: true, invoiceIndexReadyAt: true, invoiceSignedFolderId: true },
    });
    const indexReady =
      !!account?.invoiceIndexReadyAt &&
      !!account.invoiceFolderItemId &&
      account.invoiceIndexFolderId === account.invoiceFolderItemId;
    if (indexReady) {
      if (!account.invoiceSignedFolderId) return { proven, unknown }; // no signed/ folder yet: nothing filed
      const filed = await db.invoiceFolderFile.findMany({
        where: { parentId: account.invoiceSignedFolderId, nameKey: { in: records.map((r) => nameKeyOf(r.pdfFilename!)) } },
        select: { nameKey: true },
      });
      const filedKeys = new Set(filed.map((f) => f.nameKey));
      for (const r of records) if (filedKeys.has(nameKeyOf(r.pdfFilename!))) proven.add(r.invoiceNoNormalized);
      return { proven, unknown };
    }
    const cap = Math.max(0, opts.lookups ?? SIGNED_LOOKUPS_MAX);
    for (const r of records.slice(cap)) unknown.add(r.invoiceNoNormalized);
    await mapWithConcurrency(
      records.slice(0, cap),
      async (r) => {
        try {
          if (await signedCopyExists(tenantId, r.pdfFilename!)) proven.add(r.invoiceNoNormalized);
        } catch {
          unknown.add(r.invoiceNoNormalized);
        }
      },
      4
    );
  } catch {
    // The database's answer stands; what was still to be looked up is unknown.
    for (const r of records) if (!proven.has(r.invoiceNoNormalized)) unknown.add(r.invoiceNoNormalized);
  }
  for (const k of proven) unknown.delete(k);
  return { proven, unknown };
}

/** One invoice line as the builder books from it. */
export interface CollectableLine extends InvoiceLineQty {
  /** Already collected, or booked by another collection or draft. */
  booked: number;
  /** What this draft may still book: whole units only. */
  available: number;
}

export interface CollectableInvoice {
  id: string;
  invoiceNo: string;
  invoiceNoNormalized: string;
  /** A PDF is on file to read the lines from (a stub has none: they are typed). */
  hasPdf: boolean;
  linesStatus: string | null;
  linesSource: string | null;
  proofOfDelivery: boolean;
  lines: CollectableLine[];
}

/** The builder's view of one invoice to collect against (GET …/collectable). */
export async function readCollectable(
  tenantId: string,
  invoiceId: string,
  opts: { exceptDraftId?: string }
): Promise<CollectableInvoice | null> {
  const row = await scopedPrisma(tenantId).invoice.findFirst({
    where: { id: invoiceId },
    select: { invoiceNoNormalized: true },
  });
  if (!row) return null;
  const key = row.invoiceNoNormalized;
  const [invoices, bookings, proven] = await Promise.all([
    readCollectionInvoices(tenantId, [key]),
    readInvoiceBookings(tenantId, [key], { exceptDraftId: opts.exceptDraftId }),
    provenDeliveries(tenantId, [key]),
  ]);
  const invoice = invoices.get(key);
  if (!invoice) return null;
  const booked = bookedPerLine(invoice.lines, bookings.get(key) ?? []);
  return {
    id: invoice.id,
    invoiceNo: invoice.invoiceNo,
    invoiceNoNormalized: key,
    hasPdf: !!invoice.pdfFilename,
    linesStatus: invoice.linesStatus,
    linesSource: invoice.linesSource,
    proofOfDelivery: proven.has(key),
    lines: invoice.lines.map((l) => {
      const b = booked.get(l.lineNo) ?? 0;
      return { ...l, booked: b, available: Math.max(0, Math.floor(l.qty - b)) };
    }),
  };
}
