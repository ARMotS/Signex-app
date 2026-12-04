import { describe, it, expect } from "vitest";
import {
  OFFICE_EDITS_KEPT,
  appendOfficeEdit,
  isStopLocked,
  placeNewStops,
  planStopNumbers,
  readAddDeliveries,
  readOfficeEdits,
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
