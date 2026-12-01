import { describe, it, expect } from "vitest";
import { draftReadiness, readDraftInput, readIsoDay, readNop, type DraftInput } from "@/lib/trip-draft-input";
import { draftRows, saIsoDay } from "@/lib/trip-draft";

const base = { tripDate: "2026-12-01", driverId: "drv", vehicleId: "veh" };

describe("readDraftInput", () => {
  it("reads a draft, trimming names and reading NOP as the Excel route does", () => {
    const r = readDraftInput({
      ...base,
      stops: [
        { customerName: "  Acme Hardware ", deliveries: [{ invoiceNo: "IV-1001", pdfFilename: "IV-1001.pdf", nop: "3" }], collections: [] },
        { customerName: "", deliveries: [], collections: [] },
      ],
    });
    expect(r).toEqual({
      ok: true,
      value: {
        ...base,
        stops: [
          { customerName: "Acme Hardware", deliveries: [{ invoiceNo: "IV-1001", pdfFilename: "IV-1001.pdf", nop: 3 }], collections: [] },
          { customerName: "", deliveries: [], collections: [] },
        ],
      },
    });
  });

  it("keeps a draft without a driver or vehicle (needed to deploy, not to save)", () => {
    const r = readDraftInput({ tripDate: "2026-12-01", driverId: "", vehicleId: null, stops: [] });
    expect(r).toMatchObject({ ok: true, value: { driverId: null, vehicleId: null } });
  });

  it("refuses a bad date, a missing stop list, an invoice twice, a path for a filename", () => {
    expect(readDraftInput({ ...base, tripDate: "2026-02-30", stops: [] }).ok).toBe(false);
    expect(readDraftInput({ ...base }).ok).toBe(false);
    const twice = readDraftInput({
      ...base,
      stops: [
        { customerName: "A", deliveries: [{ invoiceNo: "1", pdfFilename: "1.pdf", nop: 0 }] },
        { customerName: "B", deliveries: [{ invoiceNo: "1", pdfFilename: "1.PDF", nop: 0 }] },
      ],
    });
    expect(twice).toMatchObject({ ok: false, error: "Invoice 1 is on this trip twice." });
    const path = readDraftInput({
      ...base,
      stops: [{ customerName: "A", deliveries: [{ invoiceNo: "1", pdfFilename: "../1.pdf", nop: 0 }] }],
    });
    expect(path.ok).toBe(false);
  });

  it("caps the size of a draft", () => {
    const stops = Array.from({ length: 201 }, () => ({ customerName: "A", deliveries: [] }));
    expect(readDraftInput({ ...base, stops }).ok).toBe(false);
  });
});

describe("readNop / readIsoDay", () => {
  it("NOP: whole, non-negative, blank or nonsense is 0", () => {
    expect([readNop("4"), readNop(2.7), readNop(""), readNop("x"), readNop(-3), readNop(123456)]).toEqual([4, 2, 0, 0, 0, 9999]);
  });

  it("a real calendar day only", () => {
    expect(readIsoDay("2028-02-29")).toBe("2028-02-29");
    expect(readIsoDay("2026-02-29")).toBeNull();
    expect(readIsoDay("01/12/2026")).toBeNull();
  });

  it("today is the Johannesburg day", () => {
    // 23:30 UTC is already the next day in Johannesburg (UTC+2).
    expect(saIsoDay(new Date("2026-11-30T23:30:00Z"))).toBe("2026-12-01");
  });
});

describe("draftReadiness", () => {
  const ready: DraftInput = {
    ...base,
    stops: [{ customerName: "Acme", deliveries: [{ invoiceNo: "1", pdfFilename: "1.pdf", nop: 0 }], collections: [] }],
  };

  it("nothing missing on a complete draft; an empty visit is not a problem", () => {
    expect(draftReadiness({ ...ready, stops: [...ready.stops, { customerName: "", deliveries: [], collections: [] }] })).toEqual([]);
  });

  it("a driver, a vehicle chosen on purpose, an invoice, and a customer for every stop that delivers", () => {
    expect(draftReadiness({ ...base, driverId: null, vehicleId: null, stops: [] })).toEqual([
      "Choose a driver.",
      "Choose the vehicle.",
      "Add at least one invoice or collection.",
    ]);
    expect(draftReadiness({ ...ready, stops: [{ ...ready.stops[0], customerName: "" }] })).toEqual(["Stop 1 needs a customer."]);
  });
});

describe("draftRows", () => {
  it("one Excel-shaped row per invoice, in stop order, with the driver, registration and DD/MM/YYYY date", () => {
    const rows = draftRows(
      {
        tripDate: "2026-12-01",
        stops: [
          {
            customerName: "Acme",
            deliveries: [
              { invoiceNo: "IV-1001", pdfFilename: "IV-1001.pdf", nop: 2 },
              { invoiceNo: "IV-1002", pdfFilename: "IV-1002.pdf", nop: 0 },
            ],
            collections: [],
          },
          { customerName: "Empty visit", deliveries: [], collections: [] },
          { customerName: "Beta", deliveries: [{ invoiceNo: "1003", pdfFilename: "1003.pdf", nop: 1 }], collections: [] },
        ],
      } as never,
      "SAMANTHA",
      "CA 123-456"
    );
    expect(rows).toEqual([
      { date: "01/12/2026", driverName: "SAMANTHA", regNo: "CA 123-456", customerName: "Acme", invoiceNumber: "IV-1001", collectionNo: "", collectionType: "", originalInvoiceNo: "", collectQty: null, nop: 2 },
      { date: "01/12/2026", driverName: "SAMANTHA", regNo: "CA 123-456", customerName: "Acme", invoiceNumber: "IV-1002", collectionNo: "", collectionType: "", originalInvoiceNo: "", collectQty: null, nop: 0 },
      { date: "01/12/2026", driverName: "SAMANTHA", regNo: "CA 123-456", customerName: "Beta", invoiceNumber: "1003", collectionNo: "", collectionType: "", originalInvoiceNo: "", collectQty: null, nop: 1 },
    ]);
  });
});
