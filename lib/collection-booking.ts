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
 * A booking lands on an invoice line, in this order:
 *   1. the line it was booked from (`lineNo`, a position hint) while that
 *      line still has the same code and description;
 *   2. lines with its product code (or short name);
 *   3. with no code, lines with exactly its description — any length, so a
 *      line printed only as "Tape" can be booked;
 *   4. else the credit note's looser description rule (one contains the
 *      other, 6+ characters), for an office sheet that worded it differently.
 * Never by InvoiceLine id: those rows are recreated on every read.
 */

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
  /** The invoice line it was booked from (draft lines only) — a hint. */
  lineNo?: number | null;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qty: number;
}

const codeKey = (s: string | null | undefined) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const textKey = (s: string | null | undefined) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();

/** The invoice lines a booking may draw on, best first. */
function candidatesFor(b: Booking, lines: InvoiceLineQty[]): InvoiceLineQty[] {
  const code = codeKey(b.itemCode);
  const text = textKey(b.description);
  let found: InvoiceLineQty[];
  if (code) {
    found = lines.filter((l) => codeKey(l.itemCode) === code || codeKey(l.shortName) === code);
  } else {
    found = text ? lines.filter((l) => !codeKey(l.itemCode) && textKey(l.description) === text) : [];
    if (found.length === 0) found = text ? lines.filter((l) => textKey(l.description) === text) : [];
  }
  if (found.length === 0 && text.length >= 6) {
    found = lines.filter((l) => {
      const t = textKey(l.description);
      return t.length >= 6 && (t === text || t.includes(text) || text.includes(t));
    });
  }
  const hinted = b.lineNo
    ? lines.find(
        (l) => l.lineNo === b.lineNo && codeKey(l.itemCode) === code && textKey(l.description) === text
      )
    : undefined;
  return hinted ? [hinted, ...found.filter((l) => l !== hinted)] : found;
}

interface Allocation {
  /** Per booking, in order: how much found no room on the invoice. */
  uncovered: number[];
  /** Per booking: whether anything on the invoice matched it at all. */
  matched: boolean[];
  /** Per invoice line: how much the bookings took. */
  taken: Map<number, number>;
}

/** Bookings draw on the invoice's lines in order, each taking what is left. */
function allocate(lines: InvoiceLineQty[], bookings: Booking[]): Allocation {
  const left = new Map(lines.map((l) => [l.lineNo, l.qty]));
  const taken = new Map<number, number>(lines.map((l) => [l.lineNo, 0]));
  const uncovered: number[] = [];
  const matched: boolean[] = [];
  for (const b of bookings) {
    const candidates = candidatesFor(b, lines);
    let need = b.qty;
    for (const l of candidates) {
      if (need <= 0) break;
      const room = left.get(l.lineNo) ?? 0;
      if (room <= 0) continue;
      const take = Math.min(need, room);
      left.set(l.lineNo, room - take);
      taken.set(l.lineNo, (taken.get(l.lineNo) ?? 0) + take);
      need = Math.round((need - take) * 1000) / 1000;
    }
    uncovered.push(Math.max(0, need));
    matched.push(candidates.length > 0);
  }
  return { uncovered, matched, taken };
}

/** Per invoice line (by lineNo): how many are already booked by `bookings`. */
export function bookedPerLine(lines: InvoiceLineQty[], bookings: Booking[]): Map<number, number> {
  return allocate(lines, bookings).taken;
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
  const { uncovered, matched } = allocate(lines, [...others, ...mine]);
  return mine
    .map((b, i) => {
      const k = others.length + i;
      return {
        description: b.description,
        qty: b.qty,
        over: uncovered[k],
        reason: matched[k] ? ("OVER" as const) : ("NOT_ON_INVOICE" as const),
      };
    })
    .filter((o) => o.over > 0);
}
