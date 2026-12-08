/**
 * courier-sheet.ts
 * The rules of a courier trip sheet, with nothing to do with storage: reading
 * one out of mapped rows, the name its original is kept under, and what stands
 * between it and the courier driver signing for it.
 *
 * Kept free of the database and OneDrive (lib/courier-import.ts does that) so
 * every rule is tested on its own.
 */

import { isPlaceholderCell } from "./import-fields";
import { normalizeInvoiceNo, type InvoiceNoPattern } from "./invoice-number";
import type { MappedSheet } from "./sheet-mapping";

/**
 * The Courier page's tabs. A sheet is COMPLETED the moment the courier driver
 * signs for it (user decision, 2026-11-18): nobody waits on the customer any
 * more. The database value stays COLLECTED — every screen calls it Completed —
 * and DELIVERED is only on sheets a customer confirmed before then; nothing
 * sets it now. Filing and the customer's email still follow the handover, and
 * a problem with either shows on the row and the dashboard, not as a tab.
 * Status strings, so the browser can use them.
 */
export const COURIER_ACTIVE_STATUSES = ["NEEDS_ATTENTION", "AWAITING_COLLECTION"] as const;
export const COURIER_COMPLETED_STATUSES = ["COLLECTED", "DELIVERED"] as const;

export function isCourierCompleted(status: string): boolean {
  return (COURIER_COMPLETED_STATUSES as readonly string[]).includes(status);
}
export type CourierTab = "active" | "completed";

export function courierTabOf(status: string): CourierTab {
  return (COURIER_COMPLETED_STATUSES as readonly string[]).includes(status) ? "completed" : "active";
}

/** Not yet signed for: only these can be changed or deleted. */
export const COURIER_OPEN_STATUSES = ["NEEDS_ATTENTION", "AWAITING_COLLECTION"] as const;

// ─── Customers ────────────────────────────────────────────────────────────

/**
 * A company name reduced to what identifies it: case, punctuation and
 * "&"/"and" do not count. "Kilo Hardware & Wholesaler" and "kilo hardware and
 * wholesaler." are one customer. Exact on what is left — never fuzzy, because
 * the contact this finds is who the delivery email goes to.
 */
export function companyKey(name: string): string {
  return String(name ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// ─── Reading a sheet ──────────────────────────────────────────────────────

export interface CourierLine {
  lineNo: number;
  /** The sheet row it came from. */
  rowNumber: number;
  invoiceNo: string;
  invoiceNoNormalized: string | null;
  waybillNo: string;
  /** YYYY-MM-DD, or null. */
  invoiceDate: string | null;
  /** As the row wrote it; null where the cell was blank. */
  parcels: number | null;
  /** companyKey of the customer the row is for — a key of `customers`. */
  customerKey: string;
}

/** One customer on the sheet, in order of first appearance. */
export interface CourierCustomerRead {
  /** As the sheet first wrote it. */
  name: string;
  /** companyKey(name): spelling variants of one customer are one. */
  key: string;
}

export interface CourierIssue {
  code:
    | "INVOICE_NOT_FOUND"
    | "ALREADY_SIGNED"
    | "ON_LIVE_RUN"
    | "ON_OTHER_COURIER_SHEET"
    | "NO_CONTACT"
    | "NO_EMAIL"
    /** No longer raised (parcels are summed per row); kept so stored issues still type-check. */
    | "PARCELS_CONFLICT"
    | "COURIER_CONFLICT"
    | "DUPLICATE_INVOICE";
  /** "block" holds the sheet in NEEDS_ATTENTION; "warning" is shown only. */
  level: "block" | "warning";
  invoiceNo?: string;
  /** A contact warning: which customer (companyKey). */
  customerKey?: string;
  message: string;
}

export interface CourierSheetRead {
  courierSheetNo: string;
  /** YYYY-MM-DD. */
  sheetDate: string;
  courierCompany: string | null;
  courierService: string | null;
  courierContact: string | null;
  /** For display: the one customer, or "FIRST + 2 more" (customersLabel). */
  customerName: string;
  /** Every customer on the sheet — several are allowed (2026-12-08). */
  customers: CourierCustomerRead[];
  lines: CourierLine[];
  waybills: string[];
  parcels: number | null;
  /** Found while reading (duplicate rows). */
  warnings: CourierIssue[];
}

export type CourierReadResult =
  | { ok: true; sheet: CourierSheetRead }
  | {
      ok: false;
      code: "NEEDS_TEMPLATE" | "NEEDS_SHEET_NUMBER" | "NO_CUSTOMER" | "NO_INVOICES";
      error: string;
    };

/**
 * The customers of a sheet in one short name: "Kilo Kitchens", or
 * "Kilo Kitchens + 2 more". What the sheet's own customerName holds — the
 * list, the dashboard and the history read it without knowing there are rows.
 */
export function customersLabel(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names[0]} + ${names.length - 1} more`;
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

/**
 * A courier trip sheet out of a mapped sheet (lib/sheet-mapping.ts).
 *
 * Rows with no invoice number are passed over — a footer ("Received in good
 * order and checked") must not become an invoice. A blank waybill or customer
 * cell carries the one above: exports merge them down a consignment.
 *
 * A sheet may name several customers and several waybills (2026-12-08): each
 * invoice row keeps its own of both. Rows above the first customer named
 * belong to that first customer, as they did when a sheet had only one.
 */
export function readCourierSheet(
  mapped: MappedSheet,
  opts: { pattern: InvoiceNoPattern; today: string; typedSheetNo?: string }
): CourierReadResult {
  const missing = ["invoiceNumber", "waybillNo", "customerName"].filter(
    (key) => !(key in mapped.columns) && mapped.rows.every((r) => !text(r.values[key]))
  );
  if (missing.length > 0) {
    return {
      ok: false,
      code: "NEEDS_TEMPLATE",
      error: `Could not find the ${missing
        .map((k) => ({ invoiceNumber: "invoice number", waybillNo: "waybill", customerName: "customer" })[k])
        .join(", ")} column. Headers found: ${mapped.headers.filter(Boolean).join(", ")}`,
    };
  }

  const courierSheetNo = text(mapped.header.courierSheetNo) || text(opts.typedSheetNo);
  if (!courierSheetNo) {
    return {
      ok: false,
      code: "NEEDS_SHEET_NUMBER",
      error: "No courier sheet number in the file name. Type it in to import the sheet.",
    };
  }

  const warnings: CourierIssue[] = [];
  const lines: CourierLine[] = [];
  const seen = new Map<string, string>();
  // Customer names as first written, by companyKey, in sheet order.
  const customers = new Map<string, string>();
  // Courier names as written, by companyKey: one consignment has one courier.
  const couriers = new Map<string, string>();
  let waybill = "";
  let customer = "";

  for (const row of mapped.rows) {
    const invoiceNo = text(row.values.invoiceNumber);
    waybill = text(row.values.waybillNo) || waybill;
    // Only a real name replaces the one carried down: "-", "…", "0", "N/A",
    // "NIL" in the cell are blanks (as on trip sheets, isPlaceholderCell),
    // never a customer of their own (each customer is emailed its own invoices).
    const named = text(row.values.customerName);
    if (companyKey(named) && !isPlaceholderCell(named)) customer = named;
    if (!invoiceNo) continue;
    const courier = text(row.values.courierCompany);
    if (courier && !couriers.has(companyKey(courier))) couriers.set(companyKey(courier), courier);

    const normalized = normalizeInvoiceNo(invoiceNo, opts.pattern) || null;
    const key = normalized ?? invoiceNo.toUpperCase();
    if (seen.has(key)) {
      warnings.push({
        code: "DUPLICATE_INVOICE",
        level: "warning",
        invoiceNo,
        message: `Invoice ${invoiceNo} is listed twice (rows ${seen.get(key)} and ${row.rowNumber}) — it is on the sheet once.`,
      });
      continue;
    }
    seen.set(key, String(row.rowNumber));
    const customerKey = companyKey(customer);
    if (customerKey && !customers.has(customerKey)) customers.set(customerKey, customer);

    const parcels = typeof row.values.parcels === "number" && row.values.parcels > 0 ? row.values.parcels : null;
    lines.push({
      lineNo: lines.length + 1,
      rowNumber: row.rowNumber,
      invoiceNo,
      invoiceNoNormalized: normalized,
      waybillNo: waybill,
      invoiceDate: text(row.values.invoiceDate) || null,
      parcels,
      customerKey,
    });
  }

  if (lines.length === 0) {
    return { ok: false, code: "NO_INVOICES", error: "The sheet lists no invoice numbers." };
  }
  if (customers.size === 0) {
    return { ok: false, code: "NO_CUSTOMER", error: "The sheet names no customer." };
  }
  // Rows above the first customer named are that customer's.
  const firstKey = [...customers.keys()][0];
  for (const line of lines) if (!line.customerKey) line.customerKey = firstKey;

  // Parcels are per invoice row: every filled-in NOP counts, down the whole
  // sheet. A blank row's goods are packed in with a row that has a count — when
  // there are only one or two parcels for several invoices, the export writes
  // the total on one row and leaves the rest empty (client).
  const waybills = [...new Set(lines.map((l) => l.waybillNo))];
  const counted = lines.filter((l) => l.parcels !== null);
  const parcels = counted.length ? counted.reduce((sum, l) => sum + l.parcels!, 0) : null;

  if (couriers.size > 1) {
    const names = [...couriers.values()];
    warnings.push({
      code: "COURIER_CONFLICT",
      level: "warning",
      message: `The sheet names ${names.length} couriers (${names.join(", ")}) — ${names[0]} is used. Check which one is collecting.`,
    });
  }

  return {
    ok: true,
    sheet: {
      courierSheetNo,
      sheetDate: text(mapped.header.sheetDate) || opts.today,
      // The sheet's Courier column; a saved template may still give it once
      // (a cell, or typed at import), which reaches every row the same way.
      courierCompany: [...couriers.values()][0] ?? null,
      courierService: text(mapped.header.courierService) || null,
      courierContact: text(mapped.header.courierContact) || null,
      customerName: customersLabel([...customers.values()]),
      customers: [...customers.entries()].map(([key, name]) => ({ key, name })),
      lines,
      waybills,
      parcels,
      warnings,
    },
  };
}

// ─── The kept original ────────────────────────────────────────────────────

/** "Kilo Hardware & Wholesaler (Pty) Ltd" → "KILO-HARDWARE-WHOLESALER-PTY-LTD", at most 40. */
export function customerSlug(name: string): string {
  const slug = String(name ?? "")
    .toUpperCase()
    .replace(/&/g, " ")
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "CUSTOMER";
}

/**
 * The name an original is kept under in Courier Trip Sheets/{YYYY}/{MM}/:
 * CTS200189_KILO-HARDWARE.xlsx, then _2, _3 on a clash (never overwritten).
 * A sheet for several customers: CTS200189_KILO-HARDWARE-AND-2-MORE.xlsx.
 */
export function originalFileName(
  sheetNo: string,
  customers: string | string[],
  sourceName: string,
  attempt = 1
): string {
  const names = Array.isArray(customers) ? customers : [customers];
  const ext = /\.xls$/i.test(sourceName) ? ".xls" : ".xlsx";
  const no = String(sheetNo).replace(/[^A-Za-z0-9-]+/g, "") || "SHEET";
  const who = customerSlug(names[0] ?? "") + (names.length > 1 ? `-AND-${names.length - 1}-MORE` : "");
  return `CTS${no}_${who}${attempt > 1 ? `_${attempt}` : ""}${ext}`;
}

/** Courier Trip Sheets/{YYYY}/{MM} for a sheet dated YYYY-MM-DD. */
export function originalFolder(sheetDate: string): [string, string, string] {
  const [y, m] = sheetDate.split("-");
  return ["Courier Trip Sheets", y, m];
}

// ─── What stands in the way ───────────────────────────────────────────────

export interface LineFacts {
  invoiceNo: string;
  /** The PDF in the invoice folder, or null. */
  invoiceFile: string | null;
  /** Signed by one of our own drivers already (signed copy, or a signed stop). */
  signedInHouse: boolean;
  /** On a delivery run that has not been signed yet. */
  liveRun: { driverName: string } | null;
  /** On another courier trip sheet of this scope. */
  otherCourierSheet: { courierSheetNo: string } | null;
}

/**
 * Everything to tell the office about a sheet. Blocks are about the goods and
 * the paperwork and stop the courier signing; contact problems only hold back
 * the confirmation email (client decision: the handover goes ahead).
 */
export function assessCourierSheet(input: {
  lines: LineFacts[];
  /**
   * Each customer's contact, in sheet order. A one-customer sheet's warnings
   * read as they always did; with several, each names its customer.
   */
  customers: { name: string; key: string; found: boolean; email: string | null }[];
  /** Kept from import — duplicate rows, parcel counts that disagree. */
  readWarnings?: CourierIssue[];
}): CourierIssue[] {
  const issues: CourierIssue[] = [];
  for (const line of input.lines) {
    const inv = line.invoiceNo;
    if (!line.invoiceFile) {
      issues.push({
        code: "INVOICE_NOT_FOUND",
        level: "block",
        invoiceNo: inv,
        message: `Invoice ${inv} has no PDF in the invoice folder. Upload it — the courier signs on the invoice itself.`,
      });
    }
    if (line.signedInHouse) {
      issues.push({
        code: "ALREADY_SIGNED",
        level: "block",
        invoiceNo: inv,
        message: `Invoice ${inv} was already signed for by one of our drivers. Remove it from this sheet if it was delivered.`,
      });
    }
    if (line.liveRun) {
      issues.push({
        code: "ON_LIVE_RUN",
        level: "block",
        invoiceNo: inv,
        message: `Invoice ${inv} is on ${line.liveRun.driverName}'s delivery run. Take it off one or the other, so it is not sent twice.`,
      });
    }
    if (line.otherCourierSheet) {
      issues.push({
        code: "ON_OTHER_COURIER_SHEET",
        level: "block",
        invoiceNo: inv,
        message: `Invoice ${inv} is also on courier trip sheet ${line.otherCourierSheet.courierSheetNo}. Remove it from one of them.`,
      });
    }
  }

  const several = input.customers.length > 1;
  for (const c of input.customers) {
    if (!c.found) {
      issues.push({
        code: "NO_CONTACT",
        level: "warning",
        customerKey: c.key,
        message: several
          ? `No contact for ${c.name}. Add or link one so their delivery confirmation email can be sent — the courier can still sign.`
          : "No contact for this customer. Add or link one so the delivery confirmation email can be sent — the courier can still sign.",
      });
    } else if (!c.email) {
      issues.push({
        code: "NO_EMAIL",
        level: "warning",
        customerKey: c.key,
        message: several
          ? `${c.name}'s contact has no email. Add one so their delivery confirmation email can be sent — the courier can still sign.`
          : "The customer's contact has no email. Add one so the delivery confirmation email can be sent — the courier can still sign.",
      });
    }
  }

  return [...issues, ...(input.readWarnings ?? [])];
}

export function blocksHandover(issues: CourierIssue[]): boolean {
  return issues.some((i) => i.level === "block");
}

/** Today in South Africa, as YYYY-MM-DD. */
export function todayInJohannesburg(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(now);
}

// ─── After the handover ───────────────────────────────────────────────────

/**
 * What still follows a completed sheet, for the list, the dashboard and the
 * branch overview (null while the sheet is still open):
 * - filing: signed copies not all filed yet — the email waits for them
 * - email_problem: no address on file, the email failed, or it is still
 *   not out EMAIL_OVERDUE_MS after filing
 * - sending: the email is due or going out now
 * - emailed: the customer has their confirmation email — nothing left to do
 *
 * There is no customer confirmation any more (2026-11-18), so nothing here
 * waits on the customer: reminderSentAt / confirmedAt on older sheets are
 * history only.
 */
export type ConfirmationState = "filing" | "email_problem" | "sending" | "emailed";

/**
 * An email that should have gone this long after every copy was filed needs
 * the office: the automatic send stops at its time budget (several customers)
 * or was cut off, and otherwise only the next morning's job would send it.
 */
export const EMAIL_OVERDUE_MS = 10 * 60_000;

export function confirmationState(
  r: {
    status: string;
    filingCompletedAt: Date | string | null;
    emailStatus: string;
  },
  now: Date = new Date()
): ConfirmationState | null {
  if (!isCourierCompleted(r.status)) return null;
  if (!r.filingCompletedAt) return "filing";
  if (r.emailStatus === "FAILED" || r.emailStatus === "NO_EMAIL") return "email_problem";
  if (r.emailStatus !== "SENT") {
    const filedAt = new Date(r.filingCompletedAt).getTime();
    return now.getTime() - filedAt > EMAIL_OVERDUE_MS ? "email_problem" : "sending";
  }
  return "emailed";
}

export type CourierEmailState = "NOT_SENT" | "SENDING" | "SENT" | "FAILED" | "NO_EMAIL";

/**
 * The sheet's email state from its customers' own (each customer has its own
 * email since 2026-12-08). Sent only when every customer's went; otherwise
 * what the office must act on comes first — a failure, then a missing
 * address — before one still going out.
 */
export function rollUpEmailStatus(states: CourierEmailState[]): CourierEmailState {
  if (states.length === 0) return "NOT_SENT";
  if (states.every((s) => s === "SENT")) return "SENT";
  if (states.includes("FAILED")) return "FAILED";
  if (states.includes("NO_EMAIL")) return "NO_EMAIL";
  if (states.includes("SENDING")) return "SENDING";
  return "NOT_SENT";
}

/** The follow-ups the office has to act on — what the dashboard lists. */
export const NEEDS_OFFICE: ConfirmationState[] = ["filing", "email_problem"];
