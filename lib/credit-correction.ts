/**
 * The office types in what the reader could not get off a credit note's PDF
 * (lib/credit-note.ts): the invoice it credits, the customer, its number and
 * date, its totals and lines — or puts right what it misread.
 *
 *   • Live notes only (RECEIVED / NEEDS_REVIEW). A signed note is a record;
 *     a rejected one is out of the queue.
 *   • Conditional on the version the form opened on (the last read and the
 *     last correction, creditNoteVersion): a re-read or a colleague's save
 *     since answers NOTE_CHANGED with the note as it is now, never a silent
 *     overwrite. The routine re-check does not move the version.
 *   • Only the fields that differ are written, and they are recorded as typed
 *     in by hand (correctedFields): a re-read of a re-saved file keeps them,
 *     and the sign-off page says they were typed.
 *   • A credit number is claimed exactly as the reader's is (creditNoClaim,
 *     unique per scope while live): a number another live note holds is
 *     refused (DUPLICATE), never turned into a rejection of either.
 *   • A note that could not be read at all becomes a note typed in by hand
 *     (readError cleared, readSource MANUAL), and is checked like any other.
 *   • Then the note is checked again (reassessCreditNote): the invoice is
 *     linked by its new number, the figures re-checked, the warnings redone.
 */

import { Prisma, type CreditNoteStatus } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { invoiceDeliveries, reassessCreditNote } from "./credit-intake";
import { MAX_BULK_ROWS, type BulkRowResult, type BulkValues } from "./bulk-edit";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo, normalizedInvoiceNoOrNull } from "./invoice-number";
import {
  CREDIT_FIELDS,
  changedCreditFields,
  creditNoteVersion,
  isCreditField,
  readCreditDetails,
  type CreditDetails,
  type CreditField,
} from "./credit-note-input";
import { logAudit } from "./audit";

const LIVE: CreditNoteStatus[] = ["RECEIVED", "NEEDS_REVIEW"];

export type CorrectionResult =
  /** `confirmed`: nothing changed, but a note whose PDF could not be read was confirmed as it stands. */
  | { outcome: "saved"; changed: CreditField[]; confirmed?: boolean }
  | { outcome: "not_found" | "closed" | "changed" }
  | { outcome: "invalid"; error: string; field?: CreditField; line?: number }
  | { outcome: "duplicate"; creditNo: string; heldBy: { id: string; sourceFilename: string } };

const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));

/** The note's correctable details as the form shows them. */
export function creditDetailsOf(note: {
  creditNo: string | null;
  invoiceNo: string | null;
  creditDate: Date | null;
  accountNo: string | null;
  deliverToName: string | null;
  billToName: string | null;
  collectionRef: string | null;
  subtotal: Prisma.Decimal | null;
  vatAmount: Prisma.Decimal | null;
  total: Prisma.Decimal | null;
  lines: {
    productCode: string | null;
    shortName: string | null;
    bin: string | null;
    description: string;
    qty: Prisma.Decimal;
    unitPrice: Prisma.Decimal | null;
    discountPct: Prisma.Decimal | null;
    nett: Prisma.Decimal | null;
  }[];
}): CreditDetails {
  return {
    creditNo: note.creditNo,
    invoiceNo: note.invoiceNo,
    creditDate: note.creditDate ? note.creditDate.toISOString().slice(0, 10) : null,
    accountNo: note.accountNo,
    deliverToName: note.deliverToName,
    billToName: note.billToName,
    collectionRef: note.collectionRef,
    subtotal: num(note.subtotal),
    vatAmount: num(note.vatAmount),
    total: num(note.total),
    lines: note.lines.map((l) => ({
      productCode: l.productCode,
      shortName: l.shortName,
      bin: l.bin,
      description: l.description,
      qty: Number(l.qty),
      unitPrice: num(l.unitPrice),
      discountPct: num(l.discountPct),
      nett: num(l.nett),
    })),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export async function correctCreditNote(
  tenantId: string,
  creditNoteId: string,
  /** `confirm`: the office says the details shown are right (the form's "These details are right"). */
  input: { details: unknown; basedOn: unknown; confirm?: unknown },
  by: string,
  /** `reassess: false` — the caller checks the note again itself (a bulk save, in one batch). */
  { reassess = true }: { reassess?: boolean } = {}
): Promise<CorrectionResult> {
  const parsed = readCreditDetails(input.details);
  if (!parsed.ok) return { outcome: "invalid", error: parsed.error, field: parsed.field, line: parsed.line };
  if (typeof input.basedOn !== "string") {
    return { outcome: "invalid", error: "basedOn (the version the form opened on) is required" };
  }

  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    include: { lines: { orderBy: { lineNo: "asc" } } },
  });
  if (!note) return { outcome: "not_found" };
  if (!LIVE.includes(note.status)) return { outcome: "closed" };
  if (creditNoteVersion(note.readAt, note.correctedAt) !== input.basedOn) return { outcome: "changed" };

  const before = creditDetailsOf(note);
  const next = parsed.value;
  const changed = changedCreditFields(before, next);
  // A note whose PDF could not be read, confirmed as it stands — only when
  // asked to in so many words: a bulk row that merely retyped "828.00" as
  // "828" changes nothing and must not clear the flag.
  const confirming = changed.length === 0 && !!note.readError && input.confirm === true;
  if (changed.length === 0 && !confirming) return { outcome: "saved", changed: [] };
  const has = (f: CreditField) => changed.includes(f);

  const data: Prisma.CreditNoteUpdateManyMutationInput = {};
  if (has("creditNo")) {
    const normalized = next.creditNo ? normalizeInvoiceNo(next.creditNo) || null : null;
    if (next.creditNo && !normalized) {
      return { outcome: "invalid", error: "The credit note number needs its digits", field: "creditNo" };
    }
    if (normalized) {
      const holder = await db.creditNote.findFirst({
        where: { creditNoClaim: normalized, NOT: { id: note.id } },
        select: { id: true, sourceFilename: true },
      });
      if (holder) return { outcome: "duplicate", creditNo: next.creditNo!, heldBy: holder };
    }
    data.creditNo = next.creditNo ?? null;
    data.creditNoNormalized = normalized;
    data.creditNoClaim = normalized;
  }
  if (has("invoiceNo")) {
    const pattern = await readInvoiceNoPattern(tenantId);
    const normalized = normalizedInvoiceNoOrNull(next.invoiceNo, pattern);
    if (next.invoiceNo && !normalized) {
      return { outcome: "invalid", error: "The invoice number needs its digits", field: "invoiceNo" };
    }
    data.invoiceNo = next.invoiceNo ?? null;
    data.invoiceNoNormalized = normalized;
  }
  if (has("creditDate")) data.creditDate = next.creditDate ? new Date(`${next.creditDate}T00:00:00Z`) : null;
  if (has("accountNo")) data.accountNo = next.accountNo ?? null;
  if (has("deliverToName")) data.deliverToName = next.deliverToName ?? null;
  if (has("billToName")) data.billToName = next.billToName ?? null;
  if (has("collectionRef")) data.collectionRef = next.collectionRef ?? null;
  if (has("subtotal")) data.subtotal = next.subtotal ?? null;
  if (has("vatAmount")) data.vatAmount = next.vatAmount ?? null;
  if (has("total")) data.total = next.total ?? null;

  const typedBefore = note.correctedFields.filter(isCreditField);
  const typed = CREDIT_FIELDS.filter((f) => typedBefore.includes(f) || has(f));
  // Who typed each field: the sign-off page names each one's own typist.
  const priorBy =
    note.correctedFieldBy && typeof note.correctedFieldBy === "object" && !Array.isArray(note.correctedFieldBy)
      ? (note.correctedFieldBy as Record<string, unknown>)
      : {};
  const fieldBy: Record<string, string> = {};
  for (const f of typed) {
    const prev = priorBy[f];
    fieldBy[f] = has(f) ? by : typeof prev === "string" && prev ? prev : (note.correctedBy ?? by);
  }

  try {
    const saved = await db.$transaction(async (tx) => {
      const res = await tx.creditNote.updateMany({
        where: {
          id: note.id,
          status: { in: LIVE },
          // The version again, inside the write: a read or a save since loses.
          readAt: note.readAt,
          correctedAt: note.correctedAt,
        },
        data: {
          ...data,
          correctedFields: typed,
          correctedBy: by,
          correctedFieldBy: fieldBy,
          correctedAt: new Date(),
          // Nothing was read off the PDF: from here on it is a note typed in
          // by hand, checked like any other.
          ...(note.readError ? { readError: null } : {}),
          ...(note.readSource ? {} : { readSource: "MANUAL" }),
        },
      });
      if (res.count === 0) return false;
      if (has("lines")) {
        await tx.creditNoteLine.deleteMany({ where: { creditNoteId: note.id } });
        if (next.lines!.length > 0) {
          await tx.creditNoteLine.createMany({
            data: next.lines!.map((l, i) => ({
              creditNoteId: note.id,
              lineNo: i + 1,
              productCode: l.productCode,
              shortName: l.shortName,
              bin: l.bin,
              description: l.description,
              qty: l.qty,
              unitPrice: l.unitPrice,
              discountPct: l.discountPct,
              nett: l.nett,
            })),
          });
        }
      }
      return true;
    });
    if (!saved) {
      const now = await db.creditNote.findFirst({ where: { id: note.id }, select: { status: true } });
      if (!now) return { outcome: "not_found" };
      return LIVE.includes(now.status) ? { outcome: "changed" } : { outcome: "closed" };
    }
  } catch (err) {
    // Another note took the number between the look above and the write.
    // Only a save that claimed a number can clash on it: anything else is not
    // a duplicate (an unset filter would match any other note).
    const claim = typeof data.creditNoClaim === "string" ? data.creditNoClaim : null;
    if (!isUniqueViolation(err) || !claim) throw err;
    const holder = await db.creditNote.findFirst({
      where: { creditNoClaim: claim, NOT: { id: note.id } },
      select: { id: true, sourceFilename: true },
    });
    if (!holder) throw err;
    return { outcome: "duplicate", creditNo: next.creditNo!, heldBy: holder };
  }

  // Text fields from → to; amounts and lines are named only (no price in the log).
  const TEXT: CreditField[] = ["creditNo", "invoiceNo", "creditDate", "accountNo", "deliverToName", "billToName", "collectionRef"];
  const textChanges = Object.fromEntries(
    changed.filter((f) => TEXT.includes(f)).map((f) => [f, { from: before[f], to: next[f] ?? null }])
  );
  await logAudit({
    action: "CREDIT_NOTE_CORRECT",
    entity: "credit_note",
    entityId: note.id,
    userName: by,
    details: JSON.stringify({
      event: confirming ? "credit_note_details_confirmed" : "credit_note_corrected",
      creditNo: next.creditNo ?? before.creditNo,
      fields: changed,
    }),
    metadata: { fields: changed, changes: textChanges, ...(has("lines") ? { lines: next.lines!.length } : {}) },
    tenantId,
  });

  if (reassess) await reassessCreditNote(tenantId, note.id);
  return { outcome: "saved", changed, ...(confirming ? { confirmed: true } : {}) };
}

// ─── Many at once (components/admin/BulkEditDialog.tsx) ──────────────────

/** The fields the bulk grid edits: the header and totals. Lines stay in the note's own form. */
export const CREDIT_BULK_FIELDS = [
  "creditNo",
  "creditDate",
  "invoiceNo",
  "deliverToName",
  "billToName",
  "accountNo",
  "subtotal",
  "vatAmount",
  "total",
] as const satisfies readonly CreditField[];

const BULK_SELECT = {
  id: true,
  status: true,
  creditNo: true,
  invoiceNo: true,
  creditDate: true,
  accountNo: true,
  deliverToName: true,
  billToName: true,
  subtotal: true,
  vatAmount: true,
  total: true,
  readAt: true,
  correctedAt: true,
  readError: true,
  issues: true,
  sourceFilename: true,
} as const;

type BulkNote = Prisma.CreditNoteGetPayload<{ select: typeof BULK_SELECT }>;

function bulkValuesOf(n: BulkNote): BulkValues {
  const money = (d: Prisma.Decimal | null) => (d === null ? "" : Number(d).toFixed(2));
  return {
    creditNo: n.creditNo ?? "",
    creditDate: n.creditDate ? n.creditDate.toISOString().slice(0, 10) : "",
    invoiceNo: n.invoiceNo ?? "",
    deliverToName: n.deliverToName ?? "",
    billToName: n.billToName ?? "",
    accountNo: n.accountNo ?? "",
    subtotal: money(n.subtotal),
    vatAmount: money(n.vatAmount),
    total: money(n.total),
  };
}

export interface CreditBulkRow {
  id: string;
  creditNo: string | null;
  sourceFilename: string;
  status: CreditNoteStatus;
  /** What the check says needs a look — why the row is in the grid. */
  reviewMessages: string[];
  values: BulkValues;
  version: string;
}

function bulkRowOf(n: BulkNote): CreditBulkRow {
  const issues = (n.issues as unknown as { level: string; message: string }[] | null) ?? [];
  return {
    id: n.id,
    creditNo: n.creditNo,
    sourceFilename: n.sourceFilename,
    status: n.status,
    reviewMessages: issues.filter((i) => i.level === "review").map((i) => i.message),
    values: bulkValuesOf(n),
    version: creditNoteVersion(n.readAt, n.correctedAt),
  };
}

/**
 * The rows for the bulk grid: the live notes among `ids`, or every live note
 * needing review (newest first). Signed and rejected notes are never offered.
 */
export async function creditBulkRows(
  tenantId: string,
  which: { ids: string[] } | { needsReview: true }
): Promise<CreditBulkRow[]> {
  const db = scopedPrisma(tenantId);
  const notes = await db.creditNote.findMany({
    where: "ids" in which ? { id: { in: which.ids }, status: { in: LIVE } } : { status: "NEEDS_REVIEW" },
    select: BULK_SELECT,
    orderBy: { createdAt: "desc" },
    take: MAX_BULK_ROWS,
  });
  return notes.map(bulkRowOf);
}

/**
 * Save many notes' corrections. Each row is `correctCreditNote` on its own —
 * its own version check, its own claim, its own audit entry — so one refused
 * row never holds the others back. The saved notes are then checked again
 * together, their invoices' delivery read in one batch with at most 20
 * addressed lookups (as the folder look does), so a hundred rows cannot mean
 * a hundred OneDrive calls.
 */
export async function bulkCorrectCreditNotes(
  tenantId: string,
  edits: { id: unknown; version: unknown; changes: unknown }[],
  by: string
): Promise<BulkRowResult[]> {
  const results: BulkRowResult[] = [];
  const saved: string[] = [];
  const allowed = new Set<string>(CREDIT_BULK_FIELDS);

  for (const edit of edits.slice(0, MAX_BULK_ROWS)) {
    const id = typeof edit.id === "string" ? edit.id : "";
    if (!id) continue;
    const changes = edit.changes && typeof edit.changes === "object" && !Array.isArray(edit.changes) ? (edit.changes as Record<string, unknown>) : {};
    // Header and totals only: a lines key here would be read as "no lines".
    const details = Object.fromEntries(Object.entries(changes).filter(([k]) => allowed.has(k)));
    const r = await correctCreditNote(tenantId, id, { details, basedOn: edit.version }, by, { reassess: false });
    switch (r.outcome) {
      case "saved":
        if (r.changed.length > 0 || r.confirmed) saved.push(id);
        results.push({ id, outcome: r.changed.length > 0 || r.confirmed ? "saved" : "unchanged" });
        break;
      case "invalid":
        results.push({ id, outcome: "invalid", error: r.error, field: r.field });
        break;
      case "duplicate":
        results.push({
          id,
          outcome: "duplicate",
          field: "creditNo",
          error: `Credit note ${r.creditNo} is already in the queue (${r.heldBy.sourceFilename})`,
        });
        break;
      case "changed":
        results.push({ id, outcome: "changed", error: "Read again or corrected by someone else meanwhile — check what it says now" });
        break;
      case "closed":
        results.push({ id, outcome: "closed", error: "Signed or rejected meanwhile" });
        break;
      case "not_found":
        results.push({ id, outcome: "not_found", error: "Credit note not found" });
        break;
    }
  }

  if (saved.length > 0) {
    const db = scopedPrisma(tenantId);
    const keys = await db.creditNote.findMany({ where: { id: { in: saved } }, select: { invoiceNoNormalized: true } });
    const deliveries = await invoiceDeliveries(
      tenantId,
      keys.map((k) => k.invoiceNoNormalized).filter((k): k is string => !!k),
      { lookups: 20 }
    );
    for (const id of saved) await reassessCreditNote(tenantId, id, deliveries);
  }

  // Every row as it is now: saved ones show what was stored, a row changed
  // meanwhile shows what the colleague left.
  const db = scopedPrisma(tenantId);
  const now = await db.creditNote.findMany({ where: { id: { in: results.map((r) => r.id) } }, select: BULK_SELECT });
  const byId = new Map(now.map((n) => [n.id, n]));
  return results.map((r) => {
    const n = byId.get(r.id);
    return n ? { ...r, values: bulkValuesOf(n), version: creditNoteVersion(n.readAt, n.correctedAt) } : r;
  });
}
