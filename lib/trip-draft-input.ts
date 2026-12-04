/**
 * trip-draft-input.ts
 * The rules for what a draft manual trip may hold, read from a request body.
 *
 * No imports, so the builder (components/admin/trip-builder/) and the route
 * (PUT /api/trip-drafts/[id]) apply the same rules. Shape only: whether an
 * invoice is free, and whether the driver and vehicle are this scope's, is
 * the server's to decide (lib/trip-draft.ts).
 *
 * Collections (session 8) are entered here, not read off an office sheet:
 * against an invoice (always a credit return, its lines the invoice's own) or
 * custom (typed items, any collection type). They deploy as DATA collections.
 */

export const DRAFT_LIMITS = {
  stops: 200,
  deliveriesPerStop: 50,
  customerName: 200,
  invoiceNo: 100,
  filename: 255,
  nop: 9999,
  collectionsPerStop: 20,
  linesPerCollection: 100,
  lineQty: 99999,
  description: 300,
  itemCode: 60,
  uom: 20,
  notes: 1000,
  reasonNote: 200,
} as const;

/**
 * What can be collected, as the office says it. Each maps to the
 * CollectionType / UpliftSubtype the deploy stores, and to the COLLECTTYPE
 * text a sheet would carry (`sheetText`, read back by parseCollectionTyping),
 * so a manual collection deploys exactly as that sheet row would.
 */
export const COLLECT_KINDS = [
  { value: "CREDIT_RETURN", label: "Credit return", sheetText: "Credit Return" },
  { value: "EQUIPMENT_OR_CRATES", label: "Crates / equipment", sheetText: "Crates" },
  { value: "COMPANY_PARCEL", label: "Parcel", sheetText: "Parcel" },
  { value: "DOCUMENTS", label: "Documents", sheetText: "Documents" },
  { value: "SPECIAL_REQUEST", label: "Special request", sheetText: "Special" },
] as const;

export type CollectKind = (typeof COLLECT_KINDS)[number]["value"];

const KIND_VALUES = new Set<string>(COLLECT_KINDS.map((k) => k.value));

export const collectKindLabel = (k: CollectKind): string => COLLECT_KINDS.find((x) => x.value === k)?.label ?? k;
export const collectKindSheetText = (k: CollectKind): string => COLLECT_KINDS.find((x) => x.value === k)?.sheetText ?? "";

/** Why goods go back against an invoice. "Other" needs a note. */
export const RETURN_REASONS = ["Damaged", "Wrong item", "Not ordered", "Overstock", "Expired", "Faulty", "Other"] as const;
export type ReturnReason = (typeof RETURN_REASONS)[number];

/**
 * The reason as each line's printed Reason carries it: "Damaged — box
 * crushed". One collection, one reason (user decision 2026-12-01), so the
 * receipt, the Collections tab and the CSV show it unchanged.
 */
export function returnReasonText(reason: string | null, note: string | null): string | null {
  const r = (reason ?? "").trim();
  const n = (note ?? "").trim();
  if (!r && !n) return null;
  if (!r) return n;
  if (!n) return r;
  return `${r} — ${n}`;
}

export interface DraftCollectionLineInput {
  /**
   * Against an invoice: the invoice line it was booked from, as numbered when
   * it was booked. Only a hint for which of two identical lines it sits on —
   * never an InvoiceLine id (those rows are recreated on every read), and the
   * cap still matches by code and description.
   */
  lineNo?: number | null;
  itemCode: string | null;
  /** The invoice line's short name (against an invoice); null when typed. */
  shortName: string | null;
  description: string;
  qty: number;
  uom: string | null;
}

export interface DraftCollectionInput {
  /** Issued by the server ({tripNumber}-C{n}); null for one added since the last save. */
  collectionNo: string | null;
  /** The invoice collected against (its number as the file names it); null for a custom collection. */
  invoiceNo: string | null;
  /** Always CREDIT_RETURN against an invoice. */
  kind: CollectKind;
  reason: ReturnReason | null;
  reasonNote: string | null;
  notes: string | null;
  /** Parcels to collect — the collection's expected count, as NOP on a sheet's collection row. */
  nop: number;
  lines: DraftCollectionLineInput[];
}

export interface DraftDeliveryInput {
  invoiceNo: string;
  pdfFilename: string;
  nop: number;
}

export interface DraftStopInput {
  customerName: string;
  deliveries: DraftDeliveryInput[];
  collections: DraftCollectionInput[];
}

export interface DraftInput {
  /** YYYY-MM-DD. */
  tripDate: string;
  driverId: string | null;
  vehicleId: string | null;
  stops: DraftStopInput[];
  /**
   * A stop arrived with no `collections` key at all: a builder from before
   * collections. The server refuses its save while the draft has any, rather
   * than read the omission as "remove them".
   */
  collectionsOmitted?: boolean;
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day as YYYY-MM-DD, or null. */
export function readIsoDay(raw: unknown): string | null {
  const m = ISO_DAY.exec(String(raw ?? "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return m[0];
}

/** NOP as the Excel route reads it: a whole number, blank or nonsense = 0. */
export function readNop(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), DRAFT_LIMITS.nop);
}

const optionalId = (raw: unknown): string | null => {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v && v.length <= 64 ? v : null;
};

/** Trimmed text, null when blank; false when over `max`. */
const optionalText = (raw: unknown, max: number): string | null | false => {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  return v.length > max ? false : v;
};

/** A whole quantity to collect, 1 or more; null for anything else. */
export function readLineQty(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isInteger(n) || n < 1 || n > DRAFT_LIMITS.lineQty) return null;
  return n;
}

/** One collection as the builder or the live-trip edit sends it. `where` names it in an error. */
export function readCollection(raw: unknown, where: string): { ok: true; value: DraftCollectionInput } | { ok: false; error: string } {
  const c = (raw ?? {}) as Record<string, unknown>;
  const collectionNo = optionalText(c.collectionNo, 100);
  const invoiceNo = optionalText(c.invoiceNo, DRAFT_LIMITS.invoiceNo);
  if (invoiceNo === false) return { ok: false, error: `${where}: the invoice number is too long.` };

  const kindRaw = String(c.kind ?? "").trim();
  if (!KIND_VALUES.has(kindRaw)) return { ok: false, error: `${where}: choose what is being collected.` };
  // Against an invoice it is a credit return — what "against an invoice" means here.
  const kind = (invoiceNo ? "CREDIT_RETURN" : kindRaw) as CollectKind;

  const reasonRaw = String(c.reason ?? "").trim();
  const reason = (RETURN_REASONS as readonly string[]).includes(reasonRaw) ? (reasonRaw as ReturnReason) : null;
  const reasonNote = optionalText(c.reasonNote, DRAFT_LIMITS.reasonNote);
  if (reasonNote === false) return { ok: false, error: `${where}: the reason note is too long.` };
  const notes = optionalText(c.notes, DRAFT_LIMITS.notes);
  if (notes === false) return { ok: false, error: `${where}: the notes are too long.` };

  const rawLines = Array.isArray(c.lines) ? c.lines : [];
  if (rawLines.length > DRAFT_LIMITS.linesPerCollection) {
    return { ok: false, error: `${where}: up to ${DRAFT_LIMITS.linesPerCollection} lines per collection.` };
  }
  const lines: DraftCollectionLineInput[] = [];
  for (const [j, rawLine] of rawLines.entries()) {
    const l = (rawLine ?? {}) as Record<string, unknown>;
    const description = String(l.description ?? "").trim();
    if (!description) return { ok: false, error: `${where}, line ${j + 1}: describe the item.` };
    if (description.length > DRAFT_LIMITS.description) {
      return { ok: false, error: `${where}, line ${j + 1}: the description is too long.` };
    }
    const itemCode = optionalText(l.itemCode, DRAFT_LIMITS.itemCode);
    const shortName = optionalText(l.shortName, DRAFT_LIMITS.description);
    const uom = optionalText(l.uom, DRAFT_LIMITS.uom);
    if (itemCode === false || shortName === false || uom === false) {
      return { ok: false, error: `${where}, line ${j + 1}: a field is too long.` };
    }
    const qty = readLineQty(l.qty);
    if (qty === null) {
      return { ok: false, error: `${where}, line ${j + 1}: the quantity must be a whole number, 1 or more.` };
    }
    const lineNo = Number.isInteger(l.lineNo) && (l.lineNo as number) > 0 && (l.lineNo as number) <= 10000 ? (l.lineNo as number) : null;
    lines.push({ ...(lineNo ? { lineNo } : {}), itemCode, shortName, description, qty, uom });
  }

  return {
    ok: true,
    value: {
      collectionNo: collectionNo || null,
      invoiceNo,
      kind,
      // Only a credit return has a return reason.
      reason: kind === "CREDIT_RETURN" ? reason : null,
      reasonNote: kind === "CREDIT_RETURN" ? reasonNote : null,
      notes,
      nop: readNop(c.nop),
      lines,
    },
  };
}

/**
 * Read a draft from a request body. Customer names are trimmed (a blank one
 * is allowed while building; a deploy needs one), and stops with nothing on
 * them are kept — an empty visit is what the dispatcher adds invoices to.
 */
export function readDraftInput(body: unknown): { ok: true; value: DraftInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;

  const tripDate = readIsoDay(b.tripDate);
  if (!tripDate) return { ok: false, error: "Choose the trip's date." };

  if (!Array.isArray(b.stops)) return { ok: false, error: "The trip's stops are missing." };
  if (b.stops.length > DRAFT_LIMITS.stops) {
    return { ok: false, error: `A trip can have up to ${DRAFT_LIMITS.stops} stops.` };
  }

  const stops: DraftStopInput[] = [];
  const seen = new Set<string>();
  let collectionsOmitted = false;
  for (const [i, rawStop] of b.stops.entries()) {
    const s = (rawStop ?? {}) as Record<string, unknown>;
    if (!("collections" in s)) collectionsOmitted = true;
    const customerName = String(s.customerName ?? "").trim();
    if (customerName.length > DRAFT_LIMITS.customerName) {
      return { ok: false, error: `Stop ${i + 1}: the customer name is too long.` };
    }
    const rawDeliveries = Array.isArray(s.deliveries) ? s.deliveries : [];
    if (rawDeliveries.length > DRAFT_LIMITS.deliveriesPerStop) {
      return { ok: false, error: `Stop ${i + 1}: up to ${DRAFT_LIMITS.deliveriesPerStop} invoices per stop.` };
    }
    const rawCollections = Array.isArray(s.collections) ? s.collections : [];
    if (rawCollections.length > DRAFT_LIMITS.collectionsPerStop) {
      return { ok: false, error: `Stop ${i + 1}: up to ${DRAFT_LIMITS.collectionsPerStop} collections per stop.` };
    }
    const deliveries: DraftDeliveryInput[] = [];
    for (const rawDelivery of rawDeliveries) {
      const d = (rawDelivery ?? {}) as Record<string, unknown>;
      const invoiceNo = String(d.invoiceNo ?? "").trim();
      const pdfFilename = String(d.pdfFilename ?? "").trim();
      if (!invoiceNo || invoiceNo.length > DRAFT_LIMITS.invoiceNo) {
        return { ok: false, error: `Stop ${i + 1}: an invoice has no number.` };
      }
      if (!pdfFilename || pdfFilename.length > DRAFT_LIMITS.filename || /[\\/]/.test(pdfFilename)) {
        return { ok: false, error: `Stop ${i + 1}: invoice ${invoiceNo} has no PDF.` };
      }
      // By filename here; the server checks by normalized number too.
      const fileKey = pdfFilename.toLowerCase();
      if (seen.has(fileKey)) return { ok: false, error: `Invoice ${invoiceNo} is on this trip twice.` };
      seen.add(fileKey);
      deliveries.push({ invoiceNo, pdfFilename, nop: readNop(d.nop) });
    }
    const collections: DraftCollectionInput[] = [];
    for (const [k, rawCollection] of rawCollections.entries()) {
      const read = readCollection(rawCollection, `Stop ${i + 1}, collection ${k + 1}`);
      if (!read.ok) return read;
      collections.push(read.value);
    }
    stops.push({ customerName, deliveries, collections });
  }

  // One collection per invoice on a trip: its lines are booked together, so
  // two would only split one return in two. By the number as typed here; the
  // server checks the normalized number too.
  const seenInvoice = new Set<string>();
  for (const s of stops) {
    for (const c of s.collections) {
      if (!c.invoiceNo) continue;
      const k = c.invoiceNo.toUpperCase();
      if (seenInvoice.has(k)) {
        return { ok: false, error: `Invoice ${c.invoiceNo} already has a collection on this trip — add the lines to that one.` };
      }
      seenInvoice.add(k);
    }
  }

  return {
    ok: true,
    value: {
      tripDate,
      driverId: optionalId(b.driverId),
      vehicleId: optionalId(b.vehicleId),
      stops,
      ...(collectionsOmitted ? { collectionsOmitted: true } : {}),
    },
  };
}

/**
 * What still stands between a draft and its preview, in words — the
 * builder's checklist and the preview route's refusal. A manual trip needs a
 * driver, a vehicle chosen on purpose, and at least one invoice or
 * collection; every stop with either needs a customer; every collection needs
 * something to collect (and a credit return against an invoice its reason, a
 * special request its notes).
 */
export function draftReadiness(d: DraftInput): string[] {
  return draftIssues(d).map((i) => i.text);
}

/**
 * One thing still to finish, and where: the builder links each to its field
 * (the driver / vehicle select, or a stop it opens) and badges the stop with
 * `badge` while it is collapsed. `collection` is the collection's index on
 * that stop, for a problem that belongs to one collection.
 */
export interface DraftIssue {
  text: string;
  target: "driver" | "vehicle" | "stops" | { stop: number; collection?: number };
  badge?: string;
}

export function draftIssues(d: DraftInput): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!d.driverId) issues.push({ text: "Choose a driver.", target: "driver" });
  if (!d.vehicleId) issues.push({ text: "Choose the vehicle.", target: "vehicle" });
  const jobs = d.stops.reduce((n, s) => n + s.deliveries.length + s.collections.length, 0);
  if (jobs === 0) issues.push({ text: "Add at least one invoice or collection.", target: "stops" });
  d.stops.forEach((s, i) => {
    if ((s.deliveries.length > 0 || s.collections.length > 0) && !s.customerName) {
      issues.push({ text: `Stop ${i + 1} needs a customer.`, target: { stop: i }, badge: "Needs customer" });
    }
    s.collections.forEach((c, k) => {
      const name = c.invoiceNo ? `Stop ${i + 1}: the collection against ${c.invoiceNo}` : `Stop ${i + 1}, collection ${k + 1}`;
      const target = { stop: i, collection: k };
      for (const issue of collectionIssues(c, name)) issues.push({ ...issue, target });
    });
  });
  return issues;
}

/**
 * What one collection still needs, named `name` in the text: something to
 * collect, a return reason against an invoice ("Other" spelled out), notes on
 * a special request. Shared by the builder and the live-trip edit.
 */
export function collectionIssues(c: DraftCollectionInput, name: string): { text: string; badge: string }[] {
  const issues: { text: string; badge: string }[] = [];
  if (c.lines.length === 0) {
    issues.push(
      c.invoiceNo
        ? { text: `${name} has no lines chosen.`, badge: "No lines chosen" }
        : { text: `${name} has no items.`, badge: "No items" }
    );
  }
  if (c.kind === "CREDIT_RETURN" && c.invoiceNo && !c.reason) {
    issues.push({ text: `${name} needs a return reason.`, badge: "Needs return reason" });
  }
  if (c.reason === "Other" && !c.reasonNote) {
    issues.push({ text: `${name}: say what the other reason is.`, badge: "Needs reason detail" });
  }
  if (c.kind === "SPECIAL_REQUEST" && !c.notes) {
    issues.push({ text: `${name}: a special request needs notes.`, badge: "Needs notes" });
  }
  return issues;
}
