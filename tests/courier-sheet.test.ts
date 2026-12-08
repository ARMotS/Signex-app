/**
 * Courier trip sheet rules (lib/courier-sheet.ts): reading a sheet out of the
 * client's export, the name its original is kept under, and what blocks the
 * courier signing for it. Storage and scoping are in isolation.test.ts.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { BUILT_IN_COURIER_TRIP_SHEET, parseWithTemplate, readGrid, type Grid } from "@/lib/sheet-mapping";
import {
  assessCourierSheet,
  blocksHandover,
  companyKey,
  customersLabel,
  customerSlug,
  originalFileName,
  originalFolder,
  readCourierSheet,
  rollUpEmailStatus,
  todayInJohannesburg,
  type LineFacts,
} from "@/lib/courier-sheet";
import { courierTabOf } from "@/lib/courier-sheet";
import { readSheetFilename } from "@/lib/sheet-filename";

const TODAY = "2026-10-22";
const read = (grid: Grid, filename = "cts-200189-p5.xlsx", prompts: Record<string, string> = {}) =>
  readCourierSheet(parseWithTemplate(grid, BUILT_IN_COURIER_TRIP_SHEET, { filename, prompts }), {
    pattern: null,
    today: TODAY,
    typedSheetNo: prompts.courierSheetNo,
  });

const HEAD = ["Waybillno", "Customer", "INVOICENO", "Date", "NOP"];

describe("the client's export", () => {
  it("reads the anonymised sample end to end, sheet number from its name", () => {
    const file = path.join(__dirname, "fixtures", "sheets", "cts-200189-p5.xlsx");
    const grid = readGrid(fs.readFileSync(file), "cts-200189-p5.xlsx");
    if (!grid.ok) throw new Error(grid.error);
    // The layout from before the Courier column: it still reads, and names no
    // courier — the company is typed when the courier driver signs.
    const result = read(grid.grid, "cts-200189-p5.xlsx");
    expect(result).toMatchObject({
      ok: true,
      sheet: {
        courierSheetNo: "200189",
        sheetDate: TODAY,
        courierCompany: null,
        customerName: "Sample customer",
        waybills: ["700209"],
        parcels: 1,
        warnings: [],
      },
    });
    expect(result.ok && result.sheet.lines.map((l) => [l.invoiceNo, l.invoiceNoNormalized, l.invoiceDate, l.parcels])).toEqual([
      ["898714", "898714", "2026-10-14", 1],
      ["898715", "898715", "2026-10-14", null],
      ["898716", "898716", "2026-10-17", null],
    ]);
  });
});

describe("readCourierSheet", () => {
  it("asks for the sheet number when the file name has none, and takes a typed one", () => {
    const grid = [HEAD, ["700209", "Kilo", "1001", "", "1"]];
    expect(read(grid, "sample courier trip sheet.xlsx")).toMatchObject({ ok: false, code: "NEEDS_SHEET_NUMBER" });
    expect(read(grid, "sample courier trip sheet.xlsx", { courierSheetNo: "300001" })).toMatchObject({
      ok: true,
      sheet: { courierSheetNo: "300001" },
    });
  });

  it("takes several customers and several waybills, each row keeping its own", () => {
    const result = read([
      HEAD,
      ["W1", "Kilo Kitchens", "1001", "", "1"],
      ["", "", "1002", "", ""],
      ["W2", "Lima Logistics", "1003", "", "2"],
      ["W3", "kilo kitchens.", "1004", "", "1"],
      ["W3", "Mike Motors", "1005", "", ""],
    ]);
    expect(result).toMatchObject({
      ok: true,
      sheet: {
        customerName: "Kilo Kitchens + 2 more",
        customers: [
          { key: "kilo kitchens", name: "Kilo Kitchens" },
          { key: "lima logistics", name: "Lima Logistics" },
          { key: "mike motors", name: "Mike Motors" },
        ],
        waybills: ["W1", "W2", "W3"],
        parcels: 4,
      },
    });
    expect(result.ok && result.sheet.lines.map((l) => [l.invoiceNo, l.customerKey, l.waybillNo])).toEqual([
      ["1001", "kilo kitchens", "W1"],
      ["1002", "kilo kitchens", "W1"],
      ["1003", "lima logistics", "W2"],
      ["1004", "kilo kitchens", "W3"],
      ["1005", "mike motors", "W3"],
    ]);
  });

  it("gives rows above the first customer named to that customer", () => {
    const result = read([HEAD, ["W1", "", "1001", "", "1"], ["W1", "Kilo", "1002", "", ""], ["W2", "Lima", "1003", "", ""]]);
    expect(result.ok && result.sheet.lines.map((l) => l.customerKey)).toEqual(["kilo", "kilo", "lima"]);
  });

  it("reads a placeholder in the customer cell as blank: the row stays with the customer above", () => {
    const result = read([
      HEAD,
      ["W1", "Kilo", "1001", "", "1"],
      ["W2", "Lima", "1002", "", ""],
      ["W2", "-", "1003", "", ""],
      ["W2", "…", "1004", "", ""],
      ["W2", "N/A", "1005", "", ""],
      ["W2", "0", "1006", "", ""],
      ["W2", "nil", "1007", "", ""],
    ]);
    expect(result.ok && result.sheet.lines.map((l) => l.customerKey)).toEqual(["kilo", "lima", "lima", "lima", "lima", "lima", "lima"]);
    expect(result.ok && result.sheet.customers.map((c) => c.name)).toEqual(["Kilo", "Lima"]);
  });

  it("refuses a sheet whose only customer cells are placeholders", () => {
    expect(read([HEAD, ["W1", "-", "1001", "", "1"]])).toMatchObject({ ok: false, code: "NO_CUSTOMER" });
    expect(read([HEAD, ["W1", "N/A", "1001", "", "1"]])).toMatchObject({ ok: false, code: "NO_CUSTOMER" });
  });

  it("refuses a sheet that names no customer", () => {
    expect(read([HEAD, ["W1", "", "1001", "", "1"]])).toMatchObject({ ok: false, code: "NO_CUSTOMER" });
  });

  it("treats spelling variants of one customer as one", () => {
    const result = read([HEAD, ["W1", "Kilo Hardware & Wholesaler", "1001", "", "1"], ["W1", "kilo hardware and wholesaler.", "1002", "", ""]]);
    expect(result).toMatchObject({
      ok: true,
      sheet: { customerName: "Kilo Hardware & Wholesaler", customers: [{ name: "Kilo Hardware & Wholesaler" }] },
    });
  });

  it("carries a merged waybill and customer down, and passes over the footer", () => {
    const result = read([
      HEAD,
      ["700209", "Kilo", "1001", "", "1"],
      ["", "", "1002", "", ""],
      ["700210", "", "1003", "", "2"],
      ["Received in good order and checked", "", "", "", ""],
    ]);
    expect(result.ok && result.sheet.lines.map((l) => [l.invoiceNo, l.waybillNo])).toEqual([
      ["1001", "700209"],
      ["1002", "700209"],
      ["1003", "700210"],
    ]);
  });

  it("adds up every row's parcels — several waybills are allowed", () => {
    const result = read([
      HEAD,
      ["W1", "Kilo", "1001", "", "1"],
      ["W1", "Kilo", "1002", "", ""],
      ["W2", "Kilo", "1003", "", "3"],
    ]);
    expect(result).toMatchObject({ ok: true, sheet: { waybills: ["W1", "W2"], parcels: 4, warnings: [] } });
  });

  it("reads NOP right down one waybill, one count per invoice", () => {
    const result = read([
      HEAD,
      ["613212", "Modest spares", "634727", "23/10/2026", "2"],
      ["613212", "Modest spares", "634728", "23/10/2027", "3"],
      ["613212", "Modest spares", "634729", "22/10/2026", "4"],
    ]);
    expect(result).toMatchObject({ ok: true, sheet: { waybills: ["613212"], parcels: 9, warnings: [] } });
    expect(result.ok && result.sheet.lines.map((l) => l.parcels)).toEqual([2, 3, 4]);
  });

  it("counts a small consignment written on one row once", () => {
    const result = read([
      HEAD,
      ["613212", "Modest spares", "634727", "", "2"],
      ["613212", "Modest spares", "634728", "", ""],
      ["613212", "Modest spares", "634729", "", ""],
    ]);
    expect(result).toMatchObject({ ok: true, sheet: { parcels: 2, warnings: [] } });
  });

  it("has no parcel count when no row gives one", () => {
    const result = read([HEAD, ["W1", "Kilo", "1001", "", ""], ["W1", "Kilo", "1002", "", ""]]);
    expect(result.ok && result.sheet.parcels).toBeNull();
  });

  it("lists an invoice once, however often the sheet repeats it", () => {
    const result = read([HEAD, ["W1", "Kilo", "IV-1001", "", "1"], ["W1", "Kilo", "1001", "", ""]]);
    expect(result.ok && result.sheet.lines.map((l) => l.invoiceNo)).toEqual(["IV-1001"]);
    expect(result.ok && result.sheet.warnings[0]).toMatchObject({ code: "DUPLICATE_INVOICE", level: "warning", invoiceNo: "1001" });
  });

  it("needs a template when the columns are not there", () => {
    expect(read([["Docket", "Account"], ["D1", "Kilo"]])).toMatchObject({ ok: false, code: "NEEDS_TEMPLATE" });
  });

  it("refuses a sheet with no invoices", () => {
    expect(read([HEAD, ["W1", "Kilo", "", "", ""]])).toMatchObject({ ok: false, code: "NO_INVOICES" });
  });
});

describe("the Courier column", () => {
  // The client's current export: a Courier column between Waybillno and
  // Customer, the same courier on every row.
  const WITH_COURIER = ["Waybillno", "Courier", "Customer", "INVOICENO", "Date", "NOP"];

  it("takes the courier company from the sheet, with nothing asked at import", () => {
    const result = read(
      [
        WITH_COURIER,
        ["700301", "Swift Couriers", "Lima Logistics", "2001", "23/10/2026", "2"],
        ["700301", "Swift Couriers", "Lima Logistics", "2002", "23/10/2026", ""],
      ],
      "CTS1001_LIMA-LOGISTICS.xlsx"
    );
    expect(result).toMatchObject({
      ok: true,
      sheet: { courierSheetNo: "1001", courierCompany: "Swift Couriers", customerName: "Lima Logistics", warnings: [] },
    });
    expect(Object.values(BUILT_IN_COURIER_TRIP_SHEET.mappings).some((m) => m.source === "promptAtImport")).toBe(false);
  });

  it("reads a header spelled Courier Company or Courier Name too", () => {
    for (const header of ["Courier Company", "courier name"]) {
      const head = ["Waybillno", header, "Customer", "INVOICENO", "Date", "NOP"];
      expect(read([head, ["W1", "Swift Couriers", "Kilo", "1001", "", "1"]])).toMatchObject({
        ok: true,
        sheet: { courierCompany: "Swift Couriers" },
      });
    }
  });

  it("does not mistake spelling variants of one courier for two", () => {
    const result = read([
      WITH_COURIER,
      ["W1", "Swift Couriers", "Kilo", "1001", "", "1"],
      ["W1", "swift couriers.", "Kilo", "1002", "", ""],
      ["W1", "", "Kilo", "1003", "", ""],
    ]);
    expect(result).toMatchObject({ ok: true, sheet: { courierCompany: "Swift Couriers", warnings: [] } });
  });

  it("warns when rows name different couriers, and uses the first", () => {
    const result = read([
      WITH_COURIER,
      ["W1", "Swift Couriers", "Kilo", "1001", "", "1"],
      ["W1", "Dawn Express", "Kilo", "1002", "", ""],
    ]);
    expect(result.ok && result.sheet.courierCompany).toBe("Swift Couriers");
    expect(result.ok && result.sheet.warnings.map((w) => [w.code, w.level])).toEqual([["COURIER_CONFLICT", "warning"]]);
  });
});

describe("the kept original", () => {
  it("is named for its sheet and customer", () => {
    expect(customerSlug("Kilo Hardware & Wholesaler (Pty) Ltd")).toBe("KILO-HARDWARE-WHOLESALER-PTY-LTD");
    expect(customerSlug("A".repeat(60))).toHaveLength(40);
    expect(customerSlug("&&&")).toBe("CUSTOMER");
    expect(originalFileName("200189", "Kilo Hardware", "cts-200189-p5.xlsx")).toBe("CTS200189_KILO-HARDWARE.xlsx");
    expect(originalFileName("200189", "Kilo Hardware", "cts-200189-p5.XLS", 2)).toBe("CTS200189_KILO-HARDWARE_2.xls");
    expect(originalFolder("2026-10-22")).toEqual(["Courier Trip Sheets", "2026", "10"]);
  });

  it("names the first of several customers and how many more", () => {
    expect(originalFileName("200189", ["Kilo Hardware"], "x.xlsx")).toBe("CTS200189_KILO-HARDWARE.xlsx");
    expect(originalFileName("200189", ["Kilo Hardware", "Lima", "Mike"], "x.xlsx", 2)).toBe(
      "CTS200189_KILO-HARDWARE-AND-2-MORE_2.xlsx"
    );
    // Its sheet number still reads back from the kept name.
    expect(readSheetFilename("CTS200189_KILO-HARDWARE-AND-2-MORE.xlsx")).toMatchObject({ number: "200189" });
  });

  it("cannot be steered out of its folder by a sheet number", () => {
    expect(originalFileName("../../etc/200189", "Kilo", "x.xlsx")).toBe("CTSetc200189_KILO.xlsx");
  });
});

describe("assessCourierSheet", () => {
  const clean: LineFacts = {
    invoiceNo: "1001",
    invoiceFile: "IV-1001.pdf",
    signedInHouse: false,
    liveRun: null,
    otherCourierSheet: null,
  };
  const one = (found: boolean, email: string | null) => [{ name: "Kilo", key: "kilo", found, email }];
  const withEmail = one(true, "orders@kilo.test");

  it("has nothing to say about a clean sheet", () => {
    expect(assessCourierSheet({ lines: [clean], customers: withEmail })).toEqual([]);
  });

  it("blocks the handover over the goods and the paperwork", () => {
    const issues = assessCourierSheet({
      lines: [
        { ...clean, invoiceNo: "1", invoiceFile: null },
        { ...clean, invoiceNo: "2", signedInHouse: true },
        { ...clean, invoiceNo: "3", liveRun: { driverName: "Jane Delivery" } },
        { ...clean, invoiceNo: "4", otherCourierSheet: { courierSheetNo: "200100" } },
      ],
      customers: withEmail,
    });
    expect(issues.map((i) => [i.code, i.level, i.invoiceNo])).toEqual([
      ["INVOICE_NOT_FOUND", "block", "1"],
      ["ALREADY_SIGNED", "block", "2"],
      ["ON_LIVE_RUN", "block", "3"],
      ["ON_OTHER_COURIER_SHEET", "block", "4"],
    ]);
    expect(issues[2].message).toContain("Jane Delivery");
    expect(blocksHandover(issues)).toBe(true);
  });

  it("only warns about the contact — the courier can still sign (client decision)", () => {
    const none = assessCourierSheet({ lines: [clean], customers: one(false, null) });
    const noEmail = assessCourierSheet({ lines: [clean], customers: one(true, null) });
    expect(none.map((i) => [i.code, i.level])).toEqual([["NO_CONTACT", "warning"]]);
    expect(noEmail.map((i) => [i.code, i.level])).toEqual([["NO_EMAIL", "warning"]]);
    expect(blocksHandover([...none, ...noEmail])).toBe(false);
    expect(none[0].message).toMatch(/confirmation email/);
    expect(none[0].message).toMatch(/^No contact for this customer/);
  });

  it("warns about each customer's contact by name when there are several", () => {
    const issues = assessCourierSheet({
      lines: [clean],
      customers: [
        { name: "Kilo", key: "kilo", found: true, email: "orders@kilo.test" },
        { name: "Lima", key: "lima", found: false, email: null },
        { name: "Mike", key: "mike", found: true, email: null },
      ],
    });
    expect(issues.map((i) => [i.code, i.customerKey])).toEqual([
      ["NO_CONTACT", "lima"],
      ["NO_EMAIL", "mike"],
    ]);
    expect(issues[0].message).toMatch(/^No contact for Lima\./);
    expect(issues[1].message).toMatch(/^Mike's contact has no email/);
    expect(blocksHandover(issues)).toBe(false);
  });

  it("keeps what the import found", () => {
    const issues = assessCourierSheet({
      lines: [clean],
      customers: withEmail,
      readWarnings: [{ code: "DUPLICATE_INVOICE", level: "warning", message: "x" }],
    });
    expect(issues.map((i) => i.code)).toEqual(["DUPLICATE_INVOICE"]);
  });
});

describe("several customers' emails, rolled up onto the sheet", () => {
  it("is sent only once every customer's is, and shows a problem before progress", () => {
    expect(rollUpEmailStatus(["SENT"])).toBe("SENT");
    expect(rollUpEmailStatus(["SENT", "SENT"])).toBe("SENT");
    expect(rollUpEmailStatus(["SENT", "NOT_SENT"])).toBe("NOT_SENT");
    expect(rollUpEmailStatus(["SENT", "SENDING"])).toBe("SENDING");
    expect(rollUpEmailStatus(["SENDING", "NO_EMAIL"])).toBe("NO_EMAIL");
    expect(rollUpEmailStatus(["NO_EMAIL", "FAILED", "SENT"])).toBe("FAILED");
    expect(rollUpEmailStatus([])).toBe("NOT_SENT");
  });

  it("labels the sheet with its first customer and how many more", () => {
    expect(customersLabel(["Kilo"])).toBe("Kilo");
    expect(customersLabel(["Kilo", "Lima", "Mike"])).toBe("Kilo + 2 more");
  });
});

describe("companyKey", () => {
  it("ignores case, punctuation and & versus and", () => {
    expect(companyKey(" Kilo  Hardware & Wholesaler. ")).toBe("kilo hardware and wholesaler");
    expect(companyKey("Mike's Motors")).toBe(companyKey("mikes motors").replace("mikes", "mike s"));
  });
});

describe("todayInJohannesburg", () => {
  it("is South African time, not UTC", () => {
    // 23:30 UTC is already the next day in Johannesburg (UTC+2).
    expect(todayInJohannesburg(new Date("2026-10-21T23:30:00Z"))).toBe("2026-10-22");
    expect(todayInJohannesburg(new Date("2026-10-21T21:30:00Z"))).toBe("2026-10-21");
  });
});

describe("the Courier page's tabs", () => {
  it("completes a sheet the moment the courier signs — nothing waits on the customer", () => {
    for (const s of ["NEEDS_ATTENTION", "AWAITING_COLLECTION"]) expect(courierTabOf(s)).toBe("active");
    // DELIVERED: a sheet a customer confirmed before confirming was retired.
    for (const s of ["COLLECTED", "DELIVERED"]) expect(courierTabOf(s)).toBe("completed");
  });
});
