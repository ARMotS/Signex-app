import { describe, it, expect } from "vitest";
import {
  COLLECT_KINDS,
  draftIssues,
  draftReadiness,
  readDraftInput,
  returnReasonText,
  type DraftInput,
} from "@/lib/trip-draft-input";
import { draftRows } from "@/lib/trip-draft";
import { parseCollectionTyping } from "@/lib/trip-parser";
import { sameCollectionNumber, collectionMatchKeys } from "@/lib/collections";
import { bookedPerLine, overbookings, type InvoiceLineQty } from "@/lib/collection-booking";
import { storedDraftLines } from "@/lib/draft-collections";
import { deployedStops } from "@/lib/trip-deploy";

const base = { tripDate: "2026-12-01", driverId: "drv", vehicleId: "veh" };

const againstInvoice = {
  collectionNo: null,
  invoiceNo: "IV-646393",
  kind: "CREDIT_RETURN",
  reason: "Damaged",
  reasonNote: " box crushed ",
  notes: "",
  nop: "2",
  lines: [{ itemCode: "658A 24", shortName: "SINE", description: "Pure sine inverter", qty: 2, uom: "EACH" }],
};

describe("readDraftInput — collections", () => {
  it("reads a collection against an invoice: always a credit return, trimmed, NOP read as on a sheet", () => {
    const r = readDraftInput({
      ...base,
      stops: [{ customerName: "Acme", deliveries: [], collections: [{ ...againstInvoice, kind: "DOCUMENTS" }] }],
    });
    expect(r).toEqual({
      ok: true,
      value: {
        ...base,
        stops: [
          {
            customerName: "Acme",
            deliveries: [],
            collections: [
              {
                collectionNo: null,
                invoiceNo: "IV-646393",
                kind: "CREDIT_RETURN",
                reason: "Damaged",
                reasonNote: "box crushed",
                notes: null,
                nop: 2,
                lines: [{ itemCode: "658A 24", shortName: "SINE", description: "Pure sine inverter", qty: 2, uom: "EACH" }],
              },
            ],
          },
        ],
      },
    });
  });

  it("a custom uplift has no return reason", () => {
    const r = readDraftInput({
      ...base,
      stops: [
        {
          customerName: "Acme",
          deliveries: [],
          collections: [{ kind: "EQUIPMENT_OR_CRATES", reason: "Damaged", reasonNote: "x", lines: [{ description: "Crate", qty: "4" }] }],
        },
      ],
    });
    expect(r).toMatchObject({
      ok: true,
      value: { stops: [{ collections: [{ kind: "EQUIPMENT_OR_CRATES", reason: null, reasonNote: null, invoiceNo: null }] }] },
    });
  });

  it("refuses an unknown kind, a blank item, a quantity that is not a whole number of 1 or more", () => {
    const one = (c: object) => readDraftInput({ ...base, stops: [{ customerName: "A", deliveries: [], collections: [c] }] });
    expect(one({ kind: "STUFF", lines: [] }).ok).toBe(false);
    expect(one({ kind: "DOCUMENTS", lines: [{ description: " ", qty: 1 }] }).ok).toBe(false);
    expect(one({ kind: "DOCUMENTS", lines: [{ description: "Box", qty: 0 }] }).ok).toBe(false);
    expect(one({ kind: "DOCUMENTS", lines: [{ description: "Box", qty: 1.5 }] }).ok).toBe(false);
  });

  it("a builder from before collections is told apart from one that sends none", () => {
    const old = readDraftInput({ ...base, stops: [{ customerName: "A", deliveries: [] }] });
    expect(old).toMatchObject({ ok: true, value: { collectionsOmitted: true } });
    const current = readDraftInput({ ...base, stops: [{ customerName: "A", deliveries: [], collections: [] }] });
    expect(current.ok && "collectionsOmitted" in current.value).toBe(false);
  });

  it("one collection per invoice on a trip", () => {
    const r = readDraftInput({
      ...base,
      stops: [
        { customerName: "A", deliveries: [], collections: [againstInvoice] },
        { customerName: "B", deliveries: [], collections: [{ ...againstInvoice, invoiceNo: "iv-646393" }] },
      ],
    });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("already has a collection on this trip") });
  });
});

describe("draftReadiness — collections", () => {
  const collection = (over: object = {}) => ({
    collectionNo: "SX-261201-01-C1",
    invoiceNo: "IV-1",
    kind: "CREDIT_RETURN" as const,
    reason: "Damaged" as const,
    reasonNote: null,
    notes: null,
    nop: 0,
    lines: [{ itemCode: null, shortName: null, description: "Widget", qty: 1, uom: null }],
    ...over,
  });
  const draft = (c: object): DraftInput => ({ ...base, stops: [{ customerName: "Acme", deliveries: [], collections: [collection(c)] }] });

  it("a collection alone is a trip; its stop needs a customer", () => {
    expect(draftReadiness(draft({}))).toEqual([]);
    expect(draftReadiness({ ...draft({}), stops: [{ ...draft({}).stops[0], customerName: "" }] })).toEqual(["Stop 1 needs a customer."]);
  });

  it("lines, a reason against an invoice, a note for Other, notes for a special request", () => {
    expect(draftReadiness(draft({ lines: [] }))).toEqual(["Stop 1: the collection against IV-1 has no lines chosen."]);
    expect(draftReadiness(draft({ reason: null }))).toEqual(["Stop 1: the collection against IV-1 needs a return reason."]);
    expect(draftReadiness(draft({ reason: "Other" }))).toEqual(["Stop 1: the collection against IV-1: say what the other reason is."]);
    expect(draftReadiness(draft({ invoiceNo: null, kind: "SPECIAL_REQUEST", reason: null }))).toEqual([
      "Stop 1, collection 1: a special request needs notes.",
    ]);
    // A custom credit return (no invoice) needs no reason.
    expect(draftReadiness(draft({ invoiceNo: null, reason: null }))).toEqual([]);
  });

  it("each issue names the stop (and collection) it belongs to, with a short badge for the collapsed stop", () => {
    const d: DraftInput = {
      ...base,
      vehicleId: null,
      stops: [
        { customerName: "Acme", deliveries: [{ invoiceNo: "IV-9", pdfFilename: "IV-9.pdf", nop: 1 }], collections: [] },
        { customerName: "", deliveries: [], collections: [collection({ reason: null }), collection({ invoiceNo: null, lines: [] })] },
      ],
    };
    expect(draftIssues(d)).toEqual([
      { text: "Choose the vehicle.", target: "vehicle" },
      { text: "Stop 2 needs a customer.", target: { stop: 1 }, badge: "Needs customer" },
      { text: "Stop 2: the collection against IV-1 needs a return reason.", target: { stop: 1, collection: 0 }, badge: "Needs return reason" },
      { text: "Stop 2, collection 2 has no items.", target: { stop: 1, collection: 1 }, badge: "No items" },
    ]);
    // The readiness list is the same issues, in words.
    expect(draftReadiness(d)).toEqual(draftIssues(d).map((i) => i.text));
  });
});

describe("draftRows — collections", () => {
  it("each collection is the sheet's collection row: no INVOICENO, the invoice as ORIGINALINVOICENO, NOP to collect, lines carried", () => {
    const rows = draftRows(
      {
        tripDate: "2026-12-01",
        stops: [
          {
            customerName: "Acme",
            deliveries: [{ invoiceNo: "IV-1001", pdfFilename: "IV-1001.pdf", nop: 2 }],
            collections: [
              {
                collectionNo: "SX-P5-261201-01-C1",
                invoiceNo: "IV-646393",
                kind: "CREDIT_RETURN",
                reason: "Damaged",
                reasonNote: "box crushed",
                notes: "Back door",
                nop: 3,
                lines: [{ itemCode: "658A 24", shortName: "SINE", description: "Pure sine inverter", qty: 2, uom: "EACH" }],
              },
              {
                collectionNo: "SX-P5-261201-01-C2",
                invoiceNo: null,
                kind: "EQUIPMENT_OR_CRATES",
                reason: null,
                reasonNote: null,
                notes: null,
                nop: 0,
                lines: [{ itemCode: null, shortName: null, description: "Crates", qty: 6, uom: null }],
              },
            ],
          },
        ],
      } as never,
      "SAMANTHA",
      "CA 123-456"
    );
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual({
      date: "01/12/2026",
      driverName: "SAMANTHA",
      regNo: "CA 123-456",
      customerName: "Acme",
      invoiceNumber: "",
      collectionNo: "SX-P5-261201-01-C1",
      collectionType: "Credit Return",
      originalInvoiceNo: "IV-646393",
      collectQty: 3,
      nop: 0,
      manual: {
        source: "DATA",
        notes: "Back door",
        lines: [
          { itemCode: "658A 24", shortName: "SINE", description: "Pure sine inverter", qty: 2, uom: "EACH", reasonCode: "Damaged — box crushed" },
        ],
      },
    });
    expect(rows[2]).toMatchObject({ collectionType: "Crates", originalInvoiceNo: "", collectQty: null, manual: { lines: [{ reasonCode: null }] } });
  });

  it("every kind's sheet text reads back as that kind (the row deploys as a sheet's would)", () => {
    for (const k of COLLECT_KINDS) {
      const t = parseCollectionTyping(k.sheetText);
      expect(k.value === "CREDIT_RETURN" ? t.type : t.upliftSubtype).toBe(k.value);
    }
  });

  it("the return reason as printed", () => {
    expect(returnReasonText("Damaged", " box crushed ")).toBe("Damaged — box crushed");
    expect(returnReasonText("Expired", null)).toBe("Expired");
    expect(returnReasonText(null, "note only")).toBe("note only");
    expect(returnReasonText(null, "  ")).toBeNull();
  });
});

describe("manual collection numbers", () => {
  it("can never be read as an office collection number (letter after the digits)", () => {
    for (const n of ["SX-P5-261201-03-C1", "SX-261201-03-C12"]) {
      expect(collectionMatchKeys(n)[2]).toBeNull(); // never unpadded to a bare number
      for (const office of ["1", "12", "123", "1797", "CRCOL-1797", "261201", "26120103", "2612010312"]) {
        expect(sameCollectionNumber(n, office)).toBe(false);
      }
    }
    expect(sameCollectionNumber("SX-P5-261201-03-C1", "SX-P5-261201-03-C1")).toBe(true);
    expect(sameCollectionNumber("SX-P5-261201-03-C1", "SX-P5-261201-03-C2")).toBe(false);
  });
});

describe("collection booking — the quantity cap", () => {
  const invoice: InvoiceLineQty[] = [
    { lineNo: 1, itemCode: "658A 24", shortName: "SINE", description: "Pure sine inverter 24V", qty: 5, uom: "EACH" },
    { lineNo: 2, itemCode: "BAT-100", shortName: null, description: "Deep cycle battery 100Ah", qty: 2, uom: "EACH" },
  ];

  it("counts what others booked, by product code, then description", () => {
    const booked = bookedPerLine(invoice, [
      { itemCode: "658A24", shortName: null, description: "anything", qty: 2 },
      { itemCode: null, shortName: null, description: "Deep cycle battery 100Ah", qty: 1 },
    ]);
    expect([...booked]).toEqual([
      [1, 2],
      [2, 1],
    ]);
  });

  it("a new booking fits in what is left, and the excess is named", () => {
    const others = [{ itemCode: "658A 24", shortName: null, description: "Pure sine inverter 24V", qty: 4 }];
    expect(overbookings(invoice, others, [{ itemCode: "658A 24", shortName: null, description: "Pure sine inverter 24V", qty: 1 }])).toEqual([]);
    expect(overbookings(invoice, others, [{ itemCode: "658A 24", shortName: null, description: "Pure sine inverter 24V", qty: 3 }])).toEqual([
      { description: "Pure sine inverter 24V", qty: 3, over: 2, reason: "OVER" },
    ]);
  });

  it("a line printed with no code and a short description can be booked, and counts as booked", () => {
    const short: InvoiceLineQty[] = [{ lineNo: 1, itemCode: null, shortName: null, description: "Tape", qty: 5, uom: null }];
    expect(overbookings(short, [], [{ itemCode: null, shortName: null, description: "Tape", qty: 2 }])).toEqual([]);
    expect([...bookedPerLine(short, [{ itemCode: null, shortName: null, description: "tape", qty: 2 }])]).toEqual([[1, 2]]);
    expect(overbookings(short, [{ itemCode: null, shortName: null, description: "Tape", qty: 4 }], [{ itemCode: null, shortName: null, description: "Tape", qty: 2 }])).toEqual([
      { description: "Tape", qty: 2, over: 1, reason: "OVER" },
    ]);
  });

  it("two identical lines: a booking draws first on the line it was booked from", () => {
    const twice: InvoiceLineQty[] = [
      { lineNo: 2, itemCode: "BAT-100", shortName: null, description: "Battery", qty: 4, uom: null },
      { lineNo: 4, itemCode: "BAT-100", shortName: null, description: "Battery", qty: 4, uom: null },
    ];
    expect([...bookedPerLine(twice, [{ lineNo: 4, itemCode: "BAT-100", shortName: null, description: "Battery", qty: 3 }])]).toEqual([
      [2, 0],
      [4, 3],
    ]);
    // Together they still cap at the two lines' total.
    expect(overbookings(twice, [{ itemCode: "BAT-100", shortName: null, description: "Battery", qty: 6 }], [{ lineNo: 2, itemCode: "BAT-100", shortName: null, description: "Battery", qty: 3 }])).toEqual([
      { description: "Battery", qty: 3, over: 1, reason: "OVER" },
    ]);
  });

  it("an item not on the invoice does not fit at all", () => {
    expect(overbookings(invoice, [], [{ itemCode: "ZZZ", shortName: null, description: "Garden hose", qty: 1 }])).toEqual([
      { description: "Garden hose", qty: 1, over: 1, reason: "NOT_ON_INVOICE" },
    ]);
  });

  it("stored lines are read defensively", () => {
    expect(storedDraftLines(null)).toEqual([]);
    expect(storedDraftLines([{ description: "A", qty: 2 }, { description: "", qty: 1 }, { description: "B", qty: 0 }, "junk"])).toEqual([
      { itemCode: null, shortName: null, description: "A", qty: 2, uom: null },
    ]);
  });
});

describe("deployedStops — skipping a delivery", () => {
  const stop = (invoiceNumber: string, collections: unknown[] = []) =>
    ({ id: invoiceNumber, stopNumber: 1, invoiceNumber, customerName: "Acme", address: "", nop: 2, invoiceFile: `${invoiceNumber}.pdf`, status: "PENDING", collections }) as never;
  const skip = new Set(["IV-1"]);

  it("a sheet drops the skipped stop, collections and all (today's rule)", () => {
    expect(deployedStops([stop("IV-1", [{ collectionNo: "C1" }]), stop("IV-2")], skip)).toHaveLength(1);
  });

  it("a manual trip keeps a skipped stop's collections as a collection-only stop", () => {
    const kept = deployedStops([stop("IV-1", [{ collectionNo: "C1" }]), stop("IV-2")], skip, { keepCollectionsOfSkipped: true });
    expect(kept.map((s) => [s.invoiceNumber, s.invoiceFile, s.nop, s.collections?.length])).toEqual([
      ["", null, 0, 1],
      ["IV-2", "IV-2.pdf", 2, 0],
    ]);
    // A skipped stop with nothing to collect still goes.
    expect(deployedStops([stop("IV-1")], skip, { keepCollectionsOfSkipped: true })).toEqual([]);
  });
});
