/**
 * Correcting an invoice's header by hand — its date, customer, Deliver to and
 * Invoice to — for a scan nobody could read, or a PDF whose header was read
 * wrong. One invoice (PATCH /api/invoice-records/[id]) or many at once (the
 * Invoices tab's bulk edit, POST /api/invoice-records/bulk) — the same code.
 *
 *   • A corrected date, Deliver to or Invoice to (the fields read off the PDF)
 *     marks the header MANUAL, so a background read finishing later never
 *     overwrites what a person decided (fillInvoiceHeaders writes only while
 *     headerSource is null).
 *   • The customer is the trip sheet's, so a later sheet naming it
 *     differently still wins, as before.
 *   • With `expected` (what the editor showed), each changed field is written
 *     only if it still holds that value — compare-and-set in the update
 *     itself. A read, a sheet or a colleague that moved it meanwhile answers
 *     `changed`, never an overwrite. The single-invoice form sends none and
 *     writes as it always has.
 *   • Stored names are compared cleaned up as typed ones are (spaces
 *     collapsed): a trip sheet's "ACME  TRADING" is not a change from
 *     "ACME TRADING", and never fails the compare-and-set.
 *   • `confirmRead` (the single-invoice form, a bulk row ticked "right as
 *     shown"): sending a date, Deliver to or Invoice to marks the header
 *     MANUAL whether or not it changed — the person stood behind it, so a read
 *     finishing later must not replace it. Those fields are conditional too
 *     (on what was stored, and on the header source): a read landing in
 *     between answers `changed`, never a confirmation silently lost.
 */

import { Prisma } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { parseInvoiceDate } from "./invoice-header";
import { customerMismatch } from "./invoice-registry";
import { logAudit } from "./audit";
import { MAX_BULK_ROWS, type BulkRowResult, type BulkValues } from "./bulk-edit";

export const INVOICE_HEADER_FIELDS = ["invoiceDate", "customerName", "deliverToName", "billToName"] as const;
export type InvoiceHeaderField = (typeof INVOICE_HEADER_FIELDS)[number];
/** The fields read off the PDF: correcting one marks the header MANUAL. */
const READ_FIELDS: InvoiceHeaderField[] = ["invoiceDate", "deliverToName", "billToName"];
const NAME_MAX = 200;

interface HeaderValues {
  invoiceDate: Date | null;
  customerName: string | null;
  deliverToName: string | null;
  billToName: string | null;
}

const SELECT = {
  id: true,
  invoiceNo: true,
  invoiceDate: true,
  customerName: true,
  deliverToName: true,
  billToName: true,
  headerSource: true,
  headerError: true,
  pdfFilename: true,
  isStub: true,
} as const;
type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof SELECT }>;

const name = (v: unknown): string | null => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  return s || null;
};
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const same = (a: Date | string | null, b: Date | string | null) =>
  (a instanceof Date ? day(a) : a) === (b instanceof Date ? day(b) : b);
/** A stored value cleaned up as a typed one is, for comparing. */
const clean = (v: Date | string | null) => (v instanceof Date || v === null ? v : name(v));

/** Typed values → stored values, or what is wrong. Only the keys present are read. */
function readValues(
  input: Record<string, unknown>
): { ok: true; values: Partial<HeaderValues> } | { ok: false; error: string; field: InvoiceHeaderField } {
  const out: Partial<HeaderValues> = {};
  if (input.invoiceDate !== undefined) {
    const raw = input.invoiceDate === null ? "" : String(input.invoiceDate).trim();
    if (!raw) out.invoiceDate = null;
    else {
      const parsed = parseInvoiceDate(raw);
      if (!parsed) return { ok: false, error: "Invoice date must be a real date, e.g. 2026-10-14", field: "invoiceDate" };
      out.invoiceDate = parsed;
    }
  }
  for (const k of ["customerName", "deliverToName", "billToName"] as const) {
    if (input[k] !== undefined) out[k] = name(input[k]);
  }
  return { ok: true, values: out };
}

export type InvoiceCorrectionResult =
  | { outcome: "saved" | "unchanged"; invoice: InvoiceRow; changed: InvoiceHeaderField[] }
  | { outcome: "not_found" }
  | { outcome: "changed"; invoice: InvoiceRow }
  | { outcome: "invalid"; error: string; field?: InvoiceHeaderField };

export async function correctInvoiceHeader(
  tenantId: string,
  id: string,
  input: { values: unknown; expected?: unknown },
  by: string,
  { confirmRead = false }: { confirmRead?: boolean } = {}
): Promise<InvoiceCorrectionResult> {
  const raw = input.values && typeof input.values === "object" && !Array.isArray(input.values) ? (input.values as Record<string, unknown>) : null;
  if (!raw) return { outcome: "invalid", error: "Nothing to change" };
  const parsed = readValues(raw);
  if (!parsed.ok) return { outcome: "invalid", error: parsed.error, field: parsed.field };

  const db = scopedPrisma(tenantId);
  const existing = await db.invoice.findFirst({ where: { id }, select: SELECT });
  if (!existing) return { outcome: "not_found" };

  const next = parsed.values;
  const changed = INVOICE_HEADER_FIELDS.filter((k) => k in next && !same(clean(existing[k]), next[k] ?? null));
  // The read fields a person stands behind as sent, changed or not.
  const confirmed =
    confirmRead && existing.headerSource !== "MANUAL" ? READ_FIELDS.filter((k) => k in next && !changed.includes(k)) : [];
  const marksManual = confirmed.length > 0 || changed.some((k) => READ_FIELDS.includes(k));
  if (changed.length === 0 && confirmed.length === 0) return { outcome: "unchanged", invoice: existing, changed: [] };

  // Every field written or confirmed is conditional on what is stored now
  // (the stored value as it is, not the cleaned one, or a name with a double
  // space would never match) — and, with `expected`, on what the editor showed.
  const checked = INVOICE_HEADER_FIELDS.filter((k) => changed.includes(k) || confirmed.includes(k));
  const where: Prisma.InvoiceWhereInput = { id };
  if (input.expected !== undefined) {
    const exp = input.expected && typeof input.expected === "object" ? (input.expected as Record<string, unknown>) : {};
    const shown = readValues(Object.fromEntries(checked.map((k) => [k, exp[k] ?? ""])));
    if (!shown.ok) return { outcome: "changed", invoice: existing };
    for (const k of checked) {
      if (!same(clean(existing[k]), shown.values[k] ?? null)) return { outcome: "changed", invoice: existing };
    }
  }
  for (const k of checked) (where as Record<string, unknown>)[k] = existing[k];
  // A read finishing in between moves the source: that loses too.
  if (marksManual) where.headerSource = existing.headerSource;

  const data: Prisma.InvoiceUpdateManyMutationInput = {};
  for (const k of changed) (data as Record<string, unknown>)[k] = next[k] ?? null;
  if (marksManual) data.headerSource = "MANUAL";

  const res = await db.invoice.updateMany({ where, data });
  const now = await db.invoice.findFirst({ where: { id }, select: SELECT });
  if (!now) return { outcome: "not_found" };
  if (res.count === 0) return { outcome: "changed", invoice: now };
  if (changed.length === 0) return { outcome: "saved", invoice: now, changed: [] };

  const show = (v: Date | string | null) => (v instanceof Date ? day(v) : v) ?? "";
  const label: Record<InvoiceHeaderField, string> = {
    invoiceDate: "date",
    customerName: "customer",
    deliverToName: "deliver to",
    billToName: "invoice to",
  };
  await logAudit({
    action: "STATUS_CHANGE",
    entity: "invoice",
    entityId: id,
    userName: by,
    details: `Invoice ${existing.invoiceNo} corrected by hand: ${changed
      .map((k) => `${label[k]} "${show(existing[k])}" → "${show(now[k])}"`)
      .join("; ")}`,
    tenantId,
  });
  return { outcome: "saved", invoice: now, changed };
}

// ─── Many at once ──────────────────────────────────────────────────────────

function bulkValuesOf(inv: InvoiceRow): BulkValues {
  return {
    invoiceDate: day(inv.invoiceDate) ?? "",
    customerName: inv.customerName ?? "",
    deliverToName: inv.deliverToName ?? "",
    billToName: inv.billToName ?? "",
  };
}

export interface InvoiceBulkRow {
  id: string;
  invoiceNo: string;
  pdfFilename: string | null;
  isStub: boolean;
  /** Why it is worth a look: what the read said, or that the names disagree. */
  note: string | null;
  values: BulkValues;
}

function noteOf(inv: InvoiceRow): string | null {
  if (inv.headerSource === "MANUAL") return null;
  if (!inv.headerSource && inv.headerError) return `Not read: ${inv.headerError}`;
  if (customerMismatch(inv.customerName, inv.deliverToName, inv.billToName)) {
    return `The PDF names ${inv.deliverToName ?? inv.billToName}, the trip sheet ${inv.customerName}`;
  }
  if (inv.headerSource && !inv.invoiceDate) return "No date was read";
  if (!inv.headerSource) return "Not read from the PDF yet";
  return null;
}

/** The rows for the bulk grid, in the order asked for. */
export async function invoiceBulkRows(tenantId: string, ids: string[]): Promise<InvoiceBulkRow[]> {
  const db = scopedPrisma(tenantId);
  const rows = await db.invoice.findMany({ where: { id: { in: ids.slice(0, MAX_BULK_ROWS) } }, select: SELECT });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is InvoiceRow => !!r)
    .map((r) => ({ id: r.id, invoiceNo: r.invoiceNo, pdfFilename: r.pdfFilename, isStub: r.isStub, note: noteOf(r), values: bulkValuesOf(r) }));
}

/** Each row through correctInvoiceHeader, conditional on what the grid showed. */
export async function bulkCorrectInvoices(
  tenantId: string,
  edits: { id: unknown; original: unknown; changes: unknown; confirm?: unknown }[],
  by: string
): Promise<BulkRowResult[]> {
  const results: BulkRowResult[] = [];
  const allowed = new Set<string>(INVOICE_HEADER_FIELDS);
  for (const edit of edits.slice(0, MAX_BULK_ROWS)) {
    const id = typeof edit.id === "string" ? edit.id : "";
    if (!id) continue;
    const pick = (v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => allowed.has(k)))
        : {};
    const original = pick(edit.original);
    // "Right as shown": the read fields as the grid holds them are confirmed,
    // so the invoice leaves the misread list even with nothing to change.
    const confirm = edit.confirm === true;
    const values = confirm
      ? { ...Object.fromEntries(READ_FIELDS.filter((k) => k in original).map((k) => [k, original[k]])), ...pick(edit.changes) }
      : pick(edit.changes);
    const r = await correctInvoiceHeader(tenantId, id, { values, expected: original }, by, { confirmRead: confirm });
    switch (r.outcome) {
      case "saved":
      case "unchanged":
        results.push({ id, outcome: r.outcome, values: bulkValuesOf(r.invoice) });
        break;
      case "changed":
        results.push({
          id,
          outcome: "changed",
          error: "Changed meanwhile (a read, a trip sheet or someone else) — check what it says now",
          values: bulkValuesOf(r.invoice),
        });
        break;
      case "invalid":
        results.push({ id, outcome: "invalid", error: r.error, field: r.field });
        break;
      case "not_found":
        results.push({ id, outcome: "not_found", error: "Invoice not found" });
        break;
    }
  }
  return results;
}
