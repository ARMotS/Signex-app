/**
 * The invoice chain: an invoice, its delivery, the collections recorded
 * against it, and the credit notes that credit it — and one status that says
 * where the chain stands.
 *
 *   INV · 1007 · 12/08/2026 · Randburg SIM Depot
 *   ├─ Delivered    trip · driver · signed
 *   ├─ Collection   CR · C005 · collected
 *   └─ Credit       CN · 5530 · R 1,150.00 · signed
 *
 * A credit note is linked to its invoice only, never to a collection, so the
 * chain says whether the invoice has been credited — not item by item.
 *
 * chainStatus is pure — the Invoices tab computes it for a whole page of
 * invoices at once, the chain page for one.
 */

import { scopedPrisma } from "./db-scoped";
import { normalizeInvoiceNo } from "./invoice-number";
import { readInvoiceNoPattern } from "./config";

export type ChainStatus =
  | "NOT_DELIVERED"
  | "DELIVERED"
  | "COLLECTION_PENDING"
  | "AWAITING_CREDIT"
  | "FULLY_CREDITED"
  | "EXCEPTION";

export const CHAIN_STATUS_LABEL: Record<ChainStatus, string> = {
  NOT_DELIVERED: "Not delivered",
  DELIVERED: "Delivered",
  COLLECTION_PENDING: "Collection pending",
  AWAITING_CREDIT: "Awaiting credit",
  FULLY_CREDITED: "Credited",
  EXCEPTION: "Exception",
};

export interface ChainCollectionFacts {
  type: string;
  status: string;
  /** When the goods came back. */
  collectedAt?: Date | null;
}

export interface ChainFacts {
  delivered: boolean;
  collections: ChainCollectionFacts[];
  /** Credit notes on this invoice (rejected ones left out), by status. */
  creditNoteStatuses: string[];
  /** When the latest signed credit note on the invoice was signed. */
  lastSignedAt?: Date | null;
}

/**
 * Is a return that came back covered by a signed credit note on its invoice?
 * Notes are not matched to collections (2026-12-07), so time decides: a note
 * signed after the goods came back credits them; a return that came back
 * after the latest signed note is still waiting for one. A return with no
 * time recorded counts as covered by any signed note.
 */
export function returnCredited(collectedAt: Date | null | undefined, lastSignedAt: Date | null | undefined): boolean {
  if (!lastSignedAt) return false;
  return !collectedAt || collectedAt <= lastSignedAt;
}

/**
 * Where the chain stands. In order: an exception (a credit return that
 * failed at the door, a credit note needing review) wins; then a collection
 * still to do; then goods back that no signed note covers yet (awaiting
 * credit); then a signed credit note (credited); else delivered or not.
 */
export function chainStatus(f: ChainFacts): ChainStatus {
  const crs = f.collections.filter((c) => c.type === "CREDIT_RETURN");
  const exception =
    crs.some((c) => c.status === "NOT_AVAILABLE" || c.status === "REFUSED") ||
    f.creditNoteStatuses.includes("NEEDS_REVIEW");
  if (exception) return "EXCEPTION";
  if (crs.some((c) => c.status === "PENDING")) return "COLLECTION_PENDING";
  const signed = f.creditNoteStatuses.includes("SIGNED");
  // Without a signing time (an older caller), any signed note covers them.
  const lastSignedAt = signed ? (f.lastSignedAt ?? new Date(8.64e15)) : null;
  const back = crs.filter((c) => c.status === "COLLECTED" || c.status === "PARTIAL");
  if (back.some((c) => !returnCredited(c.collectedAt, lastSignedAt))) return "AWAITING_CREDIT";
  if (signed) return "FULLY_CREDITED";
  return f.delivered ? "DELIVERED" : "NOT_DELIVERED";
}

/** The latest signing time among these notes, or null. */
export function latestSignedAt(notes: { status: string; signedAt: Date | null }[]): Date | null {
  let latest: Date | null = null;
  for (const n of notes) {
    if (n.status === "SIGNED" && n.signedAt && (!latest || n.signedAt > latest)) latest = n.signedAt;
  }
  return latest;
}

/** The tint a chain status wears on the Invoices tab. */
export function chainTone(status: ChainStatus): "idle" | "green" | "amber" | "violet" | "red" | "blue" {
  switch (status) {
    case "DELIVERED": return "green";
    case "COLLECTION_PENDING": return "amber";
    case "AWAITING_CREDIT": return "violet";
    case "FULLY_CREDITED": return "blue";
    case "EXCEPTION": return "red";
    default: return "idle";
  }
}

// ─── A page of invoices at once (the Invoices tab) ───────────────────────

/** Above this many ids, read the scope's rows instead of sending an IN list. */
export const WIDE_IN_LIST = 500;

/**
 * The chain status of each invoice, in two queries for the whole page.
 * `delivered` says which have a signed copy filed.
 */
export async function chainStatuses(
  tenantId: string,
  invoiceIds: string[],
  delivered: Map<string, boolean>
): Promise<Map<string, ChainStatus>> {
  const result = new Map<string, ChainStatus>();
  if (invoiceIds.length === 0) return result;
  const db = scopedPrisma(tenantId);
  // A whole folder of ids (thousands) costs more as an IN list than reading
  // the rows in this scope that point at any invoice and keeping those asked for.
  const wanted = new Set(invoiceIds);
  const byInvoice = invoiceIds.length > WIDE_IN_LIST ? { not: null } : { in: invoiceIds };

  const [collections, notes] = await Promise.all([
    db.collection.findMany({
      where: { invoiceId: byInvoice },
      select: { invoiceId: true, type: true, status: true, collectedAt: true },
    }),
    db.creditNote.findMany({
      where: { invoiceId: byInvoice, status: { not: "REJECTED" } },
      select: { invoiceId: true, status: true, signedAt: true },
    }),
  ]);

  // Grouped once: filtering both lists per invoice was invoices × rows on a
  // folder of thousands.
  const group = <T extends { invoiceId: string | null }>(rows: T[]) => {
    const by = new Map<string, T[]>();
    for (const r of rows) {
      if (!r.invoiceId || !wanted.has(r.invoiceId)) continue;
      const list = by.get(r.invoiceId);
      if (list) list.push(r);
      else by.set(r.invoiceId, [r]);
    }
    return by;
  };
  const notesBy = group(notes);
  const collectionsBy = group(collections);

  for (const id of invoiceIds) {
    result.set(
      id,
      chainStatus({
        delivered: delivered.get(id) ?? false,
        collections: collectionsBy.get(id) ?? [],
        creditNoteStatuses: (notesBy.get(id) ?? []).map((n) => n.status),
        lastSignedAt: latestSignedAt(notesBy.get(id) ?? []),
      })
    );
  }
  return result;
}

// ─── One invoice, the whole chain (the invoice page) ─────────────────────

/**
 * Everything on one invoice's chain, in this scope only. Null when the
 * invoice is not this scope's.
 */
export async function loadInvoiceChain(tenantId: string, invoiceId: string) {
  const db = scopedPrisma(tenantId);
  const invoice = await db.invoice.findFirst({ where: { id: invoiceId } });
  if (!invoice) return null;
  const pattern = await readInvoiceNoPattern(tenantId);
  const byInvoice = { OR: [{ invoiceId: invoice.id }, { invoiceNoNormalized: invoice.invoiceNoNormalized }] };

  const [liveStops, collections, notes] = await Promise.all([
    db.stop.findMany({
      where: { invoiceNoNormalized: invoice.invoiceNoNormalized },
      select: {
        id: true,
        status: true,
        signedAt: true,
        signedByName: true,
        invoiceFile: true,
        stopNumber: true,
        tripSheet: { select: { id: true, date: true, sourceFilename: true, driver: { select: { name: true } } } },
      },
    }),
    db.collection.findMany({
      where: byInvoice,
      include: { lines: { orderBy: { lineNo: "asc" } } },
      orderBy: { createdAt: "asc" },
    }),
    db.creditNote.findMany({
      where: byInvoice,
      orderBy: { createdAt: "asc" },
    }),
  ]);

  // Closed-out deliveries live in the completed-trip archive as JSON. Looked
  // up by the raw numbers this invoice has been seen under, then confirmed by
  // normalizing each archived stop's number under the current pattern.
  const candidates = [
    ...new Set([invoice.invoiceNo, invoice.pdfFilename?.replace(/\.pdf$/i, ""), invoice.invoiceNoNormalized].filter(
      (v): v is string => !!v
    )),
  ];
  const archives = await db.completedTripSheet.findMany({
    where: { OR: candidates.map((v) => ({ stops: { array_contains: [{ invoiceNumber: v }] } })) },
    select: { id: true, driverName: true, uploadedAt: true, completedAt: true, sourceFilename: true, stops: true },
    orderBy: { completedAt: "desc" },
    take: 10,
  });
  const archivedStops = archives.flatMap((a) =>
    ((a.stops as unknown as { invoiceNumber: string; stopNumber: number; signedAt: string | null; signedByName?: string | null; invoiceFile?: string | null }[]) ?? [])
      .filter((s) => s.invoiceNumber && normalizeInvoiceNo(s.invoiceNumber, pattern) === invoice.invoiceNoNormalized)
      .map((s) => ({
        archiveId: a.id,
        driverName: a.driverName,
        tripDate: a.uploadedAt,
        completedAt: a.completedAt,
        sourceFilename: a.sourceFilename,
        stopNumber: s.stopNumber,
        signedAt: s.signedAt,
        signedByName: s.signedByName ?? null,
      }))
  );

  const delivered =
    liveStops.some((s) => s.status === "SIGNED") || archivedStops.some((s) => !!s.signedAt);
  const status = chainStatus({
    delivered,
    collections,
    creditNoteStatuses: notes.filter((n) => n.status !== "REJECTED").map((n) => n.status),
    lastSignedAt: latestSignedAt(notes),
  });

  return {
    invoice,
    status,
    deliveries: {
      live: liveStops,
      archived: archivedStops,
    },
    collections,
    creditNotes: notes,
  };
}
