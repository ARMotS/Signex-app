/**
 * The month-end report: invoices, collections, courier sheets and credit
 * notes for one calendar month, across the branches a COMPANY_ADMIN was
 * allocated (or every branch, for the SUPER_ADMIN), as one Excel workbook.
 *
 * Read-only, and database-only. Each branch's OneDrive folders are never
 * listed, read, written or moved here: invoices come from the registry and the
 * folder index the branch already keeps (lib/invoice-index.ts), so the
 * report cannot disturb a branch's folder structure, and costs no Graph calls.
 *
 * Fan-out, never a mixed query (as lib/branch-overview.ts): the branch list
 * comes from branchesVisibleTo, then every figure is read through
 * scopedPrisma(branch), one branch at a time, and merged in code.
 *
 * Which month a record belongs to is the document's own date (user decision,
 * 2026-12-14): an invoice by its invoice date, a collection by when it was
 * collected, a courier sheet by its handover, a credit note by its credit
 * date. Invoice and credit dates are calendar dates (no time zone); the two
 * instants are read in the viewer's time zone, as every other report window.
 */

import * as XLSX from "xlsx";
import type { CollectionRecord } from "./trip-data";
import { listCollections } from "./trip-data";
import { scopedPrisma } from "./db-scoped";
import { readInvoiceIndex, nameKeyOf } from "./invoice-index";
import { CHAIN_STATUS_LABEL, WIDE_IN_LIST, chainStatuses } from "./invoice-chain";
import { missingInvoiceKeys } from "./credit-missing-invoices";
import { COLLECTION_EXPORT_HEADERS, collectionExportRow } from "./collection-export";
import type { BranchRef } from "./branch-overview";
import { zoneOffset, type OffsetAt } from "./report-month";

// ─── The month ────────────────────────────────────────────────────────────

const MAX_OFFSET_MINUTES = 14 * 60;

export interface MonthWindow {
  /** YYYY-MM */
  month: string;
  /** The first day of the month and of the next, as UTC midnights: the bounds for @db.Date columns. */
  firstDay: Date;
  nextFirstDay: Date;
  /** The month in the viewer's time zone, as absolute instants: the bounds for timestamps. */
  start: Date;
  end: Date;
  /** The viewer's clock, for printing times. */
  offsetAt: OffsetAt;
}

/**
 * @param offsetMinutes As `Date.prototype.getTimezoneOffset()` on the client
 *   (UTC+2 sends -120). Clamped; a reporting window, not an authorisation input.
 * @param timeZone The client's zone name. Wins when known: the offset is
 *   today's, and an hour out for a month on the other side of a clock change.
 */
export function monthWindow(month: string, offsetMinutes = 0, timeZone?: string | null): MonthWindow {
  const [y, m] = month.split("-").map(Number);
  const offset = Math.max(-MAX_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, Math.trunc(offsetMinutes) || 0));
  const first = Date.UTC(y, m - 1, 1);
  const next = Date.UTC(y, m, 1);
  const offsetAt: OffsetAt = zoneOffset(timeZone) ?? (() => offset);
  // Local midnight as an instant: the offset in force then, not at UTC midnight.
  const midnight = (utc: number) => {
    const near = new Date(utc + offsetAt(new Date(utc)) * 60_000);
    return new Date(utc + offsetAt(near) * 60_000);
  };
  return {
    month,
    firstDay: new Date(first),
    nextFirstDay: new Date(next),
    start: midnight(first),
    end: midnight(next),
    offsetAt,
  };
}

export { currentMonth, parseReportMonth, previousMonth } from "./report-month";

export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-ZA", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** A timestamp as the viewer's local `YYYY-MM-DD HH:mm`. */
export function localDateTime(at: Date, offset: number | OffsetAt = 0): string {
  const minutes = typeof offset === "number" ? offset : offset(at);
  return new Date(at.getTime() - minutes * 60_000).toISOString().slice(0, 16).replace("T", " ");
}

const dateOnly = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "");

// ─── One branch's month ───────────────────────────────────────────────────

/** Rows read per area per branch; past it the report says so instead of silently ending. */
export const AREA_ROW_CAP = 10_000;

/**
 * How long after its month closed trips are read for its collections. A trip
 * closed later still is found through the collection's own row
 * (listCollections).
 */
const ARCHIVE_SETTLE_DAYS = 62;

export interface BranchMonthSummary {
  tenantId: string;
  name: string;
  companyName: string | null;
  /** The branch could not be read (an error, or out of time): its figures are unknown, not zero. */
  failed?: boolean;
  invoices: {
    total: number;
    /** Null when the branch's folder index is not built: the signed copies cannot be seen without listing OneDrive. */
    signed: number | null;
    byCourier: number;
    credited: number;
    /** Invoices whose date has not been read yet, of any month: they cannot be placed in one. */
    undated: number;
  };
  collections: { total: number; collected: number; partial: number; notCollected: number; creditReturns: number; uplifts: number };
  courier: { sheets: number; invoices: number; parcels: number; confirmed: number; awaitingConfirmation: number };
  credits: {
    total: number;
    signed: number;
    awaitingSignOff: number;
    rejected: number;
    /** Sum of the live notes' TOTAL (VAT inclusive); a note with no total read is left out, and named in the notes. */
    value: number;
    invoiceNotInSignex: number;
    undated: number;
  };
  /** What the reader of the report should know about this branch's figures. */
  notes: string[];
}

export type Cell = string | number;

export interface BranchMonth {
  summary: BranchMonthSummary;
  rows: { invoices: Cell[][]; collections: Cell[][]; courier: Cell[][]; credits: Cell[][] };
}

export const INVOICE_HEADERS = ["Invoice No", "Invoice date", "Customer", "Delivery", "Courier sheet", "Signed", "Status", "Credit notes", "PDF file"];
export const COURIER_HEADERS = [
  "Sheet No", "Sheet date", "Courier company", "Customer", "Invoice No", "Waybill", "Parcels",
  "Handed over", "Courier driver", "Dispatcher", "Status", "Customer confirmed", "Email",
];
export const CREDIT_HEADERS = [
  "Credit No", "Credit date", "Invoice No", "Customer", "Account", "Sub total", "VAT", "Total",
  "Status", "Signed by", "Signed at", "Invoice in Signex", "File",
];
export const COLLECTION_HEADERS = COLLECTION_EXPORT_HEADERS;

const CREDIT_STATUS_LABEL: Record<string, string> = {
  RECEIVED: "Ready to sign",
  NEEDS_REVIEW: "Needs review",
  SIGNED: "Signed",
  REJECTED: "Rejected",
};

const COURIER_STATUS_LABEL: Record<string, string> = {
  COLLECTED: "Handed to courier",
  DELIVERED: "Confirmed by customer",
};

/** `in` on up to WIDE_IN_LIST keys; past that, reading the scope's rows is cheaper (as the Invoices tab does). */
const keyFilter = (keys: string[]) => (keys.length > WIDE_IN_LIST ? { not: null } : { in: keys });

async function readInvoices(branch: BranchRef, win: MonthWindow) {
  const db = scopedPrisma(branch.tenantId);
  const [found, undated, indexed] = await Promise.all([
    db.invoice.findMany({
      where: { isStub: false, invoiceDate: { gte: win.firstDay, lt: win.nextFirstDay } },
      select: {
        id: true,
        invoiceNo: true,
        invoiceNoNormalized: true,
        invoiceDate: true,
        customerName: true,
        deliverToName: true,
        billToName: true,
        pdfFilename: true,
      },
      orderBy: [{ invoiceDate: "asc" }, { invoiceNoNormalized: "asc" }],
      take: AREA_ROW_CAP + 1,
    }),
    // The same invoices the month lists, PDF or not (a deleted one is listed too).
    db.invoice.count({ where: { isStub: false, invoiceDate: null } }),
    // The index the branch keeps of its own folder — no Graph call.
    readInvoiceIndex(branch.tenantId),
  ]);
  const capped = found.length > AREA_ROW_CAP;
  const invoices = capped ? found.slice(0, AREA_ROW_CAP) : found;

  const signedByName = indexed.files ? new Map(indexed.files.map((f) => [nameKeyOf(f.filename), f.isSigned])) : null;
  // Null = not known: no index, the original deleted in Signex (detached), or
  // its file no longer in the folder (moved or deleted in OneDrive itself) —
  // the index lists a signed copy only beside its original, so a missing
  // original says nothing about whether it was signed.
  const isSigned = (pdf: string | null): boolean | null =>
    signedByName && pdf ? signedByName.get(nameKeyOf(pdf)) ?? null : null;

  const keys = [...new Set(invoices.map((i) => i.invoiceNoNormalized).filter(Boolean))];
  const [courierLines, notes] = keys.length
    ? await Promise.all([
        db.courierTripSheetInvoice.findMany({
          where: { invoiceNoNormalized: keyFilter(keys) },
          select: { invoiceNoNormalized: true, courierSheet: { select: { courierSheetNo: true, status: true } } },
        }),
        db.creditNote.findMany({
          where: { status: { not: "REJECTED" }, invoiceNoNormalized: keyFilter(keys) },
          select: { invoiceNoNormalized: true, creditNo: true, status: true },
          orderBy: { creditNoNormalized: "asc" },
        }),
      ])
    : [[], []];
  // By courier once a courier driver signed for it; a sheet still waiting to
  // be collected is named, but the invoice has not left. A handed-over sheet
  // wins over a waiting one. A blocked sheet (NEEDS_ATTENTION) is neither:
  // it is blocked precisely because the invoice went, or is going, another
  // way (signed in-house, on a live run, on another courier sheet).
  const courierByKey = new Map<string, { sheetNo: string; left: boolean }>();
  for (const l of courierLines) {
    if (!l.invoiceNoNormalized || l.courierSheet.status === "NEEDS_ATTENTION") continue;
    const left = l.courierSheet.status === "COLLECTED" || l.courierSheet.status === "DELIVERED";
    if (!courierByKey.get(l.invoiceNoNormalized)?.left) {
      courierByKey.set(l.invoiceNoNormalized, { sheetNo: l.courierSheet.courierSheetNo, left });
    }
  }
  // Every live note is named; only a SIGNED one makes the invoice credited,
  // as in the chain status beside it (a note received or in review is not a
  // credit yet).
  const creditsByKey = new Map<string, { names: string[]; signed: boolean }>();
  for (const n of notes) {
    if (!n.invoiceNoNormalized) continue;
    const entry = creditsByKey.get(n.invoiceNoNormalized) ?? { names: [], signed: false };
    entry.names.push(`${n.creditNo ?? "(unread)"}${n.status === "SIGNED" ? "" : " (not signed)"}`);
    entry.signed ||= n.status === "SIGNED";
    creditsByKey.set(n.invoiceNoNormalized, entry);
  }

  // The chain status needs to know what was delivered, which is the signed
  // copy: where that is not known, no status is shown.
  const known = invoices.filter((i) => isSigned(i.pdfFilename) !== null);
  const statuses = known.length
    ? await chainStatuses(branch.tenantId, known.map((i) => i.id), new Map(known.map((i) => [i.id, !!isSigned(i.pdfFilename)])))
    : new Map();

  let signed = 0;
  let unknown = 0;
  let byCourier = 0;
  let credited = 0;
  // How it went out. In-house only where a signed copy shows it was
  // delivered; never assumed of an invoice that is simply not on a courier sheet.
  // A signed copy beside a courier sheet still waiting means it was signed
  // in-house: a courier handover always moves its sheet on, and the sheet is
  // only re-checked (and blocked) when the Courier page is next opened.
  const viaCourier = <T extends { left: boolean }>(courier: T | undefined, signedCopy: boolean | null): T | undefined =>
    courier && (courier.left || !signedCopy) ? courier : undefined;
  const deliveryOf = (courier: { left: boolean } | undefined, signedCopy: boolean | null): string => {
    if (courier?.left) return "Courier";
    if (signedCopy) return "In-house";
    if (courier) return "Courier (not collected yet)";
    return signedCopy === false ? "Not delivered" : "";
  };
  const rows: Cell[][] = invoices.map((i) => {
    const s = isSigned(i.pdfFilename);
    const courier = viaCourier(courierByKey.get(i.invoiceNoNormalized), s);
    const credits = creditsByKey.get(i.invoiceNoNormalized);
    if (s) signed++;
    if (s === null) unknown++;
    if (courier?.left) byCourier++;
    if (credits?.signed) credited++;
    const status = statuses.get(i.id);
    return [
      i.invoiceNo,
      dateOnly(i.invoiceDate),
      i.customerName ?? i.deliverToName ?? i.billToName ?? "",
      deliveryOf(courier, s),
      courier?.sheetNo ?? "",
      s === null ? "Unknown" : s ? "Yes" : "No",
      status ? CHAIN_STATUS_LABEL[status as keyof typeof CHAIN_STATUS_LABEL] : "",
      credits?.names.join(", ") ?? "",
      i.pdfFilename ?? "(deleted)",
    ];
  });

  const notesOut: string[] = [];
  if (!signedByName) {
    notesOut.push(
      indexed.status.state === "building"
        ? "Invoice folder index is still being built: whether each invoice is signed is not known yet."
        : "No OneDrive invoice folder index: whether each invoice is signed is not known."
    );
  } else if (unknown) {
    notesOut.push(
      `${unknown} invoice${unknown === 1 ? "'s original is" : "s' originals are"} no longer in the invoice folder (deleted or moved), so whether ${unknown === 1 ? "it was" : "they were"} signed is not known.`
    );
  }
  if (undated) notesOut.push(`${undated} invoice${undated === 1 ? " has" : "s have"} no invoice date read yet, so ${undated === 1 ? "it is" : "they are"} in no month.`);
  if (capped) notesOut.push(`Invoices: only the first ${AREA_ROW_CAP.toLocaleString("en-ZA")} are listed.`);

  return {
    rows,
    summary: { total: invoices.length, signed: signedByName ? signed : null, byCourier, credited, undated },
    notes: notesOut,
  };
}

/**
 * What the collections read could not cover, said as exactly as it is known:
 * a full list (the latest are kept, so the month's EARLIEST are missing), or an
 * archive read that stopped at a closing date (closed trips are read oldest
 * first; one closed after that date is found only if its collection rows were
 * kept, which trips closed before rows outlived them do not have).
 */
export function collectionNotes(
  listed: number,
  report: { capped: boolean; archiveReadThrough?: Date },
  win: MonthWindow
): string[] {
  const out: string[] = [];
  const full = report.capped && listed >= AREA_ROW_CAP;
  if (full) {
    out.push(
      `Collections: only the latest ${AREA_ROW_CAP.toLocaleString("en-ZA")} of the month are listed and counted; the earliest are missing.`
    );
  }
  if (report.archiveReadThrough) {
    out.push(
      `Collections: closed trips were read up to those closed on ${localDateTime(report.archiveReadThrough, win.offsetAt).slice(0, 10)} (2,000 trips); a collection on a trip closed after that may be missing.`
    );
  } else if (report.capped && !full) {
    out.push("Collections: more than the report reads in one go, so some of the month's collections may be missing.");
  }
  return out;
}

async function readCollections(branch: BranchRef, win: MonthWindow) {
  const report: { capped: boolean; archiveReadThrough?: Date } = { capped: false };
  const records: CollectionRecord[] = await listCollections(branch.tenantId, {
    since: win.start,
    until: win.end,
    onlyCompleted: true,
    limit: AREA_ROW_CAP,
    // A closed month: the trips closed after it must not use up the read
    // before the month's own (lib/trip-data.ts).
    archiveSettleDays: ARCHIVE_SETTLE_DAYS,
    report,
  });
  // Oldest first, as the other sheets.
  records.sort((a, b) => (a.collectedAt?.getTime() ?? 0) - (b.collectedAt?.getTime() ?? 0) || a.collectionNo.localeCompare(b.collectionNo));
  const count = (s: string) => records.filter((r) => r.status === s).length;
  return {
    rows: records.map((r) => collectionExportRow(r, (at) => localDateTime(at, win.offsetAt))),
    summary: {
      total: records.length,
      collected: count("COLLECTED"),
      partial: count("PARTIAL"),
      notCollected: count("NOT_AVAILABLE") + count("REFUSED"),
      creditReturns: records.filter((r) => r.type === "CREDIT_RETURN").length,
      uplifts: records.filter((r) => r.type !== "CREDIT_RETURN").length,
    },
    notes: collectionNotes(records.length, report, win),
  };
}

async function readCourier(branch: BranchRef, win: MonthWindow) {
  const db = scopedPrisma(branch.tenantId);
  const found = await db.courierTripSheet.findMany({
    where: { collectedAt: { gte: win.start, lt: win.end } },
    select: {
      courierSheetNo: true,
      sheetDate: true,
      courierCompany: true,
      courierCompanyRecord: { select: { name: true } },
      customerName: true,
      parcels: true,
      status: true,
      collectedAt: true,
      confirmedAt: true,
      dispatcherName: true,
      courierDriverName: true,
      emailStatus: true,
      invoices: {
        select: {
          invoiceNo: true,
          waybillNo: true,
          parcels: true,
          customer: { select: { customerName: true, emailStatus: true } },
        },
        orderBy: { lineNo: "asc" },
      },
    },
    orderBy: [{ collectedAt: "asc" }, { courierSheetNo: "asc" }],
    take: AREA_ROW_CAP + 1,
  });
  const capped = found.length > AREA_ROW_CAP;
  const sheets = capped ? found.slice(0, AREA_ROW_CAP) : found;

  const rows: Cell[][] = [];
  let invoices = 0;
  let parcels = 0;
  for (const s of sheets) {
    const head = [s.courierSheetNo, dateOnly(s.sheetDate), s.courierCompany ?? s.courierCompanyRecord?.name ?? ""];
    const tail = (email: string) => [
      s.collectedAt ? localDateTime(s.collectedAt, win.offsetAt) : "",
      s.courierDriverName ?? "",
      s.dispatcherName ?? "",
      COURIER_STATUS_LABEL[s.status] ?? s.status,
      s.confirmedAt ? localDateTime(s.confirmedAt, win.offsetAt) : "",
      email,
    ];
    // The sheet's own count wins (every row's NOP added up at import); the lines' otherwise.
    parcels += s.parcels ?? s.invoices.reduce((n, l) => n + (l.parcels ?? 0), 0);
    invoices += s.invoices.length;
    if (s.invoices.length === 0) {
      rows.push([...head, s.customerName, "", "", s.parcels ?? "", ...tail(s.emailStatus)]);
      continue;
    }
    for (const l of s.invoices) {
      rows.push([
        ...head,
        l.customer?.customerName ?? s.customerName,
        l.invoiceNo,
        l.waybillNo,
        l.parcels ?? "",
        ...tail(l.customer?.emailStatus ?? s.emailStatus),
      ]);
    }
  }
  return {
    rows,
    summary: {
      sheets: sheets.length,
      invoices,
      parcels,
      confirmed: sheets.filter((s) => s.status === "DELIVERED").length,
      awaitingConfirmation: sheets.filter((s) => s.status === "COLLECTED").length,
    },
    notes: capped ? [`Courier: only the first ${AREA_ROW_CAP.toLocaleString("en-ZA")} sheets are listed.`] : [],
  };
}

async function readCredits(branch: BranchRef, win: MonthWindow) {
  const db = scopedPrisma(branch.tenantId);
  const [found, undated] = await Promise.all([
    db.creditNote.findMany({
      where: { creditDate: { gte: win.firstDay, lt: win.nextFirstDay } },
      select: {
        creditNo: true,
        creditDate: true,
        invoiceNo: true,
        invoiceNoNormalized: true,
        deliverToName: true,
        billToName: true,
        accountNo: true,
        subtotal: true,
        vatAmount: true,
        total: true,
        status: true,
        signedByName: true,
        signedAt: true,
        sourceFilename: true,
      },
      orderBy: [{ creditDate: "asc" }, { creditNoNormalized: "asc" }],
      take: AREA_ROW_CAP + 1,
    }),
    db.creditNote.count({ where: { creditDate: null, status: { not: "REJECTED" } } }),
  ]);
  const capped = found.length > AREA_ROW_CAP;
  const notes = capped ? found.slice(0, AREA_ROW_CAP) : found;
  const live = notes.filter((n) => n.status !== "REJECTED");
  const missing = await missingInvoiceKeys(
    branch.tenantId,
    live.map((n) => n.invoiceNoNormalized ?? "").filter(Boolean)
  );

  const money = (d: { toNumber(): number } | null) => (d === null ? "" : d.toNumber());
  let value = 0;
  let noTotal = 0;
  for (const n of live) {
    if (n.total === null) noTotal++;
    else value += n.total.toNumber();
  }

  const rows: Cell[][] = notes.map((n) => [
    n.creditNo ?? "",
    dateOnly(n.creditDate),
    n.invoiceNo ?? "",
    n.deliverToName ?? n.billToName ?? "",
    n.accountNo ?? "",
    money(n.subtotal),
    money(n.vatAmount),
    money(n.total),
    CREDIT_STATUS_LABEL[n.status] ?? n.status,
    n.signedByName ?? "",
    n.signedAt ? localDateTime(n.signedAt, win.offsetAt) : "",
    n.status === "REJECTED" || !n.invoiceNoNormalized ? "" : missing.has(n.invoiceNoNormalized) ? "No" : "Yes",
    n.sourceFilename,
  ]);

  const out: string[] = [];
  if (undated) out.push(`${undated} credit note${undated === 1 ? " has" : "s have"} no credit date read, so ${undated === 1 ? "it is" : "they are"} in no month.`);
  if (noTotal) out.push(`${noTotal} credit note${noTotal === 1 ? " has" : "s have"} no total read, so the credit value leaves ${noTotal === 1 ? "it" : "them"} out.`);
  if (capped) out.push(`Credit notes: only the first ${AREA_ROW_CAP.toLocaleString("en-ZA")} are listed.`);
  return {
    rows,
    summary: {
      // Live notes: a rejected one is usually a second copy of a note already
      // counted, and credits nothing. Rejected copies have their own count.
      total: live.length,
      signed: notes.filter((n) => n.status === "SIGNED").length,
      awaitingSignOff: notes.filter((n) => n.status === "RECEIVED" || n.status === "NEEDS_REVIEW").length,
      rejected: notes.filter((n) => n.status === "REJECTED").length,
      value: Math.round(value * 100) / 100,
      invoiceNotInSignex: live.filter((n) => n.invoiceNoNormalized && missing.has(n.invoiceNoNormalized)).length,
      undated,
    },
    notes: out,
  };
}

/**
 * One branch's month: every read through that branch's own scoped client.
 * The four areas one after another, not side by side: each already runs two
 * or three queries at once, and the pool is 5 connections per instance,
 * shared with every open tab's poll — a query left waiting 5 s for one fails.
 */
export async function readBranchMonth(branch: BranchRef, win: MonthWindow): Promise<BranchMonth> {
  const invoices = await readInvoices(branch, win);
  const collections = await readCollections(branch, win);
  const courier = await readCourier(branch, win);
  const credits = await readCredits(branch, win);
  return {
    summary: {
      tenantId: branch.tenantId,
      name: branch.name,
      companyName: branch.companyName,
      invoices: invoices.summary,
      collections: collections.summary,
      courier: courier.summary,
      credits: credits.summary,
      notes: [...invoices.notes, ...collections.notes, ...courier.notes, ...credits.notes],
    },
    rows: { invoices: invoices.rows, collections: collections.rows, courier: courier.rows, credits: credits.rows },
  };
}

/** A branch the report could not read: every figure unknown (n/a), and why. */
export function unreadBranch(branch: BranchRef, why: string): BranchMonth {
  return {
    summary: {
      tenantId: branch.tenantId,
      name: branch.name,
      companyName: branch.companyName,
      failed: true,
      invoices: { total: 0, signed: null, byCourier: 0, credited: 0, undated: 0 },
      collections: { total: 0, collected: 0, partial: 0, notCollected: 0, creditReturns: 0, uplifts: 0 },
      courier: { sheets: 0, invoices: 0, parcels: 0, confirmed: 0, awaitingConfirmation: 0 },
      credits: { total: 0, signed: 0, awaitingSignOff: 0, rejected: 0, value: 0, invoiceNotInSignex: 0, undated: 0 },
      notes: [why],
    },
    rows: { invoices: [], collections: [], courier: [], credits: [] },
  };
}

/** No branch is started after this long: the function has 60 s, and the workbook still has to be built. */
export const MONTH_END_BUDGET_MS = 40_000;
/** A branch still being read this long after the start is given up on, so the request answers inside its 60 s. */
export const MONTH_END_STOP_MS = 50_000;

const OUT_OF_TIME = "Not read: the report ran out of time. Choose fewer branches.";

/**
 * Every branch's month, ONE branch at a time (see readBranchMonth). A branch
 * that fails, one not started by `deadline`, or one still running at
 * `stopBy`, is reported as such — its figures n/a — rather than failing the
 * whole report or letting the platform kill the request at 60 s. A branch
 * given up on is only abandoned (its reads are not cancelled); its result,
 * or its error, is dropped.
 */
export async function readMonthEnd(
  branches: BranchRef[],
  win: MonthWindow,
  {
    deadline,
    stopBy,
    read = readBranchMonth,
  }: { deadline?: number; stopBy?: number; read?: (branch: BranchRef, win: MonthWindow) => Promise<BranchMonth> } = {}
): Promise<BranchMonth[]> {
  const started = Date.now();
  const startBy = deadline ?? started + MONTH_END_BUDGET_MS;
  const giveUpAt = stopBy ?? started + MONTH_END_STOP_MS;
  const out: BranchMonth[] = [];
  for (const branch of branches) {
    if (Date.now() > startBy || Date.now() >= giveUpAt) {
      out.push(unreadBranch(branch, OUT_OF_TIME));
      continue;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reading = read(branch, win);
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, giveUpAt - Date.now()));
    });
    try {
      const result = await Promise.race([reading, timedOut]);
      if (result === "timeout") {
        reading.catch(() => {}); // abandoned: its late failure is nobody's
        out.push(unreadBranch(branch, OUT_OF_TIME));
      } else {
        out.push(result);
      }
    } catch (err) {
      console.error(`[month-end] ${branch.tenantId}:`, err);
      out.push(unreadBranch(branch, "Could not be read just now: try again."));
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/**
 * Each branch's label made unique, so no two rows of the workbook (or cards
 * on the screen) name the same branch. A branch is shown by its trading name,
 * and two branches of one company often share it: a clash adds the branch's
 * own name, then a number if even that is shared.
 */
export function distinctBranchNames<T extends BranchRef>(branches: T[]): T[] {
  const count = (names: string[]) => names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>());
  const clash = count(branches.map((b) => b.name));
  const named = branches.map((b) =>
    (clash.get(b.name) ?? 0) > 1 && b.scopeName && b.scopeName !== b.name ? `${b.name} (${b.scopeName})` : b.name
  );
  const still = count(named);
  const seen = new Map<string, number>();
  return branches.map((b, i) => {
    const name = named[i];
    if ((still.get(name) ?? 0) < 2) return name === b.name ? b : { ...b, name };
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return { ...b, name: `${name} #${n}` };
  });
}

/** The host refuses a response over 4.5 MB; past this the route says so itself. */
export const MAX_WORKBOOK_BYTES = 4_300_000;

// ─── Summary and workbook (pure) ──────────────────────────────────────────

/** The summary's columns, once: the sheet and the screen read the same figures. */
const RAW_SUMMARY_COLUMNS: { header: string; get: (s: BranchMonthSummary) => number | null; money?: boolean }[] = [
  { header: "Invoices", get: (s) => s.invoices.total },
  { header: "Invoices signed", get: (s) => s.invoices.signed },
  { header: "By courier", get: (s) => s.invoices.byCourier },
  { header: "Invoices credited", get: (s) => s.invoices.credited },
  { header: "Collections", get: (s) => s.collections.total },
  { header: "Collected", get: (s) => s.collections.collected },
  { header: "Partial", get: (s) => s.collections.partial },
  { header: "Not collected", get: (s) => s.collections.notCollected },
  { header: "Courier sheets", get: (s) => s.courier.sheets },
  { header: "Courier invoices", get: (s) => s.courier.invoices },
  { header: "Parcels", get: (s) => s.courier.parcels },
  { header: "Confirmed by customer", get: (s) => s.courier.confirmed },
  { header: "Credit notes", get: (s) => s.credits.total },
  { header: "Credit notes signed", get: (s) => s.credits.signed },
  { header: "Awaiting sign-off", get: (s) => s.credits.awaitingSignOff },
  { header: "Rejected", get: (s) => s.credits.rejected },
  { header: "Credit value (incl. VAT)", get: (s) => s.credits.value, money: true },
];

/** A branch that could not be read gives no figure at all: n/a, never 0. */
export const SUMMARY_COLUMNS = RAW_SUMMARY_COLUMNS.map((c) => ({
  ...c,
  get: (s: BranchMonthSummary) => (s.failed ? null : c.get(s)),
}));

/**
 * A column's total across the branches; null (n/a) when ANY branch cannot give
 * the figure — a total of the others beside a full count would read as fact.
 */
export function columnTotal(summaries: BranchMonthSummary[], get: (s: BranchMonthSummary) => number | null): number | null {
  let total = 0;
  for (const s of summaries) {
    const v = get(s);
    if (v === null) return null;
    total += v;
  }
  return Math.round(total * 100) / 100;
}

const MONEY_FORMAT = "#,##0.00";

function sheetOf(aoa: Cell[][], moneyCols: number[] = [], headerRow = 0): XLSX.WorkSheet {
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  for (const c of moneyCols) {
    for (let r = headerRow + 1; r < aoa.length; r++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === "n") cell.z = MONEY_FORMAT;
    }
  }
  const widths: number[] = [];
  for (const row of aoa) row.forEach((v, c) => (widths[c] = Math.max(widths[c] ?? 6, Math.min(48, String(v ?? "").length + 2))));
  sheet["!cols"] = widths.map((wch) => ({ wch }));
  if (aoa.length > headerRow + 1) {
    sheet["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: headerRow, c: 0 }, e: { r: aoa.length - 1, c: (aoa[headerRow]?.length ?? 1) - 1 } }) };
  }
  return sheet;
}

/**
 * The workbook: Summary (a row per branch, the total, then what to know),
 * then one sheet per area with the branch as the first column. Text goes in
 * as text cells, so nothing a document printed can become a formula.
 */
export function buildMonthEndWorkbook(
  report: BranchMonth[],
  meta: { month: string; generatedAt: Date; offsetAt: OffsetAt; generatedBy: string | null }
): { buffer: Buffer; rows: number } {
  const summaries = report.map((b) => b.summary);
  const showCompany = new Set(summaries.map((s) => s.companyName ?? "")).size > 1;
  const summaryHeaders = [...(showCompany ? ["Company"] : []), "Branch", ...SUMMARY_COLUMNS.map((c) => c.header)];
  const head: Cell[][] = [
    [`Signex month-end report: ${monthLabel(meta.month)}`],
    [
      `Generated ${localDateTime(meta.generatedAt, meta.offsetAt)}${meta.generatedBy ? ` by ${meta.generatedBy}` : ""}. ` +
        "Each record is in the month of its own date: invoice date, collected, handed to the courier, credit date.",
    ],
    [],
  ];
  const headerRow = head.length;
  const body: Cell[][] = summaries.map((s) => [
    ...(showCompany ? [s.companyName ?? ""] : []),
    s.name,
    ...SUMMARY_COLUMNS.map((c) => c.get(s) ?? "n/a"),
  ]);
  const total: Cell[] = [
    ...(showCompany ? [""] : []),
    "Total",
    ...SUMMARY_COLUMNS.map((c) => columnTotal(summaries, c.get) ?? "n/a"),
  ];
  // Under the same Company / Branch columns as the rows above.
  const notes: Cell[][] = summaries.flatMap((s) => s.notes.map((n) => [...(showCompany ? [s.companyName ?? ""] : []), s.name, n]));
  const summaryAoa: Cell[][] = [
    ...head,
    summaryHeaders,
    ...body,
    total,
    ...(notes.length ? [[], ["Notes"], ...notes] : []),
  ];
  const firstData = showCompany ? 2 : 1;
  const moneyCols = SUMMARY_COLUMNS.map((c, i) => (c.money ? firstData + i : -1)).filter((i) => i >= 0);
  const summarySheet = sheetOf(summaryAoa, moneyCols, headerRow);
  delete summarySheet["!autofilter"];

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, summarySheet, "Summary");

  const area = (name: string, headers: string[], pick: (b: BranchMonth) => Cell[][], money: string[] = []) => {
    // Across companies two branches may share a name: the company tells them apart.
    const lead = showCompany ? 2 : 1;
    const aoa: Cell[][] = [[...(showCompany ? ["Company"] : []), "Branch", ...headers]];
    for (const b of report) {
      for (const r of pick(b)) aoa.push([...(showCompany ? [b.summary.companyName ?? ""] : []), b.summary.name, ...r]);
    }
    const cols = money.map((h) => headers.indexOf(h) + lead).filter((c) => c >= lead);
    XLSX.utils.book_append_sheet(book, sheetOf(aoa, cols), name);
    return aoa.length - 1;
  };
  let rows = 0;
  rows += area("Invoices", INVOICE_HEADERS, (b) => b.rows.invoices);
  rows += area("Collections", COLLECTION_HEADERS, (b) => b.rows.collections);
  rows += area("Courier", COURIER_HEADERS, (b) => b.rows.courier);
  rows += area("Credit notes", CREDIT_HEADERS, (b) => b.rows.credits, ["Sub total", "VAT", "Total"]);

  // Compressed: uncompressed, 10,000 invoice rows alone come to about 4 MB,
  // and the host refuses a response over 4.5 MB.
  const buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
  return { buffer, rows };
}
