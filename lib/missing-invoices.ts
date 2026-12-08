/**
 * Invoices the accounting software has credited that never reached Signex.
 *
 * A credit note names the invoice it credits. When Signex has no record of
 * that invoice — no registry row, or only a stub a collection row created
 * without its PDF — the invoice was most likely credited inside the
 * accounting software without ever going out on a trip. Listing those
 * invoices (one line each, however many notes credit it) lets a branch find
 * and bring in what is missing.
 *
 * Pure: no imports, so the Credits page and the route share it.
 */

/** The Credits page's tab / status-pill value for these notes. */
export const INVOICE_MISSING = "INVOICE_MISSING";

export interface MissingInvoiceNote {
  id: string;
  creditNo: string | null;
  invoiceNo: string | null;
  invoiceNoNormalized: string | null;
  creditDate: string | null;
  customerName: string | null;
  receivedAt: string;
}

export interface MissingInvoice {
  /** As the first note printed it — what an upload is named by. */
  invoiceNo: string;
  invoiceNoNormalized: string;
  customerName: string | null;
  /** Every note crediting it, oldest first (a note may have no number read). */
  notes: { id: string; creditNo: string | null }[];
  /** Earliest / latest credit date (else when the note arrived), YYYY-MM-DD. */
  firstCredited: string;
  lastCredited: string;
}

const dayOf = (n: MissingInvoiceNote) => (n.creditDate ?? n.receivedAt).slice(0, 10);

/**
 * One entry per invoice, the most recently credited first (ties by number),
 * so the list a branch works through starts with what the accounting
 * software has just done.
 */
export function groupMissingInvoices(notes: MissingInvoiceNote[]): MissingInvoice[] {
  const byKey = new Map<string, MissingInvoiceNote[]>();
  for (const n of notes) {
    if (!n.invoiceNoNormalized || !n.invoiceNo) continue;
    const list = byKey.get(n.invoiceNoNormalized) ?? [];
    list.push(n);
    byKey.set(n.invoiceNoNormalized, list);
  }
  const out: MissingInvoice[] = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || (a.creditNo ?? "").localeCompare(b.creditNo ?? "", undefined, { numeric: true }));
    out.push({
      invoiceNo: list[0].invoiceNo!,
      invoiceNoNormalized: key,
      customerName: list.find((n) => n.customerName)?.customerName ?? null,
      notes: list.map((n) => ({ id: n.id, creditNo: n.creditNo })),
      firstCredited: dayOf(list[0]),
      lastCredited: dayOf(list[list.length - 1]),
    });
  }
  return out.sort(
    (a, b) =>
      b.lastCredited.localeCompare(a.lastCredited) ||
      a.invoiceNoNormalized.localeCompare(b.invoiceNoNormalized, undefined, { numeric: true })
  );
}
