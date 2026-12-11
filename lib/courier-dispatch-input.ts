/**
 * courier-dispatch-input.ts
 * The rules for a manual courier dispatch's form (Courier → New courier
 * dispatch), shared by the screen and POST /api/courier/dispatch so Create is
 * enabled exactly when the server would accept it.
 *
 * A dispatch is what an imported courier trip sheet is: invoice rows, each
 * with its customer, waybill and parcels (user decision 2026-12-11: waybill
 * and NOP per invoice, several customers allowed). Imports only
 * lib/courier-sheet.ts (browser-safe), for the customer key.
 */
import { companyKey } from "./courier-sheet";

export const DISPATCH_LIMITS = {
  invoices: 200,
  invoiceNo: 80,
  customerName: 120,
  waybillNo: 40,
  parcels: 999,
} as const;

export interface DispatchLineInput {
  /** As the invoice folder names it (the picker's invoiceNo). */
  invoiceNo: string;
  customerName: string;
  waybillNo: string;
  /** Blank = packed with another invoice's parcels, as on an imported sheet. */
  parcels: number | null;
}

export interface DispatchInput {
  courierCompanyId: string;
  lines: DispatchLineInput[];
}

/** A row's problem, by its position in `lines` (null = the whole form). */
export interface DispatchProblem {
  line: number | null;
  field?: "invoiceNo" | "customerName" | "waybillNo" | "parcels" | "courierCompanyId";
  message: string;
}

const tidy = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** A parcel count as typed: "" is blank, anything else a whole number. */
function readParcels(v: unknown): number | null | "bad" {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(tidy(v));
  if (!Number.isInteger(n) || n < 0 || n > DISPATCH_LIMITS.parcels) return "bad";
  return n === 0 ? null : n;
}

/**
 * The form as sent, cleaned up, with every reason it cannot be created. The
 * invoice numbers are compared by the caller's `keyOf` (the scope's
 * normalized number on the server; the picker's key in the browser) so two
 * copies of one invoice are refused.
 */
export function readDispatchInput(
  body: unknown,
  keyOf: (invoiceNo: string) => string
): { input: DispatchInput; problems: DispatchProblem[] } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const rawLines = Array.isArray(b.lines) ? b.lines : [];
  const problems: DispatchProblem[] = [];

  const courierCompanyId = tidy(b.courierCompanyId);
  if (!courierCompanyId) problems.push({ line: null, field: "courierCompanyId", message: "Choose the courier company." });

  if (rawLines.length === 0) problems.push({ line: null, message: "Add the invoices going with the courier." });
  if (rawLines.length > DISPATCH_LIMITS.invoices) {
    problems.push({ line: null, message: `A dispatch holds at most ${DISPATCH_LIMITS.invoices} invoices.` });
  }

  const seen = new Map<string, number>();
  const lines: DispatchLineInput[] = rawLines.slice(0, DISPATCH_LIMITS.invoices).map((raw, i) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const invoiceNo = tidy(r.invoiceNo);
    const customerName = tidy(r.customerName);
    const waybillNo = tidy(r.waybillNo).toUpperCase();
    const parcels = readParcels(r.parcels);

    if (!invoiceNo || invoiceNo.length > DISPATCH_LIMITS.invoiceNo) {
      problems.push({ line: i, field: "invoiceNo", message: "Invoice number missing." });
    } else {
      const key = keyOf(invoiceNo);
      if (!key) problems.push({ line: i, field: "invoiceNo", message: `${invoiceNo} has no invoice number Signex can read.` });
      else if (seen.has(key)) problems.push({ line: i, field: "invoiceNo", message: `${invoiceNo} is listed twice.` });
      else seen.set(key, i);
    }
    if (!customerName || !companyKey(customerName)) {
      problems.push({ line: i, field: "customerName", message: `Enter the customer for ${invoiceNo || "this invoice"}.` });
    } else if (customerName.length > DISPATCH_LIMITS.customerName) {
      problems.push({ line: i, field: "customerName", message: "Customer name is too long." });
    }
    if (!waybillNo) {
      problems.push({ line: i, field: "waybillNo", message: `Enter the waybill for ${invoiceNo || "this invoice"}.` });
    } else if (waybillNo.length > DISPATCH_LIMITS.waybillNo) {
      problems.push({ line: i, field: "waybillNo", message: "Waybill number is too long." });
    }
    if (parcels === "bad") {
      problems.push({ line: i, field: "parcels", message: `Parcels is a whole number from 0 to ${DISPATCH_LIMITS.parcels}.` });
    }
    return { invoiceNo, customerName, waybillNo, parcels: parcels === "bad" ? null : parcels };
  });

  // The courier signs for "N parcels": at least one row has to say how many.
  if (lines.length > 0 && !lines.some((l) => (l.parcels ?? 0) > 0) && !problems.some((p) => p.field === "parcels")) {
    problems.push({ line: null, field: "parcels", message: "Enter how many parcels go — on at least one invoice." });
  }

  return { input: { courierCompanyId, lines }, problems };
}

/** Customers in order of first appearance, keyed as an imported sheet keys them. */
export function dispatchCustomers(lines: Pick<DispatchLineInput, "customerName">[]): { key: string; name: string }[] {
  const byKey = new Map<string, string>();
  for (const l of lines) {
    const key = companyKey(l.customerName);
    if (key && !byKey.has(key)) byKey.set(key, l.customerName);
  }
  return [...byKey].map(([key, name]) => ({ key, name }));
}

/** The sheet's totals, as the import totals a sheet: distinct waybills in order, every counted row's parcels. */
export function dispatchTotals(lines: Pick<DispatchLineInput, "waybillNo" | "parcels">[]): {
  waybills: string[];
  parcels: number | null;
} {
  const counted = lines.filter((l) => l.parcels !== null);
  return {
    waybills: [...new Set(lines.map((l) => l.waybillNo).filter(Boolean))],
    parcels: counted.length ? counted.reduce((sum, l) => sum + l.parcels!, 0) : null,
  };
}
