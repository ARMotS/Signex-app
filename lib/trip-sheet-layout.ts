/**
 * trip-sheet-layout.ts
 * A trip laid out as the client's trip sheet — the rows the Trip application
 * exports — for the printed sheet and the Excel export (session 10). Both are
 * made on demand from what Signex holds and never stored.
 *
 * The client's export (tests/fixtures/sheets) is one worksheet named after
 * the file, lowercase headers in this order:
 *
 *     date | driver | regno | customer | invoiceno | collectno | nop
 *
 * with numbers as numbers, an Excel serial date, and 0 in an empty
 * invoiceno / collectno. The export writes exactly that, so a file it makes
 * reads back through the built-in layout with no template:
 *
 *   • one row per delivery, then a row per collection on that stop, stops in
 *     their order — the trip parser groups a collection onto its customer's
 *     delivery stop and opens a collection-only stop where there is none, so
 *     the rows come back as the same stops in the same order;
 *   • a collection row's invoiceno is the invoice it credits (0 for an ad hoc
 *     collection) and its nop the packages to collect — how the parser reads
 *     a collection row;
 *   • a collection row carries its STOP's customer name, so it groups back
 *     onto that stop even where the collection was booked under another
 *     spelling;
 *   • a `collecttype` column is added (between collectno and nop, as the
 *     spec orders the columns) only when the trip carries a collection that
 *     is not a credit return — without it an uplift would come back as a
 *     credit return. Written with COLLECT_KINDS' sheetText, which
 *     parseCollectionTyping reads back to the same type.
 *
 * What a sheet cannot say does not come back: a builder (DATA) collection's
 * lines and notes, and where a live edit put a collection apart from its
 * customer's first delivery stop — on a second stop for that customer, or
 * on a stop of its own beside the delivery (the parser joins the first).
 *
 * Imports only lib/trip-draft-input.ts (itself import-free), so the print
 * page runs the same code in the browser.
 */

import { COLLECT_KINDS } from "./trip-draft-input";

export interface LayoutCollection {
  collectionNo: string;
  type: string;
  upliftSubtype: string | null;
  /** The invoice it credits; null for an ad hoc collection. */
  originalInvoiceNo: string | null;
  expectedQty: number | null;
  /** Booked in the trip builder: its lines are not on a trip sheet. */
  data: boolean;
}

export interface LayoutStop {
  stopNumber: number;
  customerName: string;
  /** "" for a collection-only stop. */
  invoiceNumber: string;
  nop: number;
  collections: LayoutCollection[];
}

export interface LayoutTrip {
  /** The Trip program sheet's name (its file name, no extension), or the SX number. */
  name: string;
  manual: boolean;
  /** ISO time: the deploy for a live trip, as TripSheet.date. */
  date: string;
  driverName: string;
  regNo: string;
  completed: boolean;
  stops: LayoutStop[];
}

export interface SheetRow {
  stopNumber: number;
  kind: "delivery" | "collection";
  customer: string;
  /** The delivery's invoice, or the invoice a collection credits. "" for none. */
  invoiceNo: string;
  collectNo: string;
  /** COLLECTTYPE as a sheet writes it; "" on a delivery row. */
  collectType: string;
  nop: number;
  /** A builder collection: its items are on the collection slip, not here. */
  data: boolean;
}

/** The client's headers, in its order. `collecttype` joins only when needed. */
export const SHEET_HEADERS = ["date", "driver", "regno", "customer", "invoiceno", "collectno", "nop"] as const;

const CREDIT_RETURN_TEXT = COLLECT_KINDS.find((k) => k.value === "CREDIT_RETURN")!.sheetText;

/** COLLECTTYPE for a stored type: the builder's own wording, which parseCollectionTyping reads back. */
export function collectTypeText(type: string, upliftSubtype: string | null): string {
  if (type !== "NON_CREDIT_UPLIFT") return CREDIT_RETURN_TEXT;
  // An uplift with no subtype reads back as a parcel, which is what a bare
  // "uplift" has always meant on a sheet.
  return COLLECT_KINDS.find((k) => k.value === upliftSubtype)?.sheetText ?? "Uplift";
}

/** The rows of the sheet, in order: each stop's delivery, then its collections. */
export function tripSheetRows(trip: LayoutTrip): SheetRow[] {
  const rows: SheetRow[] = [];
  const stops = [...trip.stops].sort((a, b) => a.stopNumber - b.stopNumber);
  for (const stop of stops) {
    if (stop.invoiceNumber) {
      rows.push({
        stopNumber: stop.stopNumber,
        kind: "delivery",
        customer: stop.customerName,
        invoiceNo: stop.invoiceNumber,
        collectNo: "",
        collectType: "",
        nop: stop.nop,
        data: false,
      });
    }
    for (const c of stop.collections) {
      rows.push({
        stopNumber: stop.stopNumber,
        kind: "collection",
        customer: stop.customerName,
        invoiceNo: c.originalInvoiceNo ?? "",
        collectNo: c.collectionNo,
        collectType: collectTypeText(c.type, c.upliftSubtype),
        nop: c.expectedQty ?? 0,
        data: c.data,
      });
    }
  }
  return rows;
}

/** Whether the export needs a collecttype column: any collection that is not a credit return. */
export function needsCollectType(rows: readonly SheetRow[]): boolean {
  return rows.some((r) => r.kind === "collection" && r.collectType !== CREDIT_RETURN_TEXT);
}

export function sheetHeaders(rows: readonly SheetRow[]): string[] {
  const headers: string[] = [...SHEET_HEADERS];
  if (needsCollectType(rows)) headers.splice(headers.indexOf("nop"), 0, "collecttype");
  return headers;
}

/**
 * A document number as the client's export writes it: a number when it is
 * plainly one (digits, no leading zero — Excel would drop the zero), the text
 * otherwise, and 0 for none.
 */
export function referenceCell(value: string): string | number {
  const v = value.trim();
  if (!v) return 0;
  return /^[1-9]\d{0,14}$/.test(v) ? Number(v) : v;
}

/** Johannesburg is UTC+2 all year (no daylight saving). */
const JHB_OFFSET_MS = 2 * 60 * 60 * 1000;

/** The calendar day of an ISO time in Johannesburg, as Excel's serial date. */
export function sheetDateSerial(iso: string): number {
  const local = new Date(Date.parse(iso) + JHB_OFFSET_MS);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // Excel day 0 is 1899-12-30 (its 1900 leap-year bug folded in).
  return Math.round(day / 86_400_000) + 25_569;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "10 Dec 2026", the Johannesburg day — what the Excel cell's format shows. */
export function sheetDateLabel(iso: string): string {
  const local = new Date(Date.parse(iso) + JHB_OFFSET_MS);
  return `${local.getUTCDate()} ${MONTHS[local.getUTCMonth()]} ${local.getUTCFullYear()}`;
}

/** The Excel number format for the date cell; shows as sheetDateLabel does. */
export const SHEET_DATE_FORMAT = "d mmm yyyy";

/** A file name without a spreadsheet extension. */
export function sheetNameStem(filename: string): string {
  return filename.trim().replace(/\.(xlsx|xlsm|xls|csv)$/i, "");
}

/**
 * The export's file name. A Trip program sheet keeps its own name; a manual
 * trip is "Trip sheet SX-….xlsx" rather than the bare SX number, which the
 * courier import's filename reader would take as a sheet number.
 */
export function exportFilename(trip: Pick<LayoutTrip, "name" | "manual">): string {
  const base = (trip.manual ? `Trip sheet ${trip.name}` : trip.name).replace(/[\\/:*?"<>|]+/g, "-").trim();
  return `${base || "Trip sheet"}.xlsx`;
}

/** The worksheet's name: the trip's, as the client's export names it after the file. Excel allows 31 characters. */
export function worksheetName(trip: Pick<LayoutTrip, "name">): string {
  const name = trip.name.replace(/[\\/?*[\]:]+/g, "-").replace(/^'+|'+$/g, "").trim().slice(0, 31);
  return name || "Trip Sheet";
}
