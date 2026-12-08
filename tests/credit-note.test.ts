import { describe, it, expect } from "vitest";
import { extractPageItems } from "@/lib/invoice-header";
import {
  assessCreditNote,
  checkCreditFigures,
  parseAmount,
  readCreditNoteFromPages,
  readReferences,
  type CreditContext,
  type ParsedCreditNote,
} from "@/lib/credit-note";
import { CHAIN_WARNING_CODES, isChainWarning, issuesNeedingReason } from "@/lib/credit-warnings";
import { creditNotePdf, CR_407712_LINES, type CreditFixtureLine } from "./helpers/credit-note-fixture";

const read = async (pdf: Buffer) => readCreditNoteFromPages(await extractPageItems(pdf, 10));

const line = (n: number, over: Partial<CreditFixtureLine> = {}): CreditFixtureLine => ({
  productCode: `P${100 + n}`,
  shortName: `ITEM ${n}`,
  bin: `B${n}`,
  description: `PART NUMBER ${n} 12V`,
  qty: 1,
  unitPrice: 10 * n,
  disc: 0,
  nett: 10 * n,
  ...over,
});

describe("references in free text", () => {
  it.each([
    ["RFC INV 639568 CRC-23328", "639568", "CRC-23328"],
    ["INV-639568 / CRC 23328", "639568", "CRC 23328"],
    ["INV639568 CRC23328", "639568", "CRC23328"],
    ["Invoice No: 639568  Collection No: 1797", "639568", "Collection No: 1797"],
    ["inv # 639568 crcol-1797", "639568", "crcol-1797"],
    ["IV-639568 CR COL 1797", "639568", "CR COL 1797"],
    ["Against Invoice 639568", "639568", null],
    ["Credit Collection Sheet 001797", null, "Collection Sheet 001797"],
    ["CREDIT COLLECTION SHHET 001797", null, "COLLECTION SHHET 001797"],
    ["INV 2026-1047", "2026-1047", null],
  ])("%s", (line, invoiceNo, collectionRef) => {
    expect(readReferences([line])).toEqual({ invoiceNo, collectionRef });
  });

  it.each([
    "BANK ACCOUNT WILL NEVER CHANGE",
    "NEDBANK LTD 164826 ACC:1045733326",
    "CR NOTE 407712",
    "CR-407712",
    "Invoice date 16/10/2026",
    "Invoice to: 24 FABRIK STREET",
    "Invoice 16/10/2026",
    "Collection date 16/10/2026",
    "Collection 2026-10-16",
    "INVERTER 1000",
    "INV 12V",
    "INV 1 of 2",
  ])("is not a reference: %s", (line) => {
    expect(readReferences([line])).toEqual({ invoiceNo: null, collectionRef: null });
  });

  it("does not take a collection number for a missing invoice", () => {
    expect(readReferences(["RFC INV CRC-23328"])).toEqual({ invoiceNo: null, collectionRef: "CRC-23328" });
  });

  it("two different numbers is no answer; the same one repeated is still one", () => {
    expect(readReferences(["INV 639568", "INV 639569"]).invoiceNo).toBeNull();
    expect(readReferences(["CRC-23328 CRC-23329"]).collectionRef).toBeNull();
    expect(readReferences(["INV 639568", "INV 639568"]).invoiceNo).toBe("639568");
  });
});

describe("reading the client's credit note", () => {
  it("reads CR-407712's header, its one line and its totals", async () => {
    const note = await read(await creditNotePdf());

    expect(note).toMatchObject({
      creditNo: "407712",
      invoiceNo: "384281",
      // The "Invoice date" box, not the Order date (19/07/2024) beside it.
      creditDate: "2026-10-16",
      accountNo: "C007H014",
      deliverToName: "HELDERBERG MOTOR SPARES",
      billToName: "HELDERBERG MOTOR SPARES",
      subtotal: 720,
      vatAmount: 108,
      total: 828,
    });
    expect(note.lines).toEqual([
      {
        lineNo: 1,
        productCode: "618ABG",
        shortName: "BATTERY",
        bin: "FLOOR",
        description: "BATT BM-618B41LB1 41AH 360CCA",
        qty: 1,
        unitPrice: 720,
        discountPct: 0,
        nett: 720,
      },
    ]);
    expect(checkCreditFigures(note, 0.15)).toEqual([]);
  });

  it("never reads the Other / Brand / Uom row as a line", async () => {
    const note = await read(await creditNotePdf({ pages: [[line(1), line(2), line(3)]] }));
    expect(note.lines.map((l) => l.productCode)).toEqual(["P101", "P102", "P103"]);
    for (const l of note.lines) {
      expect(l.description).not.toMatch(/UNITECH|EACH|Brand|Other/);
      expect(l.shortName).not.toMatch(/,,/);
    }
  });

  it("reads lines on every page, with discounts and quantities over one", async () => {
    const discounted = line(4, { qty: 10, unitPrice: 4.05, disc: 30, nett: 28.3 });
    const pages = [
      [line(1), line(2), line(3)],
      [discounted, line(5, { qty: 3, unitPrice: 12.5, nett: 37.5 })],
    ];
    const note = await read(await creditNotePdf({ pages }));

    expect(note.lines).toHaveLength(5);
    expect(note.lines.map((l) => l.lineNo)).toEqual([1, 2, 3, 4, 5]);
    expect(note.lines[3]).toMatchObject({ productCode: "P104", qty: 10, unitPrice: 4.05, discountPct: 30, nett: 28.3 });
    expect(note.subtotal).toBe(10 + 20 + 30 + 28.3 + 37.5);
    expect(checkCreditFigures(note, 0.15)).toEqual([]);
  });

  it("does not mistake an invoice reference for the credit number", async () => {
    const note = await read(await creditNotePdf({ creditNo: "CN-5001", invoiceNo: "IV-384281" }));
    expect(note.creditNo).toBe("CN-5001");
    expect(note.invoiceNo).toBe("IV-384281");
  });

  it("leaves the invoice null when the note does not print one", async () => {
    expect((await read(await creditNotePdf({ invoiceNo: null }))).invoiceNo).toBeNull();
    expect((await read(await creditNotePdf({ layout: "CR-407710", invoiceNo: null }))).invoiceNo).toBeNull();
  });

  it("reads the invoice and collection from the free-text footer line", async () => {
    const note = await read(await creditNotePdf({ invoiceNo: null, reference: "RFC INV 639568 CRC-23328" }));
    expect(note).toMatchObject({ invoiceNo: "639568", collectionRef: "CRC-23328" });
  });

  it("prefers a labelled invoice to the footer, and still takes the footer's collection", async () => {
    const note = await read(await creditNotePdf({ invoiceNo: "384281", reference: "RFC INV 639568 CRC-23328" }));
    expect(note).toMatchObject({ invoiceNo: "384281", collectionRef: "CRC-23328" });
  });

  it("never takes a reference from a product line", async () => {
    const inverter = line(1, { description: "INV 1000 COL 2000 PURE SINE" });
    const note = await read(await creditNotePdf({ invoiceNo: null, pages: [[inverter]] }));
    expect(note).toMatchObject({ invoiceNo: null, collectionRef: null });
  });

  it("names no collection on the client's existing layouts", async () => {
    expect((await read(await creditNotePdf())).collectionRef).toBeNull();
    expect((await read(await creditNotePdf({ layout: "CR-407710" }))).collectionRef).toBeNull();
  });
});

describe("the later layout: the invoice as a column of the heading row (CR-407710)", () => {
  it("reads the number under the Invoice no heading — not Branch's, nor a date", async () => {
    // As printed: 775.50 × 15% is 116.325, which floating point rounds down.
    const note = await read(await creditNotePdf({ layout: "CR-407710", vat: 116.33, total: 891.83 }));

    expect(note).toMatchObject({
      creditNo: "407710",
      invoiceNo: "130522",
      creditDate: "2025-11-25",
      accountNo: "V002",
      deliverToName: "VISA AUTO ELECTRICAL",
      subtotal: 775.5,
      vatAmount: 116.33,
      total: 891.83,
    });
    expect(checkCreditFigures(note, 0.15)).toEqual([]);
  });

  it("reads its lines: bins left of their heading, and no second code under a product no", async () => {
    const note = await read(await creditNotePdf({ layout: "CR-407710" }));

    expect(note.lines.map((l) => [l.productCode, l.shortName, l.bin, l.qty, l.discountPct, l.nett])).toEqual([
      ["220740I", "CABLE 7COR 0.75 P30M", "17G2", 1, 30, 537.18],
      ["431456M", "REG", "11B5", 1, 25, 151.78],
      ["0986AH0250", "RELAY", "12F7", 2, 25, 86.54],
    ]);
  });

  it("keeps a lettered invoice reference whole", async () => {
    expect((await read(await creditNotePdf({ layout: "CR-407710", invoiceNo: "IV-130522" }))).invoiceNo).toBe(
      "IV-130522"
    );
  });
});

describe("parseAmount", () => {
  it.each([
    ["720.00", 720],
    ["1,234.56", 1234.56],
    ["1 234.56", 1234.56],
    ["R 828.00", 828],
    ["720,00", 720],
    ["720.00-", -720],
    ["-15.5", -15.5],
    ["0", 0],
  ])("%s → %s", (raw, value) => expect(parseAmount(raw)).toBe(value));

  it.each(["10.200", "C007H014", "16/10/2026", "", "1.2.3"])("%s is not an amount", (raw) =>
    expect(parseAmount(raw)).toBeNull()
  );
});

// ─── The note's own figures ────────────────────────────────────────────

const parsed = (over: Partial<ParsedCreditNote> = {}): ParsedCreditNote => ({
  creditNo: "407712",
  invoiceNo: "384281",
  collectionRef: null,
  creditDate: "2026-10-16",
  accountNo: "C007H014",
  deliverToName: "HELDERBERG MOTOR SPARES",
  billToName: "HELDERBERG MOTOR SPARES",
  lines: [
    {
      lineNo: 1,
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
  subtotal: 720,
  vatAmount: 108,
  total: 828,
  ...over,
});

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe("checkCreditFigures", () => {
  it("flags lines that do not add up to the sub total — a line was missed", async () => {
    const note = await read(await creditNotePdf({ pages: [[line(1), line(2)]], subtotal: 60, vat: 9, total: 69 }));
    const issues = checkCreditFigures(note, 0.15);
    expect(codes(issues)).toEqual(["LINES_TOTAL"]);
    expect(issues[0].level).toBe("review");
  });

  it("flags VAT that is not the configured rate, and a total that is not sub total plus VAT", () => {
    expect(codes(checkCreditFigures(parsed({ vatAmount: 100.8, total: 820.8 }), 0.15))).toEqual(["VAT_MISMATCH"]);
    expect(codes(checkCreditFigures(parsed({ vatAmount: 100.8, total: 820.8 }), 0.14))).toEqual([]);
    expect(codes(checkCreditFigures(parsed({ total: 900 }), 0.15))).toEqual(["TOTAL_MISMATCH"]);
  });

  it("accepts the per-unit rounding after a discount, and flags a line that is simply wrong", () => {
    const discounted = { lineNo: 1, productCode: "F", shortName: null, bin: null, description: "FUSE", qty: 10, unitPrice: 4.05, discountPct: 30, nett: 28.3 };
    expect(codes(checkCreditFigures(parsed({ lines: [discounted], subtotal: 28.3, vatAmount: 4.25, total: 32.55 }), 0.15))).toEqual([]);
    expect(
      codes(checkCreditFigures(parsed({ lines: [{ ...discounted, nett: 30 }], subtotal: 30, vatAmount: 4.5, total: 34.5 }), 0.15))
    ).toEqual(["LINE_AMOUNT"]);
  });

  it("asks for review when no totals could be read", () => {
    expect(codes(checkCreditFigures(parsed({ subtotal: null, vatAmount: null, total: null }), 0.15))).toEqual(["TOTALS_UNREAD"]);
  });
});

// ─── Assessment: by invoice only ────────────────────────────────────────

const context = (over: Partial<CreditContext> = {}): CreditContext => ({
  vatRate: 0.15,
  invoice: { invoiceNo: "384281", customerName: "HELDERBERG MOTOR SPARES" },
  delivery: { signed: true, onRun: null },
  collections: [{ collectionNo: "1797", status: "COLLECTED" }],
  ...over,
});

describe("assessCreditNote", () => {
  it("a note against a delivered invoice with a signed collection is RECEIVED with nothing to look at", () => {
    expect(assessCreditNote(parsed(), context(), "TEXT")).toEqual({ status: "RECEIVED", issues: [] });
  });

  it("an invoice that never had a collection is a warning, never a review", () => {
    const result = assessCreditNote(parsed(), context({ collections: [] }), "TEXT");
    expect(result.status).toBe("RECEIVED");
    expect(codes(result.issues)).toEqual(["NO_COLLECTION"]);
    expect(result.issues[0].level).toBe("warning");
  });

  it("an unsigned invoice is a warning — and says which run still holds it", () => {
    const unsigned = assessCreditNote(parsed(), context({ delivery: { signed: false, onRun: null } }), "TEXT");
    expect(unsigned.status).toBe("RECEIVED");
    expect(codes(unsigned.issues)).toEqual(["INVOICE_NOT_SIGNED"]);
    const onRun = assessCreditNote(parsed(), context({ delivery: { signed: false, onRun: { driverName: "Sam Driver" } } }), "TEXT");
    expect(codes(onRun.issues)).toEqual(["INVOICE_NOT_SIGNED"]);
    expect(onRun.issues[0].message).toContain("Sam Driver");
  });

  it("no delivery warning when the delivery could not be told", () => {
    expect(assessCreditNote(parsed(), context({ delivery: null }), "TEXT").issues).toEqual([]);
  });

  it("a collection against the invoice not signed yet is a warning, one per collection", () => {
    const result = assessCreditNote(
      parsed(),
      context({
        collections: [
          { collectionNo: "1797", status: "PENDING" },
          { collectionNo: "1798", status: "REFUSED" },
          { collectionNo: "1799", status: "PARTIAL" },
        ],
      }),
      "TEXT"
    );
    expect(result.status).toBe("RECEIVED");
    expect(codes(result.issues)).toEqual(["COLLECTION_NOT_SIGNED", "COLLECTION_NOT_SIGNED"]);
    expect(result.issues.map((i) => i.message).join(" ")).toMatch(/1797.*1798/);
  });

  it("an invoice not in the registry is a warning; the delivery check is skipped, the collection one is not", () => {
    const result = assessCreditNote(parsed(), context({ invoice: null, delivery: null, collections: [] }), "TEXT");
    expect(result.status).toBe("RECEIVED");
    expect(codes(result.issues)).toEqual(["INVOICE_UNKNOWN", "NO_COLLECTION"]);
  });

  it("several warnings apply at once, none of them blocking", () => {
    const result = assessCreditNote(
      parsed(),
      context({ delivery: { signed: false, onRun: null }, collections: [{ collectionNo: "1797", status: "PENDING" }] }),
      "TEXT"
    );
    expect(result.status).toBe("RECEIVED");
    expect(codes(result.issues)).toEqual(["INVOICE_NOT_SIGNED", "COLLECTION_NOT_SIGNED"]);
  });

  it("an unread invoice number still needs review", () => {
    const result = assessCreditNote(parsed({ invoiceNo: null }), context(), "TEXT");
    expect(result.status).toBe("NEEDS_REVIEW");
    expect(codes(result.issues)).toEqual(["INVOICE_NO_UNREAD"]);
  });

  it("a printed collection reference no longer decides anything", () => {
    expect(assessCreditNote(parsed({ collectionRef: "CRC-9" }), context(), "TEXT")).toEqual({ status: "RECEIVED", issues: [] });
  });

  it("warns on another customer's name, and on a scan", () => {
    const result = assessCreditNote(
      parsed({ deliverToName: "SOMEONE ELSE", billToName: "SOMEONE ELSE" }),
      context(),
      "AI"
    );
    expect(result.status).toBe("RECEIVED");
    expect(codes(result.issues)).toEqual(["CUSTOMER_MISMATCH", "READ_FROM_SCAN"]);
  });
});

describe("the invoice warnings (lib/credit-warnings.ts)", () => {
  it("are exactly the four chain warnings", () => {
    expect([...CHAIN_WARNING_CODES].sort()).toEqual(["COLLECTION_NOT_SIGNED", "INVOICE_NOT_SIGNED", "INVOICE_UNKNOWN", "NO_COLLECTION"]);
  });

  it("never need a reason to sign; the note's own issues do", () => {
    const result = assessCreditNote(
      parsed({ deliverToName: "SOMEONE ELSE", billToName: "SOMEONE ELSE" }),
      context({ invoice: { invoiceNo: "384281", customerName: "HELDERBERG MOTOR SPARES" }, collections: [] }),
      "TEXT"
    );
    expect(codes(result.issues)).toEqual(["CUSTOMER_MISMATCH", "NO_COLLECTION"]);
    expect(codes(issuesNeedingReason(result.issues))).toEqual(["CUSTOMER_MISMATCH"]);
    expect(isChainWarning({ code: "NO_COLLECTION" })).toBe(true);
    expect(isChainWarning({ code: "TOTAL_MISMATCH" })).toBe(false);
  });
});

describe("the fixture", () => {
  it("is the one-line note", () => expect(CR_407712_LINES).toHaveLength(1));
});

describe("the warnings the sign screen showed", () => {
  it("match in any order, repeats counted, the note's own issues ignored", async () => {
    const { sameChainWarnings } = await import("@/lib/credit-warnings");
    const now = [
      { code: "SUBTOTAL_MISMATCH", message: "Lines do not add up" },
      { code: "INVOICE_NOT_SIGNED", message: "On a live run" },
      { code: "COLLECTION_NOT_SIGNED", message: "C1 not signed" },
      { code: "COLLECTION_NOT_SIGNED", message: "C2 not signed" },
    ];
    expect(sameChainWarnings(["C2 not signed", "On a live run", "C1 not signed"], now)).toBe(true);
    expect(sameChainWarnings(["On a live run", "C1 not signed"], now)).toBe(false);
    expect(sameChainWarnings([], [{ code: "SUBTOTAL_MISMATCH", message: "x" }])).toBe(true);
  });
});
