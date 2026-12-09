/**
 * Credit notes in: from the branch's credits folder (or an upload) into
 * CreditNote rows, linked to the invoice they credit — and only to it.
 *
 *   • The accounting software writes each note to the branch's credits folder
 *     (Originals/, or straight into the folder). There is no scheduler, so the
 *     folder is checked while the Credits page is open (throttled per scope)
 *     and on "Check folder".
 *   • Each new PDF is read (lib/credit-note.ts), and the note is matched to its
 *     invoice by the invoice number it prints (the registry, normalized). What
 *     Signex knows about that invoice's delivery and collections is said as
 *     warnings, never as something the note waits for.
 *   • A second note with a credit number already received is REJECTED and its
 *     file moved to Rejected/. The unique claim on creditNoClaim makes that
 *     hold even when two copies are picked up at the same moment.
 *   • Notes waiting to be signed are re-checked on every look, because what
 *     they are checked against moves: a delivery is signed, a collection is
 *     collected.
 *
 * Signing (the sign-off page, Signed/) is the next step and lives elsewhere.
 * OneDrive only: a local folder path does not exist on the hosted app.
 */

import { after } from "next/server";
import { Prisma, type CreditNoteStatus } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { assessCreditNote, readCreditNote, type CreditIssue, type ParsedCreditNote } from "./credit-note";
import { readInvoiceAllocations } from "./invoice-allocation";
import { readDeliveryProof } from "./draft-collections";
import { readInvoiceNoPattern, readVatRate } from "./config";
import { normalizeInvoiceNo, normalizedInvoiceNoOrNull } from "./invoice-number";
import {
  downloadFileById,
  listOneDriveCreditNotes,
  moveCreditNoteFile,
  uploadCreditNoteOriginal,
} from "./microsoft-graph";
import { mapWithConcurrency } from "./concurrency";
import { logAudit } from "./audit";
import { isCreditField, type CreditField } from "./credit-note-input";

/** Minimum gap between automatic looks at one scope's credits folder. */
export const CREDITS_RECHECK_MS = 60 * 1000;
/** PDFs read per look — each is a download and a parse (a scan, a Claude call). */
const READS_PER_LOOK = 10;
/** Addressed signed/ lookups one folder look may make for its waiting notes. */
const WAITING_LOOKUPS = 20;

const LIVE: CreditNoteStatus[] = ["RECEIVED", "NEEDS_REVIEW"];

export interface CreditFile {
  itemId: string;
  filename: string;
  subfolder: "Originals" | "root";
  lastModified: string | null;
}

export type IngestResult =
  | { outcome: "read"; id: string; status: CreditNoteStatus; issues: CreditIssue[] }
  /** The PDF could not be read, and the note holds details typed by hand: those were kept, nothing else changed. */
  | { outcome: "unread"; id: string; error: string }
  | { outcome: "duplicate"; id: string; duplicateOf: string }
  | { outcome: "closed"; id: string };

const num = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Read one credit note PDF into its row, and check it.
 *
 * Re-reading a file already held replaces its header and lines — unless the
 * note has been signed or rejected, which settles it. Fields the office typed
 * in by hand (correctedFields) keep their values, unless `discardCorrections`
 * ("Read again", which the panel confirms first). A read that fails never
 * costs them — but when the file itself changed (re-saved), the note is
 * flagged as not read until the office confirms its details: its lines and
 * totals came from the earlier copy, and filing would attach the new one.
 */
export async function ingestCreditNote(
  tenantId: string,
  file: CreditFile,
  buffer: Buffer,
  { uploadedBy, by, discardCorrections = false }: { uploadedBy?: string; by?: string; discardCorrections?: boolean } = {}
): Promise<IngestResult> {
  const db = scopedPrisma(tenantId);
  const existing = await db.creditNote.findFirst({
    where: { sourceItemId: file.itemId },
    select: {
      id: true,
      status: true,
      correctedFields: true,
      sourceModifiedAt: true,
      creditNo: true,
      creditNoNormalized: true,
      invoiceNo: true,
      invoiceNoNormalized: true,
      collectionRef: true,
      creditDate: true,
      accountNo: true,
      deliverToName: true,
      billToName: true,
      subtotal: true,
      vatAmount: true,
      total: true,
    },
  });
  if (existing && !LIVE.includes(existing.status)) return { outcome: "closed", id: existing.id };
  const typed = (existing?.correctedFields ?? []).filter(isCreditField);

  let note: ParsedCreditNote | null = null;
  let source: "TEXT" | "AI" | null = null;
  let readError: string | null = null;
  try {
    ({ note, source } = await readCreditNote(buffer));
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err);
  }

  // Nothing read, and the office has typed details in: keep them all. The
  // file's timestamp moves, so the same file is not read again and again.
  // A file that CHANGED is a different document from the one the details
  // were read off: it is marked not read (signing blocked, the version moved
  // so an open sign screen is refused) until the office confirms or corrects
  // them — or reads it again.
  if (readError && existing && typed.length > 0) {
    const modifiedAt = file.lastModified ? new Date(file.lastModified) : null;
    const fileChanged = (modifiedAt?.getTime() ?? null) !== (existing.sourceModifiedAt?.getTime() ?? null);
    const flagged: CreditIssue[] = [
      {
        code: "READ_FAILED",
        level: "review",
        message: `The PDF was saved again and could not be read (${readError}). What is shown is from the earlier copy and what was typed in — check it against the PDF, then save it with Correct details, or read it again.`,
      },
    ];
    await db.creditNote.updateMany({
      where: { id: existing.id, status: { in: LIVE } },
      data: {
        sourceFilename: file.filename,
        sourceFolder: file.subfolder,
        sourceModifiedAt: modifiedAt,
        ...(fileChanged
          ? {
              readError,
              readAt: new Date(),
              status: "NEEDS_REVIEW",
              issues: flagged as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
    return { outcome: "unread", id: existing.id, error: readError };
  }

  const pattern = await readInvoiceNoPattern(tenantId);
  /** Typed in by hand and kept over this read. */
  const kept = new Set<CreditField>(existing && !discardCorrections ? typed : []);
  const keep = <T,>(field: CreditField, typedValue: T, readValue: T): T => (kept.has(field) ? typedValue : readValue);
  const creditNoNormalized = keep(
    "creditNo",
    existing?.creditNoNormalized ?? null,
    note?.creditNo ? normalizeInvoiceNo(note.creditNo) || null : null
  );
  const fields = {
    creditNo: keep("creditNo", existing?.creditNo ?? null, note?.creditNo ?? null),
    creditNoNormalized,
    invoiceNo: note?.invoiceNo ?? null,
    invoiceNoNormalized: normalizedInvoiceNoOrNull(note?.invoiceNo, pattern),
    collectionRef: keep("collectionRef", existing?.collectionRef ?? null, note?.collectionRef ?? null),
    creditDate: keep(
      "creditDate",
      existing?.creditDate ?? null,
      note?.creditDate ? new Date(`${note.creditDate}T00:00:00Z`) : null
    ),
    accountNo: keep("accountNo", existing?.accountNo ?? null, note?.accountNo ?? null),
    deliverToName: keep("deliverToName", existing?.deliverToName ?? null, note?.deliverToName ?? null),
    billToName: keep("billToName", existing?.billToName ?? null, note?.billToName ?? null),
    subtotal: keep<number | Prisma.Decimal | null>("subtotal", existing?.subtotal ?? null, note?.subtotal ?? null),
    vatAmount: keep<number | Prisma.Decimal | null>("vatAmount", existing?.vatAmount ?? null, note?.vatAmount ?? null),
    total: keep<number | Prisma.Decimal | null>("total", existing?.total ?? null, note?.total ?? null),
    ...(discardCorrections ? { correctedFields: [], correctedBy: null, correctedFieldBy: Prisma.DbNull, correctedAt: null } : {}),
    readSource: source,
    readAt: new Date(),
    readError,
    sourceItemId: file.itemId,
    sourceFilename: file.filename,
    sourceFolder: file.subfolder,
    sourceModifiedAt: file.lastModified ? new Date(file.lastModified) : null,
    fileError: null,
  };
  if (kept.has("invoiceNo")) {
    fields.invoiceNo = existing?.invoiceNo ?? null;
    fields.invoiceNoNormalized = existing?.invoiceNoNormalized ?? null;
  }
  const readFailed: CreditIssue[] = readError
    ? [{ code: "READ_FAILED", level: "review", message: `The credit note could not be read: ${readError}` }]
    : [];

  /** Another live note already holding this credit number, if any. */
  const holderOf = async (excludeId: string | null) =>
    creditNoNormalized
      ? db.creditNote.findFirst({
          where: { creditNoClaim: creditNoNormalized, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
          select: { id: true, creditNo: true, sourceFilename: true },
        })
      : null;

  const write = (claim: string | null, extra: { status: CreditNoteStatus; issues: CreditIssue[]; rejectReason?: string }) =>
    db.$transaction(async (tx) => {
      let id: string;
      if (existing) {
        // Signed or rejected between the read above and now: leave it.
        const res = await tx.creditNote.updateMany({
          where: { id: existing.id, status: { in: LIVE } },
          data: { ...fields, creditNoClaim: claim, status: extra.status, issues: extra.issues as unknown as Prisma.InputJsonValue, rejectReason: extra.rejectReason ?? null },
        });
        if (res.count === 0) return null;
        id = existing.id;
      } else {
        const row = await tx.creditNote.create({
          data: {
            ...fields,
            creditNoClaim: claim,
            status: extra.status,
            issues: extra.issues as unknown as Prisma.InputJsonValue,
            rejectReason: extra.rejectReason ?? null,
            uploadedBy: uploadedBy ?? null,
          },
          select: { id: true },
        });
        id = row.id;
      }
      // Lines typed in by hand stay as they are.
      if (kept.has("lines")) return id;
      await tx.creditNoteLine.deleteMany({ where: { creditNoteId: id } });
      if (note && note.lines.length > 0) {
        await tx.creditNoteLine.createMany({
          data: note.lines.map((l) => ({
            creditNoteId: id,
            lineNo: l.lineNo,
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
      return id;
    });

  const rejectAsDuplicate = async (holder: { id: string; creditNo: string | null; sourceFilename: string }) => {
    // The number that clashed: a typed one kept over this read, else the read's.
    const message = `Credit note ${fields.creditNo ?? holder.creditNo} was already received (${holder.sourceFilename}).`;
    const id = await write(null, {
      status: "REJECTED",
      issues: [{ code: "DUPLICATE", level: "review", message }],
      rejectReason: message,
    });
    if (!id) return { outcome: "closed" as const, id: existing!.id };
    await fileAway(tenantId, id, file, "rejected");
    await logAudit({
      action: "STATUS_CHANGE",
      entity: "credit_note",
      entityId: id,
      userName: by ?? uploadedBy ?? "system",
      details: JSON.stringify({ event: "credit_note_rejected", reason: "DUPLICATE", duplicateOf: holder.id, file: file.filename }),
      tenantId,
    });
    return { outcome: "duplicate" as const, id, duplicateOf: holder.id };
  };

  const holder = await holderOf(existing?.id ?? null);
  if (holder) return rejectAsDuplicate(holder);

  let id: string | null;
  try {
    id = await write(creditNoNormalized, { status: "NEEDS_REVIEW", issues: readFailed });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Two copies picked up at once: whoever took the claim first keeps it.
    const winner = await holderOf(existing?.id ?? null);
    if (!winner) throw err; // the same file, ingested twice at once
    return rejectAsDuplicate(winner);
  }
  if (!id) return { outcome: "closed", id: existing!.id };

  await logAudit({
    action: "UPLOAD",
    entity: "credit_note",
    entityId: id,
    userName: by ?? uploadedBy ?? "system",
    details: JSON.stringify({
      event: existing ? "credit_note_reread" : "credit_note_received",
      creditNo: fields.creditNo,
      invoiceNo: fields.invoiceNo,
      file: file.filename,
      ...(kept.size > 0 ? { keptTyped: [...kept] } : {}),
      ...(discardCorrections && typed.length > 0 ? { replacedTyped: typed } : {}),
    }),
    tenantId,
  });

  if (readError) return { outcome: "read", id, status: "NEEDS_REVIEW", issues: readFailed };
  const assessed = await reassessCreditNote(tenantId, id);
  return { outcome: "read", id, status: assessed?.status ?? "NEEDS_REVIEW", issues: assessed?.issues ?? [] };
}

/** Move a note's file to Rejected/ (or Signed/), recording where it went or why it did not. */
export async function fileAway(tenantId: string, id: string, file: CreditFile, to: "rejected" | "signed") {
  const db = scopedPrisma(tenantId);
  try {
    await moveCreditNoteFile(tenantId, file.itemId, to, file.filename);
    await db.creditNote.update({ where: { id }, data: { sourceFolder: to === "rejected" ? "Rejected" : "Signed", fileError: null } });
  } catch (err) {
    await db.creditNote.update({
      where: { id },
      data: { fileError: `Could not move the file to ${to === "rejected" ? "Rejected" : "Signed"}/: ${err instanceof Error ? err.message : String(err)}` },
    });
  }
}

// ─── Checking a note against its invoice ─────────────────────────────────

export interface CreditEvaluation {
  status: CreditNoteStatus;
  issues: CreditIssue[];
}

/**
 * Check a live note again: its own figures, and what Signex knows about the
 * invoice it credits — is it in the registry, was its delivery signed, has a
 * credit return been recorded and signed against it. A note is linked to its
 * invoice only; collections are looked up for the warnings, never linked.
 *
 * Null for a note that is not live (signed or rejected) or not in this scope.
 */
export async function reassessCreditNote(
  tenantId: string,
  creditNoteId: string,
  /**
   * Delivery facts already read for several notes at once (the folder look);
   * a key missing from it is read here.
   */
  deliveries?: Map<string, InvoiceDeliveryFact>
): Promise<CreditEvaluation | null> {
  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    include: { lines: { orderBy: { lineNo: "asc" } } },
  });
  if (!note || !LIVE.includes(note.status)) return null;
  if (note.readError) {
    return { status: note.status, issues: (note.issues as unknown as CreditIssue[]) ?? [] };
  }

  const key = note.invoiceNoNormalized;
  const invoice = key
    ? await db.invoice.findFirst({
        where: { invoiceNoNormalized: key },
        select: { id: true, invoiceNo: true, customerName: true },
      })
    : null;
  const collections = key
    ? await db.collection.findMany({
        where: {
          type: "CREDIT_RETURN",
          OR: [{ invoiceNoNormalized: key }, ...(invoice ? [{ invoiceId: invoice.id }] : [])],
        },
        select: { collectionNo: true, status: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const delivery =
    invoice && key
      ? deliveries?.has(key)
        ? deliveries.get(key)!
        : ((await invoiceDeliveries(tenantId, [key])).get(key) ?? null)
      : null;

  const parsed: ParsedCreditNote = {
    creditNo: note.creditNo,
    invoiceNo: note.invoiceNo,
    collectionRef: note.collectionRef,
    creditDate: note.creditDate ? note.creditDate.toISOString().slice(0, 10) : null,
    accountNo: note.accountNo,
    deliverToName: note.deliverToName,
    billToName: note.billToName,
    lines: note.lines.map((l) => ({
      lineNo: l.lineNo,
      productCode: l.productCode,
      shortName: l.shortName,
      bin: l.bin,
      description: l.description,
      qty: Number(l.qty),
      unitPrice: num(l.unitPrice),
      discountPct: num(l.discountPct),
      nett: num(l.nett),
    })),
    subtotal: num(note.subtotal),
    vatAmount: num(note.vatAmount),
    total: num(note.total),
  };

  const result = assessCreditNote(
    parsed,
    {
      vatRate: await readVatRate(tenantId),
      invoice: invoice ? { invoiceNo: invoice.invoiceNo, customerName: invoice.customerName } : null,
      delivery,
      collections,
    },
    note.readSource === "AI" ? "AI" : "TEXT"
  );

  // The folder look could not tell this invoice's delivery (its lookups ran
  // out, or one failed): what the note last said about it stands for the
  // list, rather than flickering away. Signing and opening a note read it
  // afresh, and an unknown there is no warning, so nothing stale is frozen.
  if (invoice && key && deliveries?.has(key) && deliveries.get(key) === null) {
    const before = ((note.issues as unknown as CreditIssue[] | null) ?? []).find((i) => i.code === "INVOICE_NOT_SIGNED");
    if (before && !result.issues.some((i) => i.code === "INVOICE_NOT_SIGNED")) {
      // Where assessCreditNote would have put it: before the collection warnings.
      const at = result.issues.findIndex((i) => i.code === "NO_COLLECTION" || i.code === "COLLECTION_NOT_SIGNED");
      result.issues.splice(at < 0 ? result.issues.length : at, 0, before);
    }
  }

  await db.creditNote.updateMany({
    where: { id: note.id, status: { in: LIVE } },
    data: {
      status: result.status,
      issues: result.issues as unknown as Prisma.InputJsonValue,
      invoiceId: invoice?.id ?? null,
    },
  });
  return result;
}

/** An invoice's delivery as a credit note's warnings see it; null = could not be told. */
export type InvoiceDeliveryFact = { signed: boolean; onRun: { driverName: string | null } | null } | null;

/**
 * Was each invoice's delivery signed: a signed stop, a filed signed copy or a
 * completed courier sheet (`readDeliveryProof` — the database first, then the
 * index or addressed lookups, never a folder listing). Or is it still on a
 * live run, unsigned. Null when it could not be told — a lookup that failed or
 * was not made — and then no warning: "not signed" is frozen on a note when it
 * is signed, so it is never said on a guess. One allocation read for all keys.
 */
export async function invoiceDeliveries(
  tenantId: string,
  keys: string[],
  opts: { lookups?: number } = {}
): Promise<Map<string, InvoiceDeliveryFact>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  const out = new Map<string, InvoiceDeliveryFact>();
  if (wanted.length === 0) return out;
  try {
    const allocations = await readInvoiceAllocations(tenantId, wanted);
    const rest: string[] = [];
    for (const k of wanted) {
      const run = allocations.get(k)?.run;
      if (run) out.set(k, { signed: false, onRun: { driverName: run.driverName } });
      else rest.push(k);
    }
    const { proven, unknown } = await readDeliveryProof(tenantId, rest, { lookups: opts.lookups, allocations });
    for (const k of rest) out.set(k, unknown.has(k) ? null : { signed: proven.has(k), onRun: null });
  } catch {
    for (const k of wanted) out.set(k, null);
  }
  return out;
}

// ─── The folder ──────────────────────────────────────────────────────────

export type CreditSyncResult =
  | { outcome: "not_configured" | "throttled" }
  | { outcome: "error"; error: string }
  | { outcome: "checked"; inFolder: number; read: number; duplicates: number; waiting: number };

/**
 * Look at the credits folder: read new (or re-saved) PDFs, notice files that
 * have gone, and re-check every note waiting to be signed.
 *
 * Throttled per scope through a claim on CloudAccount.creditsCheckedAt, so a
 * page open on several screens costs one listing, not one each.
 */
export async function syncCreditsFolder(
  tenantId: string,
  { minIntervalMs = CREDITS_RECHECK_MS, by }: { minIntervalMs?: number; by?: string } = {}
): Promise<CreditSyncResult> {
  const db = scopedPrisma(tenantId);
  const account = await db.cloudAccount.findFirst({
    where: { provider: "onedrive" },
    select: { id: true, creditsFolderItemId: true, creditsCheckedAt: true },
  });
  if (!account?.creditsFolderItemId) return { outcome: "not_configured" };

  if (account.creditsCheckedAt && Date.now() - account.creditsCheckedAt.getTime() < minIntervalMs) {
    return { outcome: "throttled" };
  }
  const claim = await db.cloudAccount.updateMany({
    where: { id: account.id, creditsCheckedAt: account.creditsCheckedAt },
    data: { creditsCheckedAt: new Date() },
  });
  if (claim.count === 0) return { outcome: "throttled" };

  let items;
  try {
    items = (await listOneDriveCreditNotes(tenantId)) ?? [];
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await db.cloudAccount.updateMany({ where: { id: account.id }, data: { creditsError: error } });
    return { outcome: "error", error };
  }
  await db.cloudAccount.updateMany({ where: { id: account.id, creditsError: { not: null } }, data: { creditsError: null } });

  const known = await db.creditNote.findMany({
    where: { sourceItemId: { in: items.map((i) => i.id) } },
    select: { id: true, sourceItemId: true, status: true, sourceModifiedAt: true, sourceFolder: true, sourceFilename: true, fileError: true },
  });
  const byItem = new Map(known.map((k) => [k.sourceItemId, k]));

  const due = items.filter((item) => {
    const k = byItem.get(item.id);
    if (!k) return true;
    if (!LIVE.includes(k.status)) return false;
    return !k.sourceModifiedAt || new Date(item.lastModifiedDateTime).getTime() > k.sourceModifiedAt.getTime();
  });

  // Known notes whose file moved between Originals/ and the root, or came back.
  for (const item of items) {
    const k = byItem.get(item.id);
    if (!k || due.includes(item)) continue;
    if (LIVE.includes(k.status) && (k.sourceFolder !== item.creditsSubfolder || k.sourceFilename !== item.name || k.fileError)) {
      await db.creditNote.update({
        where: { id: k.id },
        data: { sourceFolder: item.creditsSubfolder, sourceFilename: item.name, fileError: null },
      });
    }
  }

  // Live notes whose file is no longer where the accounting software left it.
  const seen = new Set(items.map((i) => i.id));
  const gone = await db.creditNote.findMany({
    where: { status: { in: LIVE }, sourceFolder: { in: ["Originals", "root"] }, fileError: null },
    select: { id: true, sourceItemId: true },
  });
  for (const g of gone.filter((g) => !seen.has(g.sourceItemId))) {
    await db.creditNote.update({
      where: { id: g.id },
      data: { fileError: "The file is no longer in the credits folder — it was moved, renamed elsewhere or deleted." },
    });
  }

  let read = 0;
  let duplicates = 0;
  await mapWithConcurrency(
    due.slice(0, READS_PER_LOOK),
    async (item) => {
      try {
        const buffer = await downloadFileById(tenantId, item.id);
        const result = await ingestCreditNote(
          tenantId,
          { itemId: item.id, filename: item.name, subfolder: item.creditsSubfolder, lastModified: item.lastModifiedDateTime },
          buffer,
          { by }
        );
        if (result.outcome === "read") read++;
        if (result.outcome === "duplicate") duplicates++;
      } catch (err) {
        console.error(`Credit note ${item.name} could not be taken in for scope ${tenantId}:`, err);
      }
    },
    2
  );

  // Everything waiting to be signed is checked again: a collection may have
  // been collected, or an earlier note received, since it was last looked at.
  const waiting = await db.creditNote.findMany({
    where: { status: { in: LIVE }, readError: null },
    select: { id: true, invoiceNoNormalized: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  // Their invoices' delivery in one go: one allocation read, the index in one
  // query, and when it is not ready at most WAITING_LOOKUPS addressed Graph
  // lookups for the whole look — the rest read as "could not be told" (no
  // warning) until the note is opened, or a later look finds the index.
  const deliveries = await invoiceDeliveries(
    tenantId,
    waiting.map((w) => w.invoiceNoNormalized).filter((k): k is string => !!k),
    { lookups: WAITING_LOOKUPS }
  );
  for (const w of waiting) await reassessCreditNote(tenantId, w.id, deliveries);

  return { outcome: "checked", inFolder: items.length, read, duplicates, waiting: Math.max(0, due.length - READS_PER_LOOK) };
}

/**
 * Look at the credits folder after the response has gone. Never inline: it
 * lists the folder over Graph and may download PDFs. Without a request scope
 * (scripts, tests) it does nothing.
 */
export function scheduleCreditsSync(tenantId: string): void {
  try {
    after(() =>
      syncCreditsFolder(tenantId).catch((err) =>
        console.error(`Credits folder check failed for scope ${tenantId}:`, err)
      )
    );
  } catch {
    // No request scope.
  }
}

// ─── Office actions ──────────────────────────────────────────────────────

export type UploadResult = IngestResult | { outcome: "conflict"; filename: string } | { outcome: "not_configured" };

/** "Upload credit note": store it in Originals/ and read it, as if the accounting software had. */
export async function uploadCreditNote(
  tenantId: string,
  filename: string,
  buffer: Buffer,
  uploadedBy: string
): Promise<UploadResult> {
  const db = scopedPrisma(tenantId);
  const account = await db.cloudAccount.findFirst({ where: { provider: "onedrive" }, select: { creditsFolderItemId: true } });
  if (!account?.creditsFolderItemId) return { outcome: "not_configured" };

  const item = await uploadCreditNoteOriginal(tenantId, filename, buffer);
  if (!item) return { outcome: "conflict", filename };
  return ingestCreditNote(
    tenantId,
    { itemId: item.id, filename: item.name ?? filename, subfolder: "Originals", lastModified: item.lastModifiedDateTime ?? null },
    buffer,
    { uploadedBy }
  );
}

/**
 * Read a note's file again, whether or not it changed. `discardCorrections`
 * replaces what the office typed in by hand with what is read (the panel asks
 * first); without it those fields are kept.
 */
export async function rereadCreditNote(
  tenantId: string,
  creditNoteId: string,
  by: string,
  { discardCorrections = false }: { discardCorrections?: boolean } = {}
): Promise<IngestResult | { outcome: "not_found" } | { outcome: "error"; error: string }> {
  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    select: { id: true, status: true, sourceItemId: true, sourceFilename: true, sourceFolder: true, sourceModifiedAt: true },
  });
  if (!note) return { outcome: "not_found" };
  if (!LIVE.includes(note.status)) return { outcome: "closed", id: note.id };

  let buffer: Buffer;
  try {
    buffer = await downloadFileById(tenantId, note.sourceItemId);
  } catch (err) {
    return { outcome: "error", error: err instanceof Error ? err.message : String(err) };
  }
  return ingestCreditNote(
    tenantId,
    {
      itemId: note.sourceItemId,
      filename: note.sourceFilename,
      subfolder: note.sourceFolder === "root" ? "root" : "Originals",
      lastModified: note.sourceModifiedAt?.toISOString() ?? null,
    },
    buffer,
    { by, discardCorrections }
  );
}
