import { describe, it, expect } from "vitest";
import {
  OFFICE_EDITS_KEPT,
  appendOfficeEdit,
  collectionNumberBase,
  isStopLocked,
  nextCollectionNumber,
  placeNewStops,
  planStopNumbers,
  readAddDeliveries,
  readOfficeEdits,
  stopForCollection,
  unseenOfficeEdits,
  type EditStop,
} from "@/lib/trip-edit-rules";
import { companyKey } from "@/lib/courier-sheet";

const stop = (id: string, stopNumber: number, over: Partial<EditStop> = {}): EditStop => ({
  id,
  stopNumber,
  invoiceNumber: `IV-${id}`,
  status: "PENDING",
  ...over,
});

describe("isStopLocked", () => {
  it("locks a signed delivery and a collection-only stop with every outcome in", () => {
    expect(isStopLocked(stop("a", 1, { status: "SIGNED" }))).toBe(true);
    expect(isStopLocked(stop("a", 1, { status: "IN_PROGRESS" }))).toBe(false);
    expect(isStopLocked(stop("c", 1, { invoiceNumber: "", collections: [{ status: "COLLECTED" }, { status: "REFUSED" }] }))).toBe(true);
    expect(isStopLocked(stop("c", 1, { invoiceNumber: "", collections: [{ status: "COLLECTED" }, { status: "PENDING" }] }))).toBe(false);
    // A delivery still to sign is open whatever its collections say.
    expect(isStopLocked(stop("d", 1, { collections: [{ status: "COLLECTED" }] }))).toBe(false);
  });
});

describe("planStopNumbers", () => {
  it("keeps done stops' numbers and fills the rest in the new order", () => {
    const stops = [stop("a", 1), stop("b", 2, { status: "SIGNED" }), stop("c", 3), stop("d", 4)];
    const n = planStopNumbers(stops, ["d", "a", "c"])!;
    expect(Object.fromEntries(n)).toEqual({ b: 2, d: 1, a: 3, c: 4 });
  });

  it("closes the gaps left by stops taken off", () => {
    const stops = [stop("a", 2), stop("b", 5), stop("c", 7, { status: "SIGNED" })];
    expect(Object.fromEntries(planStopNumbers(stops, ["b", "a"])!)).toEqual({ b: 1, a: 2, c: 7 });
  });

  it("refuses an order that misses, repeats or names a done stop", () => {
    const stops = [stop("a", 1), stop("b", 2, { status: "SIGNED" }), stop("c", 3)];
    expect(planStopNumbers(stops, ["a"])).toBeNull();
    expect(planStopNumbers(stops, ["a", "a"])).toBeNull();
    expect(planStopNumbers(stops, ["a", "b", "c"])).toBeNull();
    expect(planStopNumbers(stops, ["a", "x"])).toBeNull();
  });
});

describe("placeNewStops", () => {
  const unlocked = [
    { id: "s1", customerName: "Acme Trading" },
    { id: "s2", customerName: "Beta Stores" },
    { id: "s3", customerName: "ACME trading (Pty)" },
  ];

  it("puts an invoice after its customer's last stop, else at the end", () => {
    const order = placeNewStops(
      unlocked,
      [
        { ref: "n1", customerName: "Beta Stores" },
        { ref: "n2", customerName: "Gamma" },
        { ref: "n3", customerName: "Beta stores" },
      ],
      companyKey
    );
    expect(order).toEqual(["s1", "s2", "n1", "n3", "s3", "n2"]);
  });

  it("never groups a blank customer", () => {
    expect(placeNewStops([{ id: "s1", customerName: "" }], [{ ref: "n1", customerName: "" }], companyKey)).toEqual(["s1", "n1"]);
  });
});

describe("office edits", () => {
  it("reads only well-formed notes, keeps the last 20, and shows the unseen ones", () => {
    expect(readOfficeEdits(null)).toEqual([]);
    expect(readOfficeEdits([{ at: "x", text: "bad date" }, { at: "2026-12-03T08:00:00Z", text: "ok" }, 5])).toEqual([
      { at: "2026-12-03T08:00:00Z", text: "ok" },
    ]);

    let list = readOfficeEdits([]);
    for (let i = 0; i < OFFICE_EDITS_KEPT + 3; i++) {
      list = appendOfficeEdit(list, { at: new Date(Date.UTC(2026, 11, 3, 8, i)).toISOString(), text: `edit ${i}` });
    }
    expect(list).toHaveLength(OFFICE_EDITS_KEPT);
    expect(list[0].text).toBe("edit 3");

    const seen = list[list.length - 3].at;
    expect(unseenOfficeEdits(list, seen).map((e) => e.text)).toEqual(["edit 21", "edit 22"]);
    expect(unseenOfficeEdits(list, null)).toHaveLength(OFFICE_EDITS_KEPT);
  });
});

describe("readAddDeliveries", () => {
  it("needs a number and a customer per invoice; NOP as the sheet reads it", () => {
    expect(readAddDeliveries({ invoices: [] }).ok).toBe(false);
    expect(readAddDeliveries({ invoices: [{ invoiceNo: "IV-1", customerName: "  " }] })).toEqual({
      ok: false,
      error: "Give IV-1 a customer.",
    });
    expect(readAddDeliveries({ invoices: [{ invoiceNo: " IV-1 ", customerName: " Acme  Trading ", nop: "abc" }, { invoiceNo: "IV-2", customerName: "B", nop: "3" }] })).toEqual({
      ok: true,
      items: [
        { invoiceNo: "IV-1", customerName: "Acme Trading", nop: 0 },
        { invoiceNo: "IV-2", customerName: "B", nop: 3 },
      ],
    });
  });
});

describe("collections added to a live run", () => {
  it("number from the sheet: a manual trip's SX number, a sheet's file name without its extension", () => {
    expect(collectionNumberBase("SX-P5-261204-01")).toBe("SX-P5-261204-01");
    expect(collectionNumberBase("ts-102371-p5.xlsx")).toBe("ts-102371-p5");
    expect(collectionNumberBase("Trip 12.XLS")).toBe("Trip 12");
    expect(collectionNumberBase("export.csv")).toBe("export");
    expect(collectionNumberBase("  ")).toBe("TRIP");
  });

  it("issue one past the highest number in the series, whatever else is listed", () => {
    expect(nextCollectionNumber("ts-1-p5", [])).toBe("ts-1-p5-C1");
    expect(nextCollectionNumber("ts-1-p5", ["ts-1-p5-C1", "TS-1-P5-c4", "ts-1-p5-C2"])).toBe("ts-1-p5-C5");
    // Not this series: another sheet, a suffix that is not a bare number, an office number.
    expect(nextCollectionNumber("ts-1-p5", ["ts-1-p5-C9x", "ts-1-p55-C7", "ts-1-p5-C", "1797", "ts-1-p5-C3-2"])).toBe("ts-1-p5-C1");
  });

  it("joins the customer's last stop still to do, never a done one", () => {
    const stops = [
      { ...stop("a", 1), customerName: "Acme Trading" },
      { ...stop("b", 2), customerName: "Beta" },
      { ...stop("c", 3), customerName: "ACME trading" },
      { ...stop("d", 4, { status: "SIGNED" }), customerName: "Acme Trading" },
    ];
    expect(stopForCollection(stops, "acme  trading", companyKey)?.id).toBe("c");
    expect(stopForCollection(stops, "Gamma", companyKey)).toBeNull();
    expect(stopForCollection(stops, "", companyKey)).toBeNull();
    // A collection-only stop whose collections all have an outcome is done.
    const done = [{ ...stop("e", 1, { invoiceNumber: "", collections: [{ status: "COLLECTED" }] }), customerName: "Beta" }];
    expect(stopForCollection(done, "Beta", companyKey)).toBeNull();
    const pending = [{ ...stop("f", 1, { invoiceNumber: "", collections: [{ status: "PENDING" }] }), customerName: "Beta" }];
    expect(stopForCollection(pending, "Beta", companyKey)?.id).toBe("f");
  });
});
