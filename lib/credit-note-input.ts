/**
 * The rules for a credit note's details typed in by the office — whatever the
 * reader could not get off the PDF (lib/credit-note.ts): the invoice it
 * credits, the customer, its own number and date, the totals and the lines.
 * The Credits page's correction form and PUT /api/credit-notes/[id]
 * { action: "correct" } run the same code, so Save is enabled exactly when
 * the server will accept it. No imports, so it runs in the browser too.
 *
 * A field the office changes is recorded as typed in by hand
 * (CreditNote.correctedFields): a re-read of a re-saved file keeps its
 * value, and the sign-off page says it was typed.
 */

export const CREDIT_FIELDS = [
  "creditNo",
  "invoiceNo",
  "creditDate",
  "accountNo",
  "deliverToName",
  "billToName",
  "collectionRef",
  "subtotal",
  "vatAmount",
  "total",
  "lines",
] as const;
export type CreditField = (typeof CREDIT_FIELDS)[number];

export const CREDIT_FIELD_LABEL: Record<CreditField, string> = {
  creditNo: "Credit note no",
  invoiceNo: "Invoice no",
  creditDate: "Credit date",
  accountNo: "Account no",
  deliverToName: "Deliver to",
  billToName: "Invoice to",
  collectionRef: "Collection ref",
  subtotal: "Sub total",
  vatAmount: "VAT",
  total: "Total",
  lines: "Lines",
};

export function isCreditField(v: unknown): v is CreditField {
  return typeof v === "string" && (CREDIT_FIELDS as readonly string[]).includes(v);
}

export const CREDIT_TEXT_LIMITS = {
  creditNo: 40,
  invoiceNo: 40,
  accountNo: 40,
  deliverToName: 200,
  billToName: 200,
  collectionRef: 60,
  productCode: 60,
  shortName: 120,
  bin: 40,
  description: 500,
} as const;
export const MAX_CREDIT_LINES = 300;
/** Fits Decimal(12, 2). */
export const MAX_AMOUNT = 9_999_999_999;
/** Fits Decimal(12, 3). */
export const MAX_QTY = 999_999_999;

export interface CreditLineValue {
  productCode: string | null;
  shortName: string | null;
  bin: string | null;
  description: string;
  qty: number;
  unitPrice: number | null;
  discountPct: number | null;
  nett: number | null;
}

export interface CreditDetails {
  creditNo: string | null;
  invoiceNo: string | null;
  /** YYYY-MM-DD. */
  creditDate: string | null;
  accountNo: string | null;
  deliverToName: string | null;
  billToName: string | null;
  collectionRef: string | null;
  subtotal: number | null;
  vatAmount: number | null;
  total: number | null;
  lines: CreditLineValue[];
}

export type CreditDetailsResult =
  | { ok: true; value: Partial<CreditDetails> }
  | { ok: false; error: string; field?: CreditField; /** 1-based. */ line?: number };

const text = (v: unknown, max: number): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && !v.trim());

/**
 * "828", "828.00", "R 1 234,56", "1,234.56" → a number; anything else → NaN.
 * A comma with one or two digits after it is a decimal comma (a South
 * African keyboard: "12,50"); commas between groups of exactly three digits
 * are thousands ("12,000" is twelve thousand, never 12). Anything else with a
 * comma ("12,3456", "1.234,56") is refused rather than guessed.
 */
export function readAmount(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  let s = v.trim().replace(/^R\s*/i, "").replace(/[\s ]/g, "");
  if (s.includes(",")) {
    if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
    else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
    else return NaN;
  }
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

const decimals = (n: number, places: number) => Math.abs(Math.round(n * 10 ** places) - n * 10 ** places) < 1e-6;

/** A typed amount: blank → null, else a non-negative number to 2 decimals. */
function amountField(
  v: unknown,
  label: string,
  { max = MAX_AMOUNT, places = 2 }: { max?: number; places?: number } = {}
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (isBlank(v)) return { ok: true, value: null };
  const n = readAmount(v);
  if (!Number.isFinite(n) || n < 0) return { ok: false, error: `${label} must be a number` };
  if (n > max) return { ok: false, error: `${label} is too large` };
  if (!decimals(n, places)) return { ok: false, error: `${label} can have at most ${places} decimals` };
  return { ok: true, value: Math.round(n * 10 ** places) / 10 ** places };
}

/** YYYY-MM-DD (an <input type="date">) or blank. */
function dateField(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (isBlank(v)) return { ok: true, value: null };
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { ok: false, error: "Credit date must be a date" };
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return { ok: false, error: "Credit date must be a real date" };
  const year = Number(m[1]);
  if (year < 2000 || year > 2100) return { ok: false, error: "Credit date is out of range" };
  return { ok: true, value: s };
}

/**
 * Typed lines → lines to store, or the first thing wrong with them. A row
 * left completely blank is dropped (the editor always offers an empty one).
 * A row with anything typed needs a description (or a product code) and a
 * quantity above nought. Prices are optional: the figures check skips a line
 * without them.
 */
export function readCreditLines(
  input: unknown
): { ok: true; lines: CreditLineValue[] } | { ok: false; error: string; line?: number } {
  if (!Array.isArray(input)) return { ok: false, error: "Lines must be a list" };
  if (input.length > MAX_CREDIT_LINES * 2) return { ok: false, error: `At most ${MAX_CREDIT_LINES} lines` };
  const L = CREDIT_TEXT_LIMITS;
  const lines: CreditLineValue[] = [];
  for (let i = 0; i < input.length; i++) {
    const raw = (input[i] ?? {}) as Record<string, unknown>;
    const productCode = text(raw.productCode, L.productCode);
    const shortName = text(raw.shortName, L.shortName);
    const bin = text(raw.bin, L.bin);
    const description = text(raw.description, L.description);
    const typed = [raw.qty, raw.unitPrice, raw.discountPct, raw.nett].some((v) => !isBlank(v));
    if (!productCode && !description && !typed) continue;

    const line = i + 1;
    if (!description && !productCode) return { ok: false, error: `Line ${line} needs a description or a product code`, line };
    const qty = amountField(raw.qty, `Line ${line}'s quantity`, { max: MAX_QTY, places: 3 });
    if (!qty.ok) return { ...qty, line };
    if (qty.value === null || qty.value <= 0) return { ok: false, error: `Line ${line} needs a quantity above 0`, line };
    const unitPrice = amountField(raw.unitPrice, `Line ${line}'s unit price`);
    if (!unitPrice.ok) return { ...unitPrice, line };
    const discountPct = amountField(raw.discountPct, `Line ${line}'s discount`, { max: 100 });
    if (!discountPct.ok) return { ...discountPct, line };
    const nett = amountField(raw.nett, `Line ${line}'s nett`);
    if (!nett.ok) return { ...nett, line };

    lines.push({
      productCode,
      shortName,
      bin,
      description: description ?? productCode!,
      qty: qty.value,
      unitPrice: unitPrice.value,
      discountPct: discountPct.value,
      nett: nett.value,
    });
  }
  if (lines.length > MAX_CREDIT_LINES) return { ok: false, error: `At most ${MAX_CREDIT_LINES} lines` };
  return { ok: true, lines };
}

/**
 * The details as typed → the values to store. Only the keys present are
 * read, so a caller that sends fewer fields changes fewer: an absent key is
 * "unchanged", never "clear it". Blank clears a field.
 */
export function readCreditDetails(input: unknown): CreditDetailsResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Details must be an object" };
  const raw = input as Record<string, unknown>;
  const has = (k: CreditField) => Object.prototype.hasOwnProperty.call(raw, k);
  const L = CREDIT_TEXT_LIMITS;
  const out: Partial<CreditDetails> = {};

  for (const k of ["creditNo", "invoiceNo", "accountNo", "deliverToName", "billToName", "collectionRef"] as const) {
    if (has(k)) out[k] = text(raw[k], L[k]);
  }
  // Every number Signex keys on is its digits: one with none matches nothing.
  if (out.creditNo && !/\d/.test(out.creditNo)) {
    return { ok: false, error: "The credit note number needs its digits", field: "creditNo" };
  }
  if (out.invoiceNo && !/\d/.test(out.invoiceNo)) {
    return { ok: false, error: "The invoice number needs its digits", field: "invoiceNo" };
  }
  if (has("creditDate")) {
    const d = dateField(raw.creditDate);
    if (!d.ok) return { ...d, field: "creditDate" };
    out.creditDate = d.value;
  }
  for (const [k, label] of [["subtotal", "Sub total"], ["vatAmount", "VAT"], ["total", "Total"]] as const) {
    if (!has(k)) continue;
    const a = amountField(raw[k], label);
    if (!a.ok) return { ...a, field: k };
    out[k] = a.value;
  }
  if (has("lines")) {
    const lines = readCreditLines(raw.lines);
    if (!lines.ok) return { ...lines, field: "lines" };
    out.lines = lines.lines;
  }
  return { ok: true, value: out };
}

const sameLine = (a: CreditLineValue, b: CreditLineValue) =>
  a.productCode === b.productCode &&
  a.shortName === b.shortName &&
  a.bin === b.bin &&
  a.description === b.description &&
  a.qty === b.qty &&
  a.unitPrice === b.unitPrice &&
  a.discountPct === b.discountPct &&
  a.nett === b.nett;

const TEXT_FIELDS = ["creditNo", "invoiceNo", "accountNo", "deliverToName", "billToName", "collectionRef"] as const;

/** A stored line cleaned up as a typed one is, so a value read with a double space is not a change. */
function cleanStoredLine(l: CreditLineValue): CreditLineValue {
  const L = CREDIT_TEXT_LIMITS;
  const productCode = text(l.productCode, L.productCode);
  return {
    ...l,
    productCode,
    shortName: text(l.shortName, L.shortName),
    bin: text(l.bin, L.bin),
    description: text(l.description, L.description) ?? productCode ?? "",
  };
}

/**
 * The fields `next` changes from `before`, in CREDIT_FIELDS order. `before`
 * is what is stored — the reader's text as it came off the PDF — and is
 * cleaned up exactly as typed text is before comparing, so saving a value
 * untouched never marks it typed in by hand.
 */
export function changedCreditFields(before: CreditDetails, next: Partial<CreditDetails>): CreditField[] {
  return CREDIT_FIELDS.filter((k) => {
    if (!(k in next) || next[k] === undefined) return false;
    if (k === "lines") {
      const a = before.lines.map(cleanStoredLine);
      const b = next.lines!;
      return a.length !== b.length || a.some((l, i) => !sameLine(l, b[i]));
    }
    if ((TEXT_FIELDS as readonly string[]).includes(k)) {
      const f = k as (typeof TEXT_FIELDS)[number];
      return text(before[f], CREDIT_TEXT_LIMITS[f]) !== next[f];
    }
    return before[k] !== next[k];
  });
}

/**
 * What a correction or a sign-off is conditional on: the last read and the
 * last correction. Neither moves when a note is merely re-checked (the
 * folder look does that every minute), so an open form is not refused for it.
 */
export function creditNoteVersion(readAt: string | Date | null, correctedAt: string | Date | null): string {
  const iso = (d: string | Date | null) => (d === null ? "" : typeof d === "string" ? new Date(d).toISOString() : d.toISOString());
  return `${iso(readAt)}|${iso(correctedAt)}`;
}

/**
 * "Invoice no and Lines — by Alice; VAT — by Bob": each typed field under the
 * person who typed it (CreditNote.correctedFieldBy). A field with no typist
 * recorded falls back to `by` (the last corrector).
 */
export function describeTypedByHand(
  fields: readonly string[],
  byField: Record<string, unknown> | null | undefined,
  by: string | null
): string {
  const groups = new Map<string, CreditField[]>();
  for (const f of fields.filter(isCreditField)) {
    const named = byField?.[f];
    const who = typeof named === "string" && named ? named : (by ?? "");
    groups.set(who, [...(groups.get(who) ?? []), f]);
  }
  return [...groups].map(([who, fs]) => `${describeCreditFields(fs)}${who ? ` — by ${who}` : ""}`).join("; ");
}

/** "Invoice no, Deliver to and Lines". */
export function describeCreditFields(fields: readonly string[]): string {
  const labels = fields.filter(isCreditField).map((f) => CREDIT_FIELD_LABEL[f]);
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
