import { describe, expect, it } from "vitest";
import { MAX_BULK_ROWS, changedKeys, changesOf, readBulkIds, summarizeBulkResults } from "@/lib/bulk-edit";

const keys = ["invoiceDate", "customerName", "billToName"];

describe("a bulk edit sends only what changed", () => {
  it("ignores surrounding spaces and untouched cells", () => {
    const original = { invoiceDate: "", customerName: "ACME", billToName: "CASH" };
    const current = { invoiceDate: "2026-12-01", customerName: " ACME ", billToName: "" };
    expect(changedKeys(original, current, keys)).toEqual(["invoiceDate", "billToName"]);
    expect(changesOf(original, current, keys)).toEqual({ invoiceDate: "2026-12-01", billToName: "" });
  });
  it("reads a key missing on either side as blank", () => {
    expect(changedKeys({}, { customerName: "" }, keys)).toEqual([]);
    expect(changesOf({}, { customerName: "X" }, keys)).toEqual({ customerName: "X" });
  });
});

describe("readBulkIds", () => {
  it("splits, trims, drops blanks and repeats, and caps", () => {
    expect(readBulkIds(" a, b,,a ,c")).toEqual(["a", "b", "c"]);
    expect(readBulkIds(null)).toEqual([]);
    expect(readBulkIds(Array.from({ length: 150 }, (_, i) => `id${i}`).join(","))).toHaveLength(MAX_BULK_ROWS);
    expect(readBulkIds("x".repeat(65))).toEqual([]);
  });
});

describe("summarizeBulkResults", () => {
  it("counts each outcome once, in words", () => {
    expect(
      summarizeBulkResults([
        { id: "1", outcome: "saved" },
        { id: "2", outcome: "saved" },
        { id: "3", outcome: "changed" },
        { id: "4", outcome: "invalid" },
        { id: "5", outcome: "duplicate" },
        { id: "6", outcome: "closed" },
        { id: "7", outcome: "unchanged" },
      ])
    ).toBe("2 saved · 1 changed by someone else meanwhile · 2 not saved · 1 no longer editable");
    expect(summarizeBulkResults([])).toBe("Nothing to save");
  });
});
