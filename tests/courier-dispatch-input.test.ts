import { describe, it, expect } from "vitest";
import { dispatchCustomers, dispatchTotals, readDispatchInput } from "@/lib/courier-dispatch-input";
import { COURIER_DISPATCH_PREFIX, formatManualTripNumber, isManualTripNumber } from "@/lib/trip-number-format";
import { readSheetFilename } from "@/lib/sheet-filename";

const keyOf = (n: string) => n.replace(/\D/g, "").replace(/^0+/, "");
const line = (over: Record<string, unknown> = {}) => ({
  invoiceNo: "IV-1001",
  customerName: "Acme Trading",
  waybillNo: "wb 501",
  parcels: "2",
  ...over,
});

describe("manual courier dispatch — the form's rules", () => {
  it("accepts a complete dispatch, tidied: waybill upper-cased, parcels a number", () => {
    const { input, problems } = readDispatchInput({ courierCompanyId: "cc1", lines: [line()] }, keyOf);
    expect(problems).toEqual([]);
    expect(input).toEqual({
      courierCompanyId: "cc1",
      lines: [{ invoiceNo: "IV-1001", customerName: "Acme Trading", waybillNo: "WB 501", parcels: 2 }],
    });
  });

  it("needs a courier company and at least one invoice", () => {
    const { problems } = readDispatchInput({ lines: [] }, keyOf);
    expect(problems.map((p) => p.message)).toEqual(["Choose the courier company.", "Add the invoices going with the courier."]);
  });

  it("needs a customer and a waybill on every invoice", () => {
    const { problems } = readDispatchInput(
      { courierCompanyId: "cc1", lines: [line({ customerName: "  " }), line({ invoiceNo: "IV-1002", waybillNo: "" })] },
      keyOf
    );
    expect(problems).toEqual([
      { line: 0, field: "customerName", message: "Enter the customer for IV-1001." },
      { line: 1, field: "waybillNo", message: "Enter the waybill for IV-1002." },
    ]);
  });

  it("refuses one invoice twice, compared by its number, not its spelling", () => {
    const { problems } = readDispatchInput(
      { courierCompanyId: "cc1", lines: [line(), line({ invoiceNo: "1001" })] },
      keyOf
    );
    expect(problems).toEqual([{ line: 1, field: "invoiceNo", message: "1001 is listed twice." }]);
  });

  it("refuses an invoice with no number Signex can read", () => {
    const { problems } = readDispatchInput({ courierCompanyId: "cc1", lines: [line({ invoiceNo: "scan" })] }, keyOf);
    expect(problems[0]).toMatchObject({ line: 0, field: "invoiceNo" });
  });

  it("a blank parcel count is packed with another — but one row must say how many", () => {
    const ok = readDispatchInput(
      { courierCompanyId: "cc1", lines: [line(), line({ invoiceNo: "IV-1002", parcels: "" })] },
      keyOf
    );
    expect(ok.problems).toEqual([]);
    expect(ok.input.lines[1].parcels).toBeNull();

    const none = readDispatchInput({ courierCompanyId: "cc1", lines: [line({ parcels: "" }), line({ invoiceNo: "IV-2", parcels: 0 })] }, keyOf);
    expect(none.problems).toEqual([
      { line: null, field: "parcels", message: "Enter how many parcels go — on at least one invoice." },
    ]);
  });

  it("refuses a parcel count that is not a whole number in range", () => {
    for (const parcels of ["1.5", "-1", "1000", "two"]) {
      const { problems } = readDispatchInput({ courierCompanyId: "cc1", lines: [line({ parcels })] }, keyOf);
      expect(problems[0]).toMatchObject({ line: 0, field: "parcels" });
    }
  });

  it("caps a dispatch at 200 invoices", () => {
    const lines = Array.from({ length: 201 }, (_, i) => line({ invoiceNo: `IV-${i + 1}` }));
    const { problems, input } = readDispatchInput({ courierCompanyId: "cc1", lines }, keyOf);
    expect(problems.map((p) => p.message)).toContain("A dispatch holds at most 200 invoices.");
    expect(input.lines).toHaveLength(200);
  });
});

describe("manual courier dispatch — the sheet it makes", () => {
  it("groups customers as an import does: spelling variants are one, in order of first appearance", () => {
    expect(
      dispatchCustomers([
        { customerName: "Kilo Hardware & Wholesaler" },
        { customerName: "Acme" },
        { customerName: "kilo hardware and wholesaler." },
      ])
    ).toEqual([
      { key: "kilo hardware and wholesaler", name: "Kilo Hardware & Wholesaler" },
      { key: "acme", name: "Acme" },
    ]);
  });

  it("totals every counted row's parcels and lists each waybill once", () => {
    expect(
      dispatchTotals([
        { waybillNo: "W1", parcels: 2 },
        { waybillNo: "W1", parcels: null },
        { waybillNo: "W2", parcels: 3 },
      ])
    ).toEqual({ waybills: ["W1", "W2"], parcels: 5 });
    expect(dispatchTotals([{ waybillNo: "W1", parcels: null }])).toEqual({ waybills: ["W1"], parcels: null });
  });

  it("is numbered SGX-…, never a manual trip number nor a Trip program courier number", () => {
    const no = formatManualTripNumber("P5", "261211", 4, COURIER_DISPATCH_PREFIX);
    expect(no).toBe("SGX-P5-261211-04");
    expect(formatManualTripNumber("", "261211", 4, COURIER_DISPATCH_PREFIX)).toBe("SGX-261211-04");
    expect(isManualTripNumber(no)).toBe(false);
    // A Trip program courier number is the digits of a cts- filename.
    expect(readSheetFilename("cts-200189-p5.xlsx")).toMatchObject({ number: "200189" });
    expect(no).not.toMatch(/^\d+$/);
  });
});
