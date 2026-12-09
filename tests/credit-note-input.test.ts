import { describe, expect, it } from "vitest";
import {
  changedCreditFields,
  creditNoteVersion,
  describeCreditFields,
  describeTypedByHand,
  readAmount,
  readCreditDetails,
  readCreditLines,
  type CreditDetails,
} from "@/lib/credit-note-input";

const read: CreditDetails = {
  creditNo: "407712",
  invoiceNo: null,
  creditDate: "2026-10-16",
  accountNo: "C007H014",
  deliverToName: null,
  billToName: "CASH SALES",
  collectionRef: null,
  subtotal: 720,
  vatAmount: 108,
  total: 828,
  lines: [
    {
      productCode: "618ABG",
      shortName: "BATTERY",
      bin: "FLOOR",
      description: "BATT BM-618B41LB1 41AH 360CCA",
      qty: 1,
      unitPrice: 720,
      discountPct: 0,
      nett: 720,
    },
  ],
};

describe("readAmount", () => {
  it("reads what an office types", () => {
    expect(readAmount("828")).toBe(828);
    expect(readAmount("828.00")).toBe(828);
    expect(readAmount("R 1 234,56")).toBe(1234.56);
    expect(readAmount("1,234.56")).toBe(1234.56);
    expect(readAmount("720,5")).toBe(720.5);
    expect(readAmount(12.5)).toBe(12.5);
  });
  it("refuses what is not an amount", () => {
    for (const v of ["", "abc", "-5", "1.2.3", null, undefined, "R"]) expect(readAmount(v)).toBeNaN();
  });
});

describe("readAmount with commas", () => {
  it("reads a thousands comma as thousands, never as a decimal", () => {
    expect(readAmount("12,000")).toBe(12000);
    expect(readAmount("1,000")).toBe(1000);
    expect(readAmount("1,234,567.89")).toBe(1234567.89);
    expect(readAmount("12,50")).toBe(12.5);
    expect(readAmount("R 12 000,00")).toBe(12000);
  });
  it("refuses a comma it cannot place", () => {
    for (const v of ["12,3456", "1.234,56", "1,23,456", ",5", "12,"]) expect(readAmount(v)).toBeNaN();
  });
});

describe("readCreditDetails", () => {
  it("reads only the keys sent — an absent key is unchanged, blank clears", () => {
    const r = readCreditDetails({ invoiceNo: " IV-384281 ", deliverToName: "", subtotal: "720,00" });
    expect(r).toEqual({ ok: true, value: { invoiceNo: "IV-384281", deliverToName: null, subtotal: 720 } });
  });

  it("needs digits in the numbers Signex keys on", () => {
    expect(readCreditDetails({ invoiceNo: "ABC" })).toMatchObject({ ok: false, field: "invoiceNo" });
    expect(readCreditDetails({ creditNo: "CR-" })).toMatchObject({ ok: false, field: "creditNo" });
    expect(readCreditDetails({ creditNo: "CR-407712" })).toMatchObject({ ok: true });
  });

  it("takes a real date only", () => {
    expect(readCreditDetails({ creditDate: "2026-02-30" })).toMatchObject({ ok: false, field: "creditDate" });
    expect(readCreditDetails({ creditDate: "16/10/2026" })).toMatchObject({ ok: false, field: "creditDate" });
    expect(readCreditDetails({ creditDate: "2026-10-16" })).toEqual({ ok: true, value: { creditDate: "2026-10-16" } });
    expect(readCreditDetails({ creditDate: "" })).toEqual({ ok: true, value: { creditDate: null } });
  });

  it("refuses amounts that do not fit or are not money", () => {
    expect(readCreditDetails({ total: "12.345" })).toMatchObject({ ok: false, field: "total" });
    expect(readCreditDetails({ total: "99999999999" })).toMatchObject({ ok: false, field: "total" });
    expect(readCreditDetails({ vatAmount: "lots" })).toMatchObject({ ok: false, field: "vatAmount" });
  });

  it("is not fooled by a list or nothing", () => {
    expect(readCreditDetails(null)).toMatchObject({ ok: false });
    expect(readCreditDetails([])).toMatchObject({ ok: false });
  });
});

describe("readCreditLines", () => {
  it("drops blank rows, keeps the read-only columns and needs a quantity", () => {
    const r = readCreditLines([
      { productCode: "618ABG", shortName: "BATTERY", description: "BATT", qty: "1", unitPrice: "720", discountPct: "", nett: "720.00" },
      { productCode: "", description: "", qty: "", unitPrice: "", discountPct: "", nett: "" },
    ]);
    expect(r).toEqual({
      ok: true,
      lines: [{ productCode: "618ABG", shortName: "BATTERY", bin: null, description: "BATT", qty: 1, unitPrice: 720, discountPct: null, nett: 720 }],
    });
    expect(readCreditLines([{ description: "BATT", qty: "" }])).toMatchObject({ ok: false, line: 1 });
    expect(readCreditLines([{ description: "BATT", qty: "0" }])).toMatchObject({ ok: false, line: 1 });
    expect(readCreditLines([{ qty: "2" }])).toMatchObject({ ok: false, line: 1 });
    expect(readCreditLines([{ description: "BATT", qty: "1", discountPct: "120" }])).toMatchObject({ ok: false, line: 1 });
  });

  it("a code alone is a description", () => {
    expect(readCreditLines([{ productCode: "618ABG", qty: "2,5" }])).toMatchObject({
      ok: true,
      lines: [{ description: "618ABG", qty: 2.5 }],
    });
  });
});

describe("changedCreditFields", () => {
  it("names only what differs, in field order", () => {
    expect(changedCreditFields(read, { ...read, billToName: "CASH SALES", invoiceNo: "384281", total: 828 })).toEqual(["invoiceNo"]);
    expect(changedCreditFields(read, { deliverToName: "HELDERBERG", subtotal: 720 })).toEqual(["deliverToName"]);
  });
  it("sees a changed, added or removed line", () => {
    expect(changedCreditFields(read, { lines: read.lines.map((l) => ({ ...l })) })).toEqual([]);
    expect(changedCreditFields(read, { lines: [{ ...read.lines[0], qty: 2 }] })).toEqual(["lines"]);
    expect(changedCreditFields(read, { lines: [] })).toEqual(["lines"]);
    expect(changedCreditFields(read, { lines: [read.lines[0], read.lines[0]] })).toEqual(["lines"]);
  });
});

describe("changedCreditFields against what the reader stored", () => {
  it("does not count spacing the form would clean up as a change", () => {
    const stored: CreditDetails = { ...read, deliverToName: "HELDERBERG  MOTOR  SPARES " };
    expect(changedCreditFields(stored, { deliverToName: "HELDERBERG MOTOR SPARES" })).toEqual([]);
    expect(changedCreditFields(stored, { deliverToName: "CASH SALES" })).toEqual(["deliverToName"]);
  });
  it("does not count a read line the form would clean up as a change", () => {
    const line = read.lines[0];
    const stored: CreditDetails = { ...read, lines: [{ ...line, description: `  ${line.description.split(" ").join("  ")} ` }] };
    expect(changedCreditFields(stored, { lines: [line] })).toEqual([]);
    const noDescription: CreditDetails = { ...read, lines: [{ ...line, productCode: "ABC1", description: "" }] };
    expect(changedCreditFields(noDescription, { lines: [{ ...line, productCode: "ABC1", description: "ABC1" }] })).toEqual([]);
  });
});

describe("describeTypedByHand", () => {
  it("names each field under the person who typed it", () => {
    expect(describeTypedByHand(["invoiceNo", "vatAmount", "lines"], { invoiceNo: "Alice", lines: "Alice", vatAmount: "Bob" }, "Bob")).toBe(
      "Invoice no and Lines — by Alice; VAT — by Bob"
    );
  });
  it("falls back to the last corrector where no typist is recorded", () => {
    expect(describeTypedByHand(["invoiceNo", "deliverToName"], null, "dispatch")).toBe("Invoice no and Deliver to — by dispatch");
    expect(describeTypedByHand(["invoiceNo"], null, null)).toBe("Invoice no");
  });
});

describe("creditNoteVersion and describeCreditFields", () => {
  it("is the same from a Date and its ISO string, and moves with either part", () => {
    const at = new Date("2026-12-09T08:00:00Z");
    expect(creditNoteVersion(at, null)).toBe(creditNoteVersion(at.toISOString(), null));
    expect(creditNoteVersion(at, null)).not.toBe(creditNoteVersion(at, at));
  });
  it("lists fields as words, ignoring anything unknown", () => {
    expect(describeCreditFields(["invoiceNo"])).toBe("Invoice no");
    expect(describeCreditFields(["invoiceNo", "deliverToName", "lines", "bogus"])).toBe("Invoice no, Deliver to and Lines");
    expect(describeCreditFields([])).toBe("");
  });
});
