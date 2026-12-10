/**
 * The trip sheet export (session 10): the layout rules, and the round trip —
 * a trip exported as Excel and uploaded again reads back as the same stops,
 * jobs, grouping and order (DATA collections' lines aside: a sheet has no
 * column for them).
 *
 * The parser's reach-outs are stubbed as in trip-sheet-golden.test.ts, so
 * this needs no database or OneDrive. The isolation suite repeats the round
 * trip on a manual trip deployed for real, read back in another scope.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import * as XLSX from "xlsx";

vi.mock("@/lib/invoices", () => ({
  listInvoiceFiles: vi.fn(async () => []),
}));

vi.mock("@/lib/accounts", () => ({
  listDrivers: vi.fn(async () => [
    { id: "drv-1", name: "Thandi Nkosi" },
    { id: "drv-jhb", name: "DRIVER (JHB)" },
  ]),
}));

vi.mock("@/lib/collections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/collections")>();
  return {
    ...actual,
    listCollectionFolder: vi.fn(async () => ({ source: "onedrive" as const, folderPath: "/Signex/Collections", documents: [] })),
  };
});

vi.mock("@/lib/db-scoped", () => ({
  scopedPrisma: () => ({
    stop: { findMany: async () => [] },
    courierTripSheetInvoice: { findMany: async () => [] },
    tripDraftDelivery: { findMany: async () => [] },
    collection: { findMany: async () => [] },
    appConfig: { findUnique: async () => null },
  }),
}));

import { parseTripSheet, type ParseResult } from "@/lib/trip-parser";
import { buildTripSheetWorkbook } from "@/lib/trip-sheet-export";
import {
  type LayoutTrip,
  collectTypeText,
  exportFilename,
  referenceCell,
  sheetDateLabel,
  sheetDateSerial,
  sheetHeaders,
  tripSheetRows,
  worksheetName,
} from "@/lib/trip-sheet-layout";
import { parseCollectionTyping } from "@/lib/trip-parser";
import { readSheetFilename } from "@/lib/sheet-filename";

const FIXTURES = path.join(__dirname, "fixtures", "sheets");

/** What the round trip must keep: per driver, the stops and their jobs, in order. */
function shapeOf(result: ParseResult) {
  return result.driverResults.map((d) => ({
    driverName: d.driverName,
    regNo: d.regNo,
    stops: d.stops.map((s) => ({
      stopNumber: s.stopNumber,
      customerName: s.customerName,
      invoiceNumber: s.invoiceNumber,
      nop: s.nop,
      collections: (s.collections ?? []).map((c) => ({
        collectionNo: c.collectionNo,
        type: c.type,
        upliftSubtype: c.upliftSubtype,
        originalInvoiceNo: c.originalInvoiceNo,
        expectedQty: c.expectedQty,
      })),
    })),
  }));
}

/** A parsed driver group as the export would hold it — the trip that group deployed as. */
function tripOf(result: ParseResult, index: number, name: string): LayoutTrip {
  const d = result.driverResults[index];
  return {
    name,
    manual: false,
    date: "2026-10-20T06:00:00.000Z",
    driverName: d.driverName,
    regNo: d.regNo,
    completed: false,
    stops: d.stops.map((s) => ({
      stopNumber: s.stopNumber,
      customerName: s.customerName,
      invoiceNumber: s.invoiceNumber,
      nop: s.nop,
      collections: (s.collections ?? []).map((c) => ({
        collectionNo: c.collectionNo,
        type: c.type,
        upliftSubtype: c.upliftSubtype ?? null,
        originalInvoiceNo: c.originalInvoiceNo ?? null,
        expectedQty: c.expectedQty ?? null,
        data: false,
      })),
    })),
  };
}

async function reupload(trip: LayoutTrip): Promise<ParseResult> {
  const { buffer } = buildTripSheetWorkbook(trip);
  return parseTripSheet("tenant-1", buffer, exportFilename(trip));
}

/** A manual trip with every shape a sheet can carry. */
const MANUAL: LayoutTrip = {
  name: "SX-P5-261210-03",
  manual: true,
  date: "2026-12-09T23:30:00.000Z", // 10 Dec in Johannesburg
  driverName: "Thandi Nkosi",
  regNo: "CA 123-456",
  completed: false,
  stops: [
    {
      stopNumber: 1,
      customerName: "Acme Hardware",
      invoiceNumber: "IV-646393",
      nop: 3,
      collections: [
        // Against an invoice, booked in the builder.
        { collectionNo: "SX-P5-261210-03-C1", type: "CREDIT_RETURN", upliftSubtype: null, originalInvoiceNo: "640001", expectedQty: 2, data: true },
        // Crates, no invoice.
        { collectionNo: "SX-P5-261210-03-C2", type: "NON_CREDIT_UPLIFT", upliftSubtype: "EQUIPMENT_OR_CRATES", originalInvoiceNo: null, expectedQty: 6, data: true },
      ],
    },
    // A second invoice for the same customer is its own stop.
    { stopNumber: 2, customerName: "Acme Hardware", invoiceNumber: "646400", nop: 0, collections: [] },
    // A collection-only stop.
    {
      stopNumber: 3,
      customerName: "Beta Supplies",
      invoiceNumber: "",
      nop: 0,
      collections: [
        { collectionNo: "SX-P5-261210-03-C3", type: "NON_CREDIT_UPLIFT", upliftSubtype: "DOCUMENTS", originalInvoiceNo: null, expectedQty: null, data: true },
        { collectionNo: "SX-P5-261210-03-C4", type: "NON_CREDIT_UPLIFT", upliftSubtype: "COMPANY_PARCEL", originalInvoiceNo: null, expectedQty: 1, data: true },
      ],
    },
    { stopNumber: 4, customerName: "Cape Fittings", invoiceNumber: "007788", nop: 12, collections: [] },
    // An Excel collection added to a live run under the customer's other spelling.
    {
      stopNumber: 5,
      customerName: "Delta Trading",
      invoiceNumber: "IV-650000",
      nop: 1,
      collections: [{ collectionNo: "CRC-23328", type: "CREDIT_RETURN", upliftSubtype: null, originalInvoiceNo: "IV-649999", expectedQty: 4, data: false }],
    },
  ],
};

describe("trip sheet layout", () => {
  it("one row per delivery, then that stop's collections, stops in order", () => {
    const shuffled = { ...MANUAL, stops: [...MANUAL.stops].reverse() };
    const rows = tripSheetRows(shuffled);
    expect(rows.map((r) => [r.stopNumber, r.kind, r.invoiceNo, r.collectNo])).toEqual([
      [1, "delivery", "IV-646393", ""],
      [1, "collection", "640001", "SX-P5-261210-03-C1"],
      [1, "collection", "", "SX-P5-261210-03-C2"],
      [2, "delivery", "646400", ""],
      [3, "collection", "", "SX-P5-261210-03-C3"],
      [3, "collection", "", "SX-P5-261210-03-C4"],
      [4, "delivery", "007788", ""],
      [5, "delivery", "IV-650000", ""],
      [5, "collection", "IV-649999", "CRC-23328"],
    ]);
    // A collection row's NOP is what to collect; none expected is 0.
    expect(rows.filter((r) => r.kind === "collection").map((r) => r.nop)).toEqual([2, 6, 0, 1, 4]);
    // Every row carries its stop's customer.
    expect(rows.find((r) => r.collectNo === "SX-P5-261210-03-C4")?.customer).toBe("Beta Supplies");
  });

  it("the client's seven headers; collecttype only when a collection is not a credit return", () => {
    const creditOnly: LayoutTrip = { ...MANUAL, stops: [MANUAL.stops[4]] };
    expect(sheetHeaders(tripSheetRows(creditOnly))).toEqual(["date", "driver", "regno", "customer", "invoiceno", "collectno", "nop"]);
    expect(sheetHeaders(tripSheetRows(MANUAL))).toEqual([
      "date",
      "driver",
      "regno",
      "customer",
      "invoiceno",
      "collectno",
      "collecttype",
      "nop",
    ]);
  });

  it("collecttype text reads back as the same type", () => {
    const kinds: [string, string | null][] = [
      ["CREDIT_RETURN", null],
      ["NON_CREDIT_UPLIFT", "COMPANY_PARCEL"],
      ["NON_CREDIT_UPLIFT", "EQUIPMENT_OR_CRATES"],
      ["NON_CREDIT_UPLIFT", "DOCUMENTS"],
      ["NON_CREDIT_UPLIFT", "SPECIAL_REQUEST"],
    ];
    for (const [type, sub] of kinds) {
      expect(parseCollectionTyping(collectTypeText(type, sub))).toEqual({ type, upliftSubtype: sub });
    }
    // An uplift with no subtype has always meant a parcel.
    expect(parseCollectionTyping(collectTypeText("NON_CREDIT_UPLIFT", null)).upliftSubtype).toBe("COMPANY_PARCEL");
  });

  it("numbers as numbers, as the client writes them; leading zeros and letters stay text; none is 0", () => {
    expect(referenceCell("900986")).toBe(900986);
    expect(referenceCell("007788")).toBe("007788");
    expect(referenceCell("IV-646393")).toBe("IV-646393");
    expect(referenceCell("")).toBe(0);
    expect(referenceCell("  ")).toBe(0);
  });

  it("the date is the Johannesburg day, as an Excel serial", () => {
    // The client's fixtures carry 46316 = 21 Oct 2026.
    expect(sheetDateSerial("2026-10-21T08:00:00.000Z")).toBe(46316);
    expect(sheetDateLabel("2026-10-21T08:00:00.000Z")).toBe("21 Oct 2026");
    // 23:30 UTC is already the next day in Johannesburg.
    expect(sheetDateSerial("2026-12-09T23:30:00.000Z")).toBe(sheetDateSerial("2026-12-10T12:00:00.000Z"));
    expect(sheetDateLabel("2026-12-09T23:30:00.000Z")).toBe("10 Dec 2026");
  });

  it("file and worksheet names", () => {
    expect(exportFilename({ name: "ts-100001-p5", manual: false })).toBe("ts-100001-p5.xlsx");
    expect(exportFilename({ name: "SX-P5-261210-03", manual: true })).toBe("Trip sheet SX-P5-261210-03.xlsx");
    // Never read as a courier sheet's own prefix, and a trip sheet's export keeps its own.
    expect(readSheetFilename("ts-100001-p5.xlsx")?.kind).toBe("TRIP_SHEET");
    expect(readSheetFilename("Trip sheet SX-P5-261210-03.xlsx")?.kind).not.toBe("COURIER_TRIP_SHEET");
    expect(exportFilename({ name: 'a/b:c*"d', manual: false })).toBe("a-b-c-d.xlsx");
    expect(worksheetName({ name: "SX-P5-261210-03" })).toBe("SX-P5-261210-03");
    expect(worksheetName({ name: "x".repeat(40) })).toHaveLength(31);
    expect(worksheetName({ name: "[a]:b" })).toBe("-a-b");
    expect(worksheetName({ name: "" })).toBe("Trip Sheet");
  });
});

describe("the Excel export", () => {
  it("is the client's layout: one worksheet named after the trip, typed cells, a dated serial", () => {
    const { buffer, rows } = buildTripSheetWorkbook(MANUAL);
    expect(rows).toBe(9);
    // Read as the trip parser reads (readGrid): the date comes back as its serial.
    const book = XLSX.read(buffer, { type: "buffer" });
    expect(book.SheetNames).toEqual(["SX-P5-261210-03"]);
    const sheet = book.Sheets["SX-P5-261210-03"];
    const grid = XLSX.utils.sheet_to_json<(string | number)[]>(sheet, { header: 1 });
    expect(grid[0]).toEqual(["date", "driver", "regno", "customer", "invoiceno", "collectno", "collecttype", "nop"]);
    expect(grid[1]).toEqual([sheetDateSerial(MANUAL.date), "Thandi Nkosi", "CA 123-456", "Acme Hardware", "IV-646393", 0, "", 3]);
    expect(grid[2]).toEqual([sheetDateSerial(MANUAL.date), "Thandi Nkosi", "CA 123-456", "Acme Hardware", 640001, "SX-P5-261210-03-C1", "Credit Return", 2]);
    expect(grid[3][4]).toBe(0); // an ad hoc collection: no invoice
    expect(sheet.A2.t).toBe("n");
    // …and carries a date format, so Excel shows it as one.
    const formatted = XLSX.read(buffer, { type: "buffer", cellNF: true }).Sheets["SX-P5-261210-03"];
    expect(formatted.A2.z).toBe("d mmm yyyy");
  });

  it("round trip: a manual trip comes back as the same stops, jobs, grouping and order", async () => {
    const back = await reupload(MANUAL);
    expect(back.success).toBe(true);
    expect(back.driverResults).toHaveLength(1);
    const [driver] = shapeOf(back);
    expect(driver.driverName).toBe("Thandi Nkosi");
    expect(driver.regNo).toBe("CA 123-456");
    expect(driver.stops).toEqual(
      MANUAL.stops.map((s) => ({
        stopNumber: s.stopNumber,
        customerName: s.customerName,
        invoiceNumber: s.invoiceNumber,
        nop: s.nop,
        collections: s.collections.map((c) => ({
          collectionNo: c.collectionNo,
          type: c.type,
          upliftSubtype: c.upliftSubtype,
          originalInvoiceNo: c.originalInvoiceNo,
          expectedQty: c.expectedQty,
        })),
      }))
    );
    // It comes back as a Trip program sheet: nothing on it is a DATA collection.
    expect(back.dataCollections).toBeUndefined();
  });

  for (const name of ["ts-100001-p5.xls", "ts-100002-j12.xls", "ts-100003-c2.xls"]) {
    it(`round trip of the client's own sheet: ${name}`, async () => {
      const original = await parseTripSheet("tenant-1", fs.readFileSync(path.join(FIXTURES, name)), name);
      expect(original.success).toBe(true);
      for (let i = 0; i < original.driverResults.length; i++) {
        const trip = tripOf(original, i, name.replace(/\.xls$/, ""));
        const back = await reupload(trip);
        expect(shapeOf(back)).toEqual([shapeOf(original)[i]]);
      }
    });
  }
});
