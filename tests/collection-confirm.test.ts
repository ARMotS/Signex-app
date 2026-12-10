/**
 * Confirm-by-exception: the driver confirms the office's sheet in one tap,
 * records only what differs, or says why it failed. The same rules run on the
 * phone (to enable Confirm) and on the server (to record it).
 */

import { describe, it, expect } from "vitest";
import {
  collectionDeclaration,
  DEFAULT_COLLECTION_DECLARATION,
  resolveConfirmation,
  type ListedLine,
} from "@/lib/collection-confirm";
import { collectionLifecycle, collectionReasonLines, collectionReasonText, misreadSheetLine, type ReasonLineInput } from "@/lib/collection-confirm";

const SHEET: ListedLine[] = [
  { lineNo: 1, description: "0.75MM 7COR CABLE P/30MR", qtyListed: 1 },
  { lineNo: 2, description: "12V HYBRID REG (MONARK)", qtyListed: 1 },
  { lineNo: 3, description: "12V 5PIN 30A BOSCH RELAY", qtyListed: 2 },
];

describe("Collected as listed", () => {
  it("collects every line at its listed count and needs a signature", () => {
    const r = resolveConfirmation(SHEET, { mode: "AS_LISTED" });
    expect(r).toMatchObject({
      ok: true,
      status: "COLLECTED",
      hasVariance: false,
      needsSignature: true,
      collectedItems: 4,
      listedItems: 4,
      exceptionReason: null,
    });
    if (r.ok) expect(r.lineUpdates.map((u) => u.qtyCollected)).toEqual([1, 1, 2]);
  });
});

describe("Not as listed", () => {
  it("is PARTIAL when fewer came back, with the difference spelled out", () => {
    const r = resolveConfirmation(SHEET, {
      mode: "NOT_AS_LISTED",
      lines: [{ lineNo: 3, qtyCollected: 1, diffReason: "DAMAGED", diffNote: "one cracked" }],
    });
    expect(r).toMatchObject({ ok: true, status: "PARTIAL", hasVariance: true, collectedItems: 3 });
    if (r.ok) {
      // Lines left out came back as listed.
      expect(r.lineUpdates.map((u) => u.qtyCollected)).toEqual([1, 1, 1]);
      expect(r.exceptionReason).toBe("12V 5PIN 30A BOSCH RELAY: 1 of 2 (Damaged — one cracked)");
    }
  });

  it("is COLLECTED, still flagged, when everything came back but something was wrong", () => {
    const r = resolveConfirmation(SHEET, {
      mode: "NOT_AS_LISTED",
      lines: [{ lineNo: 2, qtyCollected: 1, diffReason: "DAMAGED" }],
    });
    expect(r).toMatchObject({ ok: true, status: "COLLECTED", hasVariance: true });
  });

  it("records extras without letting them cover a short line", () => {
    const r = resolveConfirmation(SHEET, {
      mode: "NOT_AS_LISTED",
      lines: [{ lineNo: 1, qtyCollected: 0, diffReason: "CUSTOMER_KEPT" }],
      extras: [{ description: "  Plastic crate ", qty: 2 }],
    });
    expect(r).toMatchObject({ ok: true, status: "PARTIAL", collectedItems: 5 });
    if (r.ok) expect(r.extras).toEqual([{ description: "Plastic crate", qty: 2 }]);
  });

  it.each([
    [{ lines: [{ lineNo: 3, qtyCollected: 1 }] }, "say why fewer came back"],
    [{ lines: [{ lineNo: 3, qtyCollected: 3 }] }, "from 0 to 2"],
    [{ lines: [{ lineNo: 3, qtyCollected: -1, diffReason: "SHORT" }] }, "from 0 to 2"],
    [{ lines: [{ lineNo: 9, qtyCollected: 0, diffReason: "SHORT" }] }, "not on this collection's sheet"],
    [{ lines: [{ lineNo: 1, qtyCollected: 0, diffReason: "OTHER" }] }, "describe what happened"],
    [{ lines: [{ lineNo: 1, qtyCollected: 0, diffReason: "LOST" }] }, "not recognised"],
    [{}, "use Collected as listed"],
    [{ extras: [{ description: "", qty: 1 }] }, "Describe each extra item"],
    [{ extras: [{ description: "Crate", qty: 0 }] }, "1 or more"],
  ])("refuses %j", (input, error) => {
    const r = resolveConfirmation(SHEET, { mode: "NOT_AS_LISTED", ...input });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.toLowerCase()).toContain(error.toLowerCase());
  });

  it("sends a nothing-came-back confirmation to Collection failed", () => {
    const r = resolveConfirmation(SHEET, {
      mode: "NOT_AS_LISTED",
      lines: SHEET.map((l) => ({ lineNo: l.lineNo, qtyCollected: 0, diffReason: "NOT_AVAILABLE" })),
    });
    expect(r).toEqual({ ok: false, error: "Nothing came back — use Collection failed" });
  });
});

describe("Collection failed", () => {
  it("a refusal is REFUSED; anything else is NOT_AVAILABLE; neither is signed", () => {
    const refused = resolveConfirmation(SHEET, { mode: "FAILED", failReason: "CUSTOMER_REFUSED" });
    expect(refused).toMatchObject({ ok: true, status: "REFUSED", needsSignature: false, exceptionReason: "Customer refused" });

    const notReady = resolveConfirmation(SHEET, { mode: "FAILED", failReason: "CUSTOMER_NOT_READY", failNote: "come back Friday" });
    expect(notReady).toMatchObject({
      ok: true,
      status: "NOT_AVAILABLE",
      exceptionReason: "Customer not ready: come back Friday",
      collectedItems: 0,
    });
  });

  it("needs a reason, and a description for Other", () => {
    expect(resolveConfirmation(SHEET, { mode: "FAILED" }).ok).toBe(false);
    expect(resolveConfirmation(SHEET, { mode: "FAILED", failReason: "OTHER" }).ok).toBe(false);
    expect(resolveConfirmation(SHEET, { mode: "FAILED", failReason: "OTHER", failNote: "gate locked" }).ok).toBe(true);
  });
});

describe("the declaration", () => {
  it("fills in the company, falling back to the standard wording", () => {
    expect(collectionDeclaration("", "Electro City")).toBe(
      DEFAULT_COLLECTION_DECLARATION.replace("{companyName}", "Electro City")
    );
    expect(collectionDeclaration("Received by {companyName}.", "Electro City")).toBe("Received by Electro City.");
  });
});

describe("the office's sheet once it has come back", () => {
  it("is gone once collected in full with its pages in the signed receipt", async () => {
    const { officeSheetDiscarded } = await import("@/lib/collection-confirm");
    expect(officeSheetDiscarded({ status: "COLLECTED", signedIncludesSource: true })).toBe(true);
  });

  it("stays while it is still needed or may still exist", async () => {
    const { officeSheetDiscarded } = await import("@/lib/collection-confirm");
    // Not signed yet, or may be rebooked against the same sheet.
    for (const status of ["PENDING", "PARTIAL", "NOT_AVAILABLE", "REFUSED"]) {
      expect(officeSheetDiscarded({ status, signedIncludesSource: true })).toBe(false);
    }
    // The receipt could not embed it: the original is the only copy.
    expect(officeSheetDiscarded({ status: "COLLECTED", signedIncludesSource: false })).toBe(false);
    // An archive entry with no row left to say.
    expect(officeSheetDiscarded({ status: "COLLECTED" })).toBe(false);
  });
});

describe("the Reason, readable without the signed receipt", () => {
  const line = (over: Partial<ReasonLineInput> = {}): ReasonLineInput => ({
    lineNo: 1,
    itemCode: "REG",
    description: "12V HYBRID REG",
    qtyListed: 2,
    qtyCollected: 2,
    isExtra: false,
    diffReason: null,
    diffNote: null,
    reasonCode: null,
    ...over,
  });

  it("leaves out a line with nothing to explain", () => {
    expect(collectionReasonLines([line()])).toEqual([]);
  });

  it("keeps the office's typed reason as printed", () => {
    expect(collectionReasonLines([line({ reasonCode: " FAULTY UNIT " })])[0]).toMatchObject({
      item: "REG",
      sheetReason: "FAULTY UNIT",
      difference: null,
    });
  });

  it("words what differed as the receipt does, with the reason's label and the note", () => {
    const [l] = collectionReasonLines([line({ qtyCollected: 1, diffReason: "DAMAGED", diffNote: "Box crushed" })]);
    expect(l.difference).toBe("Listed 2 · Collected 1 · Damaged — Box crushed");
  });

  it("explains goods back in full but damaged, and an extra", () => {
    expect(collectionReasonLines([line({ diffReason: "DAMAGED" })])[0].difference).toBe("Listed 2 · Collected 2 · Damaged");
    expect(collectionReasonLines([line({ isExtra: true, qtyListed: 0, qtyCollected: 3 })])[0].difference).toBe(
      "Extra, not on the sheet · Collected 3"
    );
  });

  it("says nothing differed before the driver has counted", () => {
    expect(collectionReasonLines([line({ qtyCollected: null })])).toEqual([]);
  });

  it("follows the sheet's order, and falls back to the description when no product no", () => {
    const out = collectionReasonLines([
      line({ lineNo: 2, itemCode: "B", reasonCode: "SECOND" }),
      line({ lineNo: 1, itemCode: null, description: "CRATE", reasonCode: "FIRST" }),
    ]);
    expect(out.map((l) => l.item)).toEqual(["CRATE", "B"]);
  });

  it("reads as one line for the CSV and the search", () => {
    expect(
      collectionReasonText({
        exceptionReason: "Customer kept one",
        reasonLines: collectionReasonLines([line({ reasonCode: "FAULTY", qtyCollected: 1, diffReason: "SHORT" })]),
      })
    ).toBe("Customer kept one; REG: FAULTY — Listed 2 · Collected 1 · Short");
    expect(collectionReasonText({})).toBe("");
  });
});

describe("lines the old reader misfiled", () => {
  it("puts the product back and the typed reason in its own field", () => {
    expect(
      misreadSheetLine({ description: "ORDERED ON THE WRONG ACCOUNT", shortName: "12V HYBRID REG", reasonCode: null })
    ).toEqual({ description: "12V HYBRID REG", shortName: null, reasonCode: "ORDERED ON THE WRONG ACCOUNT" });
  });

  it("also repairs a line whose code is a number taken from inside the reason", () => {
    expect(
      misreadSheetLine({ description: "CANCELLED 15 TOOK 60 ONLY", shortName: "12V HYBRID REG", reasonCode: "15" })
    ).toEqual({ description: "12V HYBRID REG", shortName: null, reasonCode: "CANCELLED 15 TOOK 60 ONLY" });
  });

  it("leaves a bare number alone when it is not in the description: a real cell on the sample sheet", () => {
    expect(misreadSheetLine({ description: "12V HYBRID REG (MONARK)", shortName: "REG", reasonCode: "2" })).toBeNull();
    expect(misreadSheetLine({ description: "0.75MM 7COR CABLE P/30MR", shortName: "CABLE 7COR", reasonCode: "1" })).toBeNull();
    // A product whose own description holds that number, and is the whole of it, is no reason.
    expect(misreadSheetLine({ description: "20", shortName: "20", reasonCode: "20" })).toBeNull();
  });

  it("leaves a line alone once it has a reason, so a second run does nothing", () => {
    expect(misreadSheetLine({ description: "12V REG", shortName: "REG", reasonCode: "1" })).toBeNull();
    const fixed = misreadSheetLine({ description: "WRONG ACCOUNT", shortName: "12V REG", reasonCode: null })!;
    expect(misreadSheetLine(fixed)).toBeNull();
  });

  it("leaves a line with no reason alone: the reader copies the product into both fields", () => {
    expect(misreadSheetLine({ description: "12V REG", shortName: "12V REG", reasonCode: null })).toBeNull();
    expect(misreadSheetLine({ description: "12V REG", shortName: null, reasonCode: null })).toBeNull();
  });
});

describe("which tab a collection belongs on", () => {
  it("is Active only while the driver still has to collect it — no office decision follows", () => {
    expect(collectionLifecycle({ status: "PENDING" })).toBe("active");
    for (const status of ["COLLECTED", "PARTIAL", "NOT_AVAILABLE", "REFUSED"]) {
      expect(collectionLifecycle({ status })).toBe("completed");
    }
  });
});
