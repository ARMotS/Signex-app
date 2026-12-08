import { describe, it, expect } from "vitest";
import { groupMissingInvoices, type MissingInvoiceNote } from "@/lib/missing-invoices";

const note = (over: Partial<MissingInvoiceNote>): MissingInvoiceNote => ({
  id: over.creditNo ?? "id",
  creditNo: null,
  invoiceNo: "IV-1",
  invoiceNoNormalized: "1",
  creditDate: null,
  customerName: null,
  receivedAt: "2024-06-01T08:00:00.000Z",
  ...over,
});

describe("groupMissingInvoices", () => {
  it("lists each invoice once, with every note crediting it, oldest first", () => {
    const list = groupMissingInvoices([
      note({ id: "b", creditNo: "200", invoiceNo: "365", invoiceNoNormalized: "365", creditDate: "2024-06-05" }),
      note({ id: "a", creditNo: "100", invoiceNo: "IV-365", invoiceNoNormalized: "365", creditDate: "2024-06-02", customerName: "Acme" }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      invoiceNo: "IV-365",
      customerName: "Acme",
      firstCredited: "2024-06-02",
      lastCredited: "2024-06-05",
    });
    expect(list[0].notes).toEqual([
      { id: "a", creditNo: "100" },
      { id: "b", creditNo: "200" },
    ]);
  });

  it("keeps a note with no credit number read, beside its own id", () => {
    const list = groupMissingInvoices([
      note({ id: "x", creditNo: null, creditDate: "2024-06-01" }),
      note({ id: "y", creditNo: "9", creditDate: "2024-06-03" }),
    ]);
    expect(list[0].notes).toEqual([
      { id: "x", creditNo: null },
      { id: "y", creditNo: "9" },
    ]);
  });

  it("dates an undated note by when it arrived", () => {
    const [m] = groupMissingInvoices([note({ receivedAt: "2024-07-09T23:00:00.000Z" })]);
    expect(m.firstCredited).toBe("2024-07-09");
  });

  it("puts the most recently credited first, ties by number", () => {
    const list = groupMissingInvoices([
      note({ id: "1", invoiceNo: "10", invoiceNoNormalized: "10", creditDate: "2024-06-01" }),
      note({ id: "2", invoiceNo: "9", invoiceNoNormalized: "9", creditDate: "2024-06-08" }),
      note({ id: "3", invoiceNo: "100", invoiceNoNormalized: "100", creditDate: "2024-06-08" }),
    ]);
    expect(list.map((m) => m.invoiceNoNormalized)).toEqual(["9", "100", "10"]);
  });

  it("skips a note with no invoice number read: there is nothing to bring in", () => {
    expect(groupMissingInvoices([note({ invoiceNo: null, invoiceNoNormalized: null })])).toEqual([]);
  });
});
