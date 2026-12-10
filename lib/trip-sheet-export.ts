/**
 * trip-sheet-export.ts
 * A trip read for printing or exporting as the client's trip sheet (session
 * 10), and the Excel workbook itself. The layout rules are in
 * lib/trip-sheet-layout.ts, shared with the print page.
 *
 * Any trip: a live one (TripSheet) or a completed one (the
 * CompletedTripSheet snapshot, frozen at completion — what was on the run
 * when it closed). Read in the caller's scope only; another scope's id is
 * not found. Nothing is stored: the workbook is built per request.
 */

import * as XLSX from "xlsx";
import { scopedPrisma } from "./db-scoped";
import type { ArchivedCollection, ArchivedStop } from "./trip-data";
import {
  type LayoutCollection,
  type LayoutStop,
  type LayoutTrip,
  SHEET_DATE_FORMAT,
  referenceCell,
  sheetDateSerial,
  sheetHeaders,
  sheetNameStem,
  tripSheetRows,
  worksheetName,
} from "./trip-sheet-layout";

export interface TripRef {
  id: string;
  /** A CompletedTripSheet id rather than a live TripSheet's. */
  completed: boolean;
}

/** A trip as its sheet lays it out, or null when there is none by that id in the scope. */
export async function loadLayoutTrip(tenantId: string, ref: TripRef): Promise<LayoutTrip | null> {
  return ref.completed ? loadCompleted(tenantId, ref.id) : loadLive(tenantId, ref.id);
}

async function loadLive(tenantId: string, id: string): Promise<LayoutTrip | null> {
  const db = scopedPrisma(tenantId);
  // Columns, never whole rows: a stop row carries its signature PNG.
  const trip = await db.tripSheet.findFirst({
    where: { id },
    select: {
      date: true,
      sourceFilename: true,
      source: true,
      regNo: true,
      driver: { select: { name: true } },
      vehicle: { select: { registration: true } },
      stops: {
        orderBy: { stopNumber: "asc" },
        select: { id: true, stopNumber: true, customerName: true, invoiceNumber: true, nop: true },
      },
      collections: {
        // As the trip card and the driver list them (TRIP_STOP_SELECT).
        orderBy: { collectionNo: "asc" },
        select: {
          stopId: true,
          collectionNo: true,
          type: true,
          upliftSubtype: true,
          originalInvoiceNo: true,
          expectedQty: true,
          collectionSource: true,
          customerName: true,
        },
      },
    },
  });
  if (!trip) return null;

  const stops: LayoutStop[] = trip.stops.map((s) => ({
    stopNumber: s.stopNumber,
    customerName: s.customerName,
    invoiceNumber: s.invoiceNumber,
    nop: s.nop,
    collections: [],
  }));
  const byStopId = new Map(trip.stops.map((s, i) => [s.id, stops[i]]));
  let next = Math.max(0, ...stops.map((s) => s.stopNumber)) + 1;
  for (const c of trip.collections) {
    const collection: LayoutCollection = {
      collectionNo: c.collectionNo,
      type: c.type,
      upliftSubtype: c.upliftSubtype,
      originalInvoiceNo: c.originalInvoiceNo,
      expectedQty: c.expectedQty,
      data: c.collectionSource === "DATA",
    };
    const stop = c.stopId ? byStopId.get(c.stopId) : undefined;
    if (stop) stop.collections.push(collection);
    // A live collection always hangs off a stop. Listed anyway rather than
    // dropped: a sheet missing a collection is a driver short of a job.
    else stops.push({ stopNumber: next++, customerName: c.customerName || "Unknown", invoiceNumber: "", nop: 0, collections: [collection] });
  }

  const manual = trip.source === "MANUAL";
  return {
    name: manual ? trip.sourceFilename : sheetNameStem(trip.sourceFilename),
    manual,
    date: trip.date.toISOString(),
    driverName: trip.driver.name,
    regNo: trip.regNo || trip.vehicle?.registration || "",
    completed: false,
    stops,
  };
}

async function loadCompleted(tenantId: string, id: string): Promise<LayoutTrip | null> {
  const db = scopedPrisma(tenantId);
  const sheet = await db.completedTripSheet.findFirst({
    where: { id },
    select: {
      sourceFilename: true,
      source: true,
      driverName: true,
      regNo: true,
      uploadedAt: true,
      stops: true,
      collections: true,
    },
  });
  if (!sheet) return null;

  const archivedStops = (Array.isArray(sheet.stops) ? sheet.stops : []) as unknown as ArchivedStop[];
  const archivedCollections = (Array.isArray(sheet.collections) ? sheet.collections : []) as unknown as ArchivedCollection[];

  // The snapshot did not freeze where a collection came from; the row it
  // names outlives the trip and still says.
  const ids = archivedCollections.map((c) => c.collectionId).filter((x): x is string => !!x);
  const dataIds = new Set(
    ids.length
      ? (
          await db.collection.findMany({
            where: { id: { in: ids }, collectionSource: "DATA" },
            select: { id: true },
          })
        ).map((c) => c.id)
      : []
  );

  const stops: LayoutStop[] = archivedStops.map((s) => ({
    stopNumber: s.stopNumber,
    customerName: s.customerName,
    invoiceNumber: s.invoiceNumber ?? "",
    nop: s.nop ?? 0,
    collections: [],
  }));
  const byNumber = new Map(stops.map((s) => [s.stopNumber, s]));
  let next = Math.max(0, ...stops.map((s) => s.stopNumber)) + 1;
  for (const c of archivedCollections) {
    const collection: LayoutCollection = {
      collectionNo: c.collectionNo,
      type: c.type,
      upliftSubtype: c.upliftSubtype,
      originalInvoiceNo: c.originalInvoiceNo,
      expectedQty: c.expectedQty,
      data: !!c.collectionId && dataIds.has(c.collectionId),
    };
    const stop = c.stopNumber != null ? byNumber.get(c.stopNumber) : undefined;
    if (stop) stop.collections.push(collection);
    else {
      const own: LayoutStop = { stopNumber: next++, customerName: c.customerName || "Unknown", invoiceNumber: "", nop: 0, collections: [collection] };
      stops.push(own);
    }
  }

  const manual = sheet.source === "MANUAL";
  return {
    name: manual ? sheet.sourceFilename : sheetNameStem(sheet.sourceFilename),
    manual,
    date: sheet.uploadedAt.toISOString(),
    driverName: sheet.driverName,
    regNo: sheet.regNo ?? "",
    completed: true,
    stops,
  };
}

/**
 * The trip as an .xlsx in the client's layout: one worksheet named after the
 * trip, its headers, one row per delivery and per collection. The date is an
 * Excel serial (as the client writes it) with a date format, so it reads
 * back as the same number and shows as a date.
 */
export function buildTripSheetWorkbook(trip: LayoutTrip): { buffer: Buffer; rows: number } {
  const rows = tripSheetRows(trip);
  const headers = sheetHeaders(rows);
  const date = sheetDateSerial(trip.date);
  const regNo = trip.regNo;

  const valueOf = (row: (typeof rows)[number], header: string): string | number => {
    switch (header) {
      case "date":
        return date;
      case "driver":
        return trip.driverName;
      case "regno":
        return regNo;
      case "customer":
        return row.customer;
      case "invoiceno":
        return referenceCell(row.invoiceNo);
      case "collectno":
        return referenceCell(row.collectNo);
      case "collecttype":
        return row.collectType;
      case "nop":
        return row.nop;
      default:
        return "";
    }
  };

  const aoa: (string | number)[][] = [headers, ...rows.map((r) => headers.map((h) => valueOf(r, h)))];
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  const dateCol = headers.indexOf("date");
  for (let r = 1; r <= rows.length; r++) {
    const cell = sheet[XLSX.utils.encode_cell({ r, c: dateCol })];
    if (cell) cell.z = SHEET_DATE_FORMAT;
  }
  const widths: Record<string, number> = {
    date: 12,
    driver: 24,
    regno: 12,
    customer: 36,
    invoiceno: 14,
    collectno: 20,
    collecttype: 14,
    nop: 6,
  };
  sheet["!cols"] = headers.map((h) => ({ wch: widths[h] ?? 12 }));

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, worksheetName(trip));
  const buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return { buffer, rows: rows.length };
}
