import { scopedPrisma } from "./db-scoped";
import { WIDE_IN_LIST } from "./invoice-chain";

/**
 * Which credited invoices Signex has no record of (lib/missing-invoices.ts
 * says why that matters). Decided live on every read, never stored on the
 * note, so a signed note counts too and an invoice uploaded a moment ago
 * drops out at once.
 *
 * "No record" = no `Invoice` row for the normalized number, or only a stub
 * (a collection named it, its PDF never arrived). A row whose PDF was later
 * deleted is not missing: that invoice did reach Signex.
 */

export interface MissingInvoiceSummary {
  /** Normalized numbers credited by a non-rejected note with no record. */
  keys: Set<string>;
  /** Non-rejected notes crediting one of them. */
  notes: number;
}

/** Of these normalized numbers, the ones Signex has no record of. */
export async function missingInvoiceKeys(tenantId: string, keys: string[]): Promise<Set<string>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  if (!wanted.length) return new Set();
  const db = scopedPrisma(tenantId);
  const known = await db.invoice.findMany({
    where: {
      isStub: false,
      // A wide IN list is slower than reading the scope's numbers.
      ...(wanted.length > WIDE_IN_LIST ? {} : { invoiceNoNormalized: { in: wanted } }),
    },
    select: { invoiceNoNormalized: true },
  });
  const have = new Set(known.map((i) => i.invoiceNoNormalized));
  return new Set(wanted.filter((k) => !have.has(k)));
}

/**
 * The whole scope's count, for the Credits tab — independent of the list's
 * filters and its 2000-note read, as the status counts are. Rejected notes
 * (duplicates, notes withdrawn) are left out: they credit nothing.
 */
export async function missingInvoiceSummary(tenantId: string): Promise<MissingInvoiceSummary> {
  const db = scopedPrisma(tenantId);
  const grouped = await db.creditNote.groupBy({
    by: ["invoiceNoNormalized"],
    where: { status: { not: "REJECTED" }, invoiceNoNormalized: { not: null } },
    _count: { _all: true },
  });
  const keys = await missingInvoiceKeys(
    tenantId,
    grouped.map((g) => g.invoiceNoNormalized!).filter(Boolean)
  );
  let notes = 0;
  for (const g of grouped) if (g.invoiceNoNormalized && keys.has(g.invoiceNoNormalized)) notes += g._count._all;
  return { keys, notes };
}
