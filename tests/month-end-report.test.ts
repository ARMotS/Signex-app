import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  AREA_ROW_CAP,
  buildMonthEndWorkbook,
  collectionNotes,
  columnTotal,
  currentMonth,
  distinctBranchNames,
  localDateTime,
  MAX_WORKBOOK_BYTES,
  monthLabel,
  monthWindow,
  parseReportMonth,
  previousMonth,
  readMonthEnd,
  SUMMARY_COLUMNS,
  unreadBranch,
  type BranchMonth,
  type BranchMonthSummary,
} from "@/lib/month-end-report";

const summary = (name: string, over: Partial<BranchMonthSummary> = {}): BranchMonthSummary => ({
  tenantId: `t-${name}`,
  name,
  companyName: "Example Holdings",
  invoices: { total: 2, signed: 1, byCourier: 1, credited: 0, undated: 0 },
  collections: { total: 1, collected: 1, partial: 0, notCollected: 0, creditReturns: 1, uplifts: 0 },
  courier: { sheets: 1, invoices: 1, parcels: 3, confirmed: 1, awaitingConfirmation: 0 },
  credits: { total: 1, signed: 1, awaitingSignOff: 0, rejected: 0, value: 115.5, invoiceNotInSignex: 0, undated: 0 },
  notes: [],
  ...over,
});

const branch = (s: BranchMonthSummary, credits: (string | number)[][] = []): BranchMonth => ({
  summary: s,
  rows: { invoices: [], collections: [], courier: [], credits },
});

describe("the report month", () => {
  it("accepts YYYY-MM only", () => {
    expect(parseReportMonth("2026-11")).toBe("2026-11");
    expect(parseReportMonth(" 2026-01 ")).toBe("2026-01");
    for (const bad of ["2026-13", "2026-00", "2026-1", "26-11", "1999-12", "2026-11-01", "", null, undefined]) {
      expect(parseReportMonth(bad), String(bad)).toBeNull();
    }
  });

  it("bounds dates by the calendar and instants by the viewer's clock", () => {
    // Johannesburg (UTC+2) sends -120: November starts at 22:00 UTC on 31 October.
    const w = monthWindow("2026-11", -120);
    expect(w.firstDay.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(w.nextFirstDay.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(w.start.toISOString()).toBe("2026-10-31T22:00:00.000Z");
    expect(w.end.toISOString()).toBe("2026-11-30T22:00:00.000Z");
    // December rolls into the next year; an absurd offset is clamped.
    expect(monthWindow("2026-12").nextFirstDay.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(monthWindow("2026-12", 99_999).offsetAt(new Date())).toBe(14 * 60);
  });

  it("uses the zone's own offset for the month, not today's", () => {
    // London in December sends 0, but July began at 23:00 UTC on 30 June.
    const july = monthWindow("2026-07", 0, "Europe/London");
    expect(july.start.toISOString()).toBe("2026-06-30T23:00:00.000Z");
    expect(july.end.toISOString()).toBe("2026-07-31T23:00:00.000Z");
    expect(localDateTime(new Date("2026-06-30T23:30:00Z"), july.offsetAt)).toBe("2026-07-01 00:30");
    // The clocks change inside October: each end, and each time, by its own offset.
    const october = monthWindow("2026-10", 0, "Europe/London");
    expect(october.start.toISOString()).toBe("2026-09-30T23:00:00.000Z");
    expect(october.end.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    // Behind and ahead of UTC, half hours included.
    expect(monthWindow("2026-11", 0, "America/New_York").start.toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(monthWindow("2026-11", 0, "Asia/Kolkata").start.toISOString()).toBe("2026-10-31T18:30:00.000Z");
    expect(monthWindow("2026-11", 0, "Africa/Johannesburg").start).toEqual(monthWindow("2026-11", -120).start);
    // An unknown or missing name falls back to the offset.
    expect(monthWindow("2026-11", -120, "Not/AZone").start).toEqual(monthWindow("2026-11", -120).start);
    expect(monthWindow("2026-11", -120, null).start).toEqual(monthWindow("2026-11", -120).start);
  });

  it("defaults to the month just closed, on the viewer's calendar", () => {
    expect(previousMonth(new Date("2026-12-14T10:00:00Z"), -120)).toBe("2026-11");
    expect(previousMonth(new Date("2027-01-05T10:00:00Z"))).toBe("2026-12");
    // 23:30 UTC on 30 Nov is already 1 December in Johannesburg.
    expect(previousMonth(new Date("2026-11-30T23:30:00Z"), -120)).toBe("2026-11");
    // The picker's latest month, on the same calendar.
    expect(currentMonth(new Date("2026-11-30T23:30:00Z"), -120)).toBe("2026-12");
    expect(currentMonth(new Date("2026-11-30T23:30:00Z"))).toBe("2026-11");
  });

  it("prints local times and month names", () => {
    expect(localDateTime(new Date("2026-11-30T23:30:00Z"), -120)).toBe("2026-12-01 01:30");
    expect(monthLabel("2026-11")).toMatch(/November 2026/);
  });
});

describe("the summary", () => {
  it("totals a column, and gives no total when any branch cannot give the figure", () => {
    const rows = [summary("A"), summary("B", { invoices: { total: 3, signed: null, byCourier: 0, credited: 0, undated: 0 } })];
    expect(columnTotal(rows, (s) => s.invoices.total)).toBe(5);
    // A total of A alone beside a count of both would read as fact.
    expect(columnTotal(rows, (s) => s.invoices.signed)).toBeNull();
    expect(columnTotal([rows[0]], (s) => s.invoices.signed)).toBe(1);
    expect(columnTotal(rows, (s) => s.credits.value)).toBe(231);
  });

  it("a branch that could not be read is n/a in every column, never 0", async () => {
    const ref = { tenantId: "t-late", name: "Late", companyId: null, companyName: null };
    // Past its deadline the report starts no branch (and touches no database).
    const [late] = await readMonthEnd([ref], monthWindow("2026-11"), { deadline: 0 });
    expect(late.summary.failed).toBe(true);
    expect(late.summary.notes[0]).toMatch(/ran out of time/);
    for (const c of SUMMARY_COLUMNS) expect(c.get(late.summary), c.header).toBeNull();
    expect(columnTotal([summary("A"), late.summary], SUMMARY_COLUMNS[0].get)).toBeNull();
    expect(unreadBranch(ref, "why").rows).toEqual({ invoices: [], collections: [], courier: [], credits: [] });
  });

  it("gives up on a branch still being read at the stop, and starts none after it", async () => {
    const ref = (name: string) => ({ tenantId: `t-${name}`, name, companyId: null, companyName: null });
    let lateFailure = false;
    const read = async (b: { name: string }): Promise<BranchMonth> => {
      if (b.name === "Broken") throw new Error("db down");
      if (b.name === "Slow") {
        await new Promise((r) => setTimeout(r, 200));
        lateFailure = true;
        // Abandoned: this must not surface as an unhandled rejection.
        throw new Error("too late to matter");
      }
      return branch(summary(b.name));
    };
    const [quick, slow, after] = await readMonthEnd([ref("Quick"), ref("Slow"), ref("After")], monthWindow("2026-11"), {
      deadline: Date.now() + 10_000,
      stopBy: Date.now() + 50,
      read,
    });
    expect(quick.summary.failed).toBeUndefined();
    expect(slow.summary.failed).toBe(true);
    expect(slow.summary.notes[0]).toMatch(/ran out of time/);
    expect(after.summary.failed).toBe(true);
    expect(after.summary.notes[0]).toMatch(/ran out of time/);
    await new Promise((r) => setTimeout(r, 250));
    expect(lateFailure).toBe(true);

    const [broken] = await readMonthEnd([ref("Broken")], monthWindow("2026-11"), { read });
    expect(broken.summary.failed).toBe(true);
    expect(broken.summary.notes[0]).toMatch(/try again/);
  });
});

describe("what the collections read could not cover", () => {
  const win = monthWindow("2026-10", -120);
  it("says nothing when everything was read", () => {
    expect(collectionNotes(12, { capped: false }, win)).toEqual([]);
  });
  it("names the closing date an archive read stopped at, on the viewer's calendar", () => {
    const [note] = collectionNotes(12, { capped: true, archiveReadThrough: new Date("2026-12-03T23:00:00Z") }, win);
    expect(note).toMatch(/closed on 2026-12-04/);
    expect(note).not.toMatch(/are missing/);
  });
  it("says so when the month holds more than one read lists", () => {
    // The latest are kept, so it is the start of the month that is missing.
    const [full, ...rest] = collectionNotes(AREA_ROW_CAP, { capped: true }, win);
    expect(full).toMatch(/only the latest 10.000 .*the earliest are missing/);
    expect(rest).toEqual([]);
    expect(collectionNotes(5, { capped: true }, win)[0]).toMatch(/may be missing/);
  });
});

describe("branch labels", () => {
  const ref = (tenantId: string, name: string, scopeName?: string) => ({ tenantId, name, scopeName, companyId: "c", companyName: "Co" });

  it("leaves distinct names alone", () => {
    const list = [ref("a", "Acme P5", "p5"), ref("b", "Acme J12", "j12")];
    expect(distinctBranchNames(list).map((b) => b.name)).toEqual(["Acme P5", "Acme J12"]);
  });

  it("adds the branch's own name where two share a trading name, then a number", () => {
    const list = [ref("a", "Acme Spares", "P5"), ref("b", "Acme Spares", "J12"), ref("c", "Other", "x")];
    expect(distinctBranchNames(list).map((b) => b.name)).toEqual(["Acme Spares (P5)", "Acme Spares (J12)", "Other"]);
    const same = [ref("a", "Depot", "Depot"), ref("b", "Depot"), ref("c", "Depot", "Depot")];
    expect(distinctBranchNames(same).map((b) => b.name)).toEqual(["Depot #1", "Depot #2", "Depot #3"]);
    // Ids are untouched: the label is for people.
    expect(distinctBranchNames(list).map((b) => b.tenantId)).toEqual(["a", "b", "c"]);
  });
});

describe("the workbook's size", () => {
  it("10,000 invoices stay well inside the 4.5 MB the host sends", () => {
    const b = branch(summary("JHB"));
    b.rows.invoices = Array.from({ length: 10_000 }, (_, i) => [
      `IV-${600_000 + i}`, "2026-11-20", `Customer Trading ${i % 400}`, "In-house", "", "Yes", "Delivered", "", `IV-${600_000 + i}.pdf`,
    ]);
    const { buffer } = buildMonthEndWorkbook([b], { month: "2026-11", generatedAt: new Date(), offsetAt: () => 0, generatedBy: null });
    expect(buffer.length).toBeLessThan(MAX_WORKBOOK_BYTES / 2);
  });
});

describe("the workbook", () => {
  const meta = { month: "2026-11", generatedAt: new Date("2026-12-01T08:00:00Z"), offsetAt: () => -120, generatedBy: "Lead" };
  const creditRow = (no: string, total: number) => [no, "2026-11-10", "IV-1", "=HYPERLINK(\"x\")", "ACC", total - 15, 15, total, "Signed", "", "", "Yes", "CR.pdf"];

  it("has a summary and one sheet per area, the branch first on every row", () => {
    const report = [branch(summary("JHB"), [creditRow("881001", 115.5)]), branch(summary("CPT"), [creditRow("881002", 200)])];
    const { buffer, rows } = buildMonthEndWorkbook(report, meta);
    expect(rows).toBe(2);
    const book = XLSX.read(buffer, { type: "buffer" });
    expect(book.SheetNames).toEqual(["Summary", "Invoices", "Collections", "Courier", "Credit notes"]);

    const credits = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets["Credit notes"]);
    expect(credits.map((r) => [r["Branch"], r["Credit No"], r["Total"]])).toEqual([
      ["JHB", "881001", 115.5],
      ["CPT", "881002", 200],
    ]);

    const summaryAoa = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets["Summary"], { header: 1, blankrows: false });
    expect(String(summaryAoa[0][0])).toContain("November 2026");
    const header = summaryAoa.find((r) => r[0] === "Branch")!;
    const total = summaryAoa.find((r) => r[0] === "Total")!;
    expect(total[header.indexOf("Invoices")]).toBe(4);
    expect(total[header.indexOf("Credit value (incl. VAT)")]).toBe(231);
  });

  it("keeps a document's text as text: nothing printed can become a formula", () => {
    const { buffer } = buildMonthEndWorkbook([branch(summary("JHB"), [creditRow("881001", 115.5)])], meta);
    const sheet = XLSX.read(buffer, { type: "buffer", cellFormula: true, cellNF: true }).Sheets["Credit notes"];
    const customer = sheet["E2"];
    expect(customer.t).toBe("s");
    expect(customer.f).toBeUndefined();
    expect(sheet["I2"].z).toBe("#,##0.00");
  });

  it("names the company only when the branches span more than one, and lists what to know", () => {
    const one = buildMonthEndWorkbook([branch(summary("JHB"))], meta);
    const headerOf = (buf: Buffer) =>
      XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(buf, { type: "buffer" }).Sheets["Summary"], { header: 1, blankrows: false }).find((r) => r.includes("Branch"))!;
    expect(headerOf(one.buffer)[0]).toBe("Branch");

    const two = buildMonthEndWorkbook(
      [branch(summary("JHB", { notes: ["3 invoices have no invoice date read yet."] })), branch(summary("Other", { companyName: "Another Co" }))],
      meta
    );
    expect(headerOf(two.buffer).slice(0, 2)).toEqual(["Company", "Branch"]);
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(two.buffer, { type: "buffer" }).Sheets["Summary"], { header: 1, blankrows: false });
    // Notes sit under the same Company / Branch columns as the rows above them.
    expect(aoa).toContainEqual(["Example Holdings", "JHB", "3 invoices have no invoice date read yet."]);
    const oneWithNote = buildMonthEndWorkbook([branch(summary("JHB", { notes: ["A note."] }))], meta);
    const oneAoa = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(oneWithNote.buffer, { type: "buffer" }).Sheets["Summary"], { header: 1, blankrows: false });
    expect(oneAoa).toContainEqual(["JHB", "A note."]);
  });

  it("names the company on every area sheet too, so two branches of one name stay apart", () => {
    const { buffer } = buildMonthEndWorkbook(
      [
        branch(summary("Polokwane", { companyName: "Company A" }), [creditRow("881001", 115.5)]),
        branch(summary("Polokwane", { companyName: "Company B" }), [creditRow("881002", 200)]),
      ],
      meta
    );
    const book = XLSX.read(buffer, { type: "buffer", cellNF: true });
    const credits = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets["Credit notes"]);
    expect(credits.map((r) => [r["Company"], r["Branch"], r["Credit No"]])).toEqual([
      ["Company A", "Polokwane", "881001"],
      ["Company B", "Polokwane", "881002"],
    ]);
    // The money columns moved one to the right with it: Total is J.
    expect(book.Sheets["Credit notes"]["J2"].z).toBe("#,##0.00");
  });
});
