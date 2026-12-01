/**
 * collection-booking.ts
 * How much of an invoice's lines is already booked to come back, and whether
 * a new booking fits in what is left. Pure.
 *
 * A collection against an invoice (the trip builder, session 8) books lines of
 * that invoice. What it may book is the invoice's quantity less what other
 * collections already took or will take — derived, never stored (decision
 * 2026-11-25: no qtyCollected column):
 *
 *   • a collection that came back (COLLECTED / PARTIAL) — what the driver
 *     brought back on each line;
 *   • a collection still PENDING — what its lines list (it is on its way);
 *   • another draft's collection against the invoice — what it books.
 *
 * NOT_AVAILABLE / REFUSED brought nothing back and book nothing.
 *
 * Bookings are matched to the invoice's lines with the credit note's own
 * matcher (`matchCreditLines`: product code, then description), so a line
 * read off an office sheet, typed by hand, or copied from the invoice all
 * land on the same invoice line the way a credit note would find them. Never
 * by InvoiceLine id: those rows are recreated on every read.
 */

import { matchCreditLines, type CollectedLine } from "./credit-note";

/** An invoice line, quantities only. */
export interface InvoiceLineQty {
  lineNo: number;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qty: number;
  uom: string | null;
}

/** Something booked against the invoice: a collection line, or a draft's. */
export interface Booking {
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qty: number;
}

const poolOf = (lines: InvoiceLineQty[]): CollectedLine[] =>
  lines.map((l) => ({
    id: String(l.lineNo),
    collectionId: "invoice",
    collectionNo: "",
    itemCode: l.itemCode,
    shortName: l.shortName,
    description: l.description,
    qtyCollected: l.qty,
    type: "CREDIT_RETURN",
  }));

const asCreditLines = (bookings: Booking[]) =>
  bookings.map((b, i) => ({
    lineNo: i + 1,
    productCode: b.itemCode,
    shortName: b.shortName,
    description: b.description,
    qty: b.qty,
  }));

/** Per invoice line (by lineNo): how many are already booked by `bookings`. */
export function bookedPerLine(lines: InvoiceLineQty[], bookings: Booking[]): Map<number, number> {
  const booked = new Map<number, number>(lines.map((l) => [l.lineNo, 0]));
  if (bookings.length === 0) return booked;
  for (const m of matchCreditLines(asCreditLines(bookings), poolOf(lines))) {
    for (const a of m.allocations) {
      const lineNo = Number(a.collectionLineId);
      booked.set(lineNo, (booked.get(lineNo) ?? 0) + a.qty);
    }
  }
  return booked;
}

export interface Overbooking {
  description: string;
  qty: number;
  /** How many of `qty` the invoice has nothing left for. */
  over: number;
  /**
   * NOT_ON_INVOICE: nothing on the invoice matches the line at all (typically
   * the invoice was read again and the line changed). OVER: it matches, but
   * the invoice has less left than this books.
   */
  reason: "OVER" | "NOT_ON_INVOICE";
}

/**
 * The lines of `mine` that do not fit once `others` have taken theirs: more
 * than the invoice has left, or nothing on the invoice to match. `others`
 * draw first, so what comes out short is always the new booking.
 */
export function overbookings(lines: InvoiceLineQty[], others: Booking[], mine: Booking[]): Overbooking[] {
  if (mine.length === 0) return [];
  const matches = matchCreditLines(asCreditLines([...others, ...mine]), poolOf(lines));
  return matches
    .slice(others.length)
    .map((m, i) => ({
      description: mine[i].description,
      qty: mine[i].qty,
      over: m.uncoveredQty,
      reason: m.status === "NOT_COLLECTED" ? ("NOT_ON_INVOICE" as const) : ("OVER" as const),
    }))
    .filter((o) => o.over > 0);
}
