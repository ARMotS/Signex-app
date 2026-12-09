/**
 * Signing a credit note off, filing it, and rejecting one.
 *
 *   1. Sign: the dispatcher's own office login, their typed name and drawn
 *      signature, and — if the note's own check found anything — a reason it
 *      is fine to sign anyway. Any invoice can be signed against: the warnings
 *      about its delivery and collections (lib/credit-warnings.ts) never block
 *      and need no reason, and whatever applied is frozen on the note
 *      (acknowledgedIssues). One sign-off, no second approver (the client's
 *      decision). Conditional on the note still being live: two dispatchers
 *      signing at once, one wins.
 *   2. File: the note with a SIGN-OFF page appended goes to Signed/ as
 *      CN{creditNo}_INV{invoiceNo}_COL{collectionNo}.pdf; then the unsigned
 *      original is removed from Originals/ (only when the signed copy really
 *      contains its pages). Each part is recorded as it completes, so a
 *      retry does only what is left. Nothing here can undo a signature — a
 *      failure is a filingError for the office, retried on the next look.
 *   3. Email: once the signed copy is filed, the customer is sent it
 *      (lib/credit-note-email.ts) — in the signing request, so the dispatcher
 *      is told the result. If filing the copy failed, the email goes when a
 *      retry files it. Like filing, it can never undo the signature.
 *   4. Reject: a note the office will not sign (wrong customer, raised in
 *      error) leaves the queue with a reason and moves to Rejected/.
 */

import { Prisma, type CreditNoteStatus } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { fileAway, reassessCreditNote, syncCreditsFolder } from "./credit-intake";
import { collectionsAsAtSigning, type CreditIssue } from "./credit-note";
export { collectionsAsAtSigning } from "./credit-note";
import { issuesNeedingReason, sameChainWarnings } from "./credit-warnings";
import { creditNoteVersion } from "./credit-note-input";
import {
  buildSignedCreditNotePdf,
  signedCreditFilename,
  validateSignOff,
  type SignOffInput,
} from "./credit-signoff-pdf";
import { deleteFileById, downloadFileById, uploadSignedCreditNote } from "./microsoft-graph";
import { logAudit } from "./audit";
import { sendCreditNoteEmail, type CreditEmailResult } from "./credit-note-email";
import { after } from "next/server";

const LIVE: CreditNoteStatus[] = ["RECEIVED", "NEEDS_REVIEW"];

export type SignResult =
  | {
      outcome: "signed";
      filed: boolean;
      filingError: string | null;
      /** The customer's email; null when it waits for the signed copy to be filed. */
      email: CreditEmailResult | null;
    }
  | { outcome: "not_found" | "closed" }
  | { outcome: "invalid"; error: string; issues?: CreditIssue[] }
  /** The invoice warnings changed since the sign screen loaded: show them first. */
  | { outcome: "warnings_changed"; issues: CreditIssue[] }
  /** The note was read again or corrected since the sign screen loaded. */
  | { outcome: "note_changed" };

export async function signCreditNote(
  tenantId: string,
  creditNoteId: string,
  input: SignOffInput & {
    /**
     * The invoice warnings the sign screen showed (their messages). Absent
     * from a screen on the previous bundle, which is then not checked.
     */
    shownWarnings?: unknown;
    /**
     * The note's version the sign screen showed (creditNoteVersion). Absent
     * from a screen on the previous bundle, which is then not checked.
     */
    version?: unknown;
  },
  by: { name: string; userId: string }
): Promise<SignResult> {
  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    select: { id: true, status: true, creditNo: true, readError: true, readAt: true, correctedAt: true },
  });
  if (!note) return { outcome: "not_found" };
  if (!LIVE.includes(note.status)) return { outcome: "closed" };
  // The details the dispatcher looked at are the ones signed: a re-read or a
  // colleague's correction since is shown before anything is signed.
  if (typeof input.version === "string" && input.version !== creditNoteVersion(note.readAt, note.correctedAt)) {
    return { outcome: "note_changed" };
  }
  if (note.readError) {
    return {
      outcome: "invalid",
      error: "This credit note was not read properly — type in its details with Correct details, read it again, or reject it.",
    };
  }
  if (!note.creditNo) {
    return { outcome: "invalid", error: "This credit note has no credit note number — type it in with Correct details first." };
  }

  // Checked again now, so the dispatcher signs against what is true at this
  // moment — and the issues printed on the sign-off page are these.
  const evaluation = await reassessCreditNote(tenantId, creditNoteId);
  if (!evaluation) return { outcome: "closed" };
  // Only the note's own issues need a reason; the invoice warnings are
  // recorded with them, never in the way.
  const check = validateSignOff(input, issuesNeedingReason(evaluation.issues).length);
  if (!check.ok) return { outcome: "invalid", error: check.error, issues: evaluation.issues };
  if (
    Array.isArray(input.shownWarnings) &&
    !sameChainWarnings(input.shownWarnings.map((m) => String(m)), evaluation.issues)
  ) {
    return { outcome: "warnings_changed", issues: evaluation.issues };
  }

  const signedAt = new Date();
  const res = await db.creditNote.updateMany({
    // Still the details checked above: a correction landing meanwhile loses
    // the race here, rather than being printed on a page nobody looked at.
    where: { id: creditNoteId, status: { in: LIVE }, readAt: note.readAt, correctedAt: note.correctedAt },
    data: {
      status: "SIGNED",
      signedByName: check.signedByName,
      signedByLogin: by.name,
      signedByUserId: by.userId,
      signedAt,
      signature: String(input.signatureImage),
      // Every issue the dispatcher was shown, the invoice warnings included:
      // what was true about the invoice at the moment of signing.
      acknowledgedIssues: evaluation.issues as unknown as Prisma.InputJsonValue,
      acknowledgement: check.acknowledgement,
      issues: evaluation.issues as unknown as Prisma.InputJsonValue,
    },
  });
  if (res.count === 0) {
    // Signed or rejected by someone else just now — or read again / corrected.
    const now = await db.creditNote.findFirst({ where: { id: creditNoteId }, select: { status: true } });
    return now && LIVE.includes(now.status) ? { outcome: "note_changed" } : { outcome: "closed" };
  }

  await logAudit({
    action: "SIGN",
    entity: "credit_note",
    entityId: creditNoteId,
    userName: by.name,
    details: JSON.stringify({
      event: "credit_note_signed",
      creditNo: note.creditNo,
      signedByName: check.signedByName,
      acknowledged: evaluation.issues.map((i) => i.code),
    }),
    tenantId,
  });

  const { filing, email } = await finishSignedCreditNote(tenantId, creditNoteId, by.name);
  return { outcome: "signed", filed: filing.done, filingError: filing.error, email };
}

/**
 * File what is left of a signed note and, when this filed its signed copy,
 * email the customer that copy. Every path that files (signing, Retry
 * filing, the page's background look) comes through here, so the email goes
 * exactly when the copy it carries first exists — never twice from filing.
 */
export async function finishSignedCreditNote(
  tenantId: string,
  creditNoteId: string,
  userName?: string | null
): Promise<{ filing: FilingResult; email: CreditEmailResult | null }> {
  const filing = await fileSignedCreditNote(tenantId, creditNoteId);
  const email = filing.signedCopyFiledNow ? await sendCreditNoteEmail(tenantId, creditNoteId, { userName }) : null;
  if (email?.outcome === "failed") console.warn(`[credit-signoff] Email for note ${creditNoteId} failed (${email.error}); the office can resend`);
  return { filing, email };
}

export interface FilingResult {
  done: boolean;
  error: string | null;
  /** This call filed the signed copy in Signed/ (it did not exist before). */
  signedCopyFiledNow: boolean;
}

/**
 * Do whatever filing is left for a signed note: the signed copy, then removing
 * the original. Safe to run again.
 */
export async function fileSignedCreditNote(tenantId: string, creditNoteId: string): Promise<FilingResult> {
  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    include: { lines: { orderBy: { lineNo: "asc" } } },
  });
  if (!note || note.status !== "SIGNED" || !note.signedAt || !note.creditNo) {
    return { done: false, error: "Not a signed credit note", signedCopyFiledNow: false };
  }
  const errors: string[] = [];
  const say = (what: string, err: unknown) => errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));

  // 1. The signed copy.
  let signedFileId = note.signedFileId;
  let includesSource = note.signedIncludesSource;
  let signedCopyFiledNow = false;
  if (!signedFileId) {
    // The credit returns against the invoice, for the page and the file name —
    // information only: a note is never linked to a collection. As at signing.
    const atInvoice =
      note.invoiceNoNormalized || note.invoiceId
        ? await db.collection.findMany({
            where: {
              type: "CREDIT_RETURN",
              OR: [
                ...(note.invoiceNoNormalized ? [{ invoiceNoNormalized: note.invoiceNoNormalized }] : []),
                ...(note.invoiceId ? [{ invoiceId: note.invoiceId }] : []),
              ],
            },
            select: { collectionNo: true, status: true, collectedAt: true, createdAt: true, updatedAt: true },
            orderBy: { createdAt: "asc" },
          })
        : [];
    const collections = collectionsAsAtSigning(atInvoice, note.signedAt).map((c) => ({
      collectionNo: c.collectionNo,
      status: c.status,
      collectedAt: c.collectedAt,
    }));
    if (!note.signature) {
      errors.push("The signature is no longer held, so the signed copy cannot be built");
    } else {
      try {
        const source = await downloadFileById(tenantId, note.sourceItemId);
        const { pdf, includesSource: included } = await buildSignedCreditNotePdf(
          source,
          {
            creditNo: note.creditNo,
            creditDate: note.creditDate,
            invoiceNo: note.invoiceNo,
            customerName: note.deliverToName ?? note.billToName,
            accountNo: note.accountNo,
            subtotal: num(note.subtotal),
            vatAmount: num(note.vatAmount),
            total: num(note.total),
            lines: note.lines.map((l) => ({
              lineNo: l.lineNo,
              productCode: l.productCode,
              description: l.description,
              qty: Number(l.qty),
            })),
            collections,
            acknowledged: ((note.acknowledgedIssues as unknown as CreditIssue[] | null) ?? []).map((i) => ({ message: i.message })),
            acknowledgement: note.acknowledgement,
            signedByName: note.signedByName ?? "",
            signedByLogin: note.signedByLogin ?? "",
            signedAt: note.signedAt,
            typedByHand:
              note.correctedFields.length > 0
                ? {
                    fields: note.correctedFields,
                    by: note.correctedBy,
                    byField:
                      note.correctedFieldBy && typeof note.correctedFieldBy === "object" && !Array.isArray(note.correctedFieldBy)
                        ? (note.correctedFieldBy as Record<string, unknown>)
                        : null,
                  }
                : null,
          },
          Uint8Array.from(Buffer.from(note.signature.replace(/^data:image\/png;base64,/, ""), "base64"))
        );
        const filename = signedCreditFilename(
          note.creditNo,
          note.invoiceNo,
          collections.filter((col) => col.status === "COLLECTED" || col.status === "PARTIAL").map((col) => col.collectionNo)
        );
        const item = await uploadSignedCreditNote(tenantId, filename, pdf);
        signedFileId = item.id;
        includesSource = included;
        signedCopyFiledNow = true;
        // The PDF is the record now; the signature PNG goes.
        await db.creditNote.update({
          where: { id: note.id },
          data: { signedFileId: item.id, signedFilename: filename, filedAt: new Date(), signedIncludesSource: included, signature: null },
        });
      } catch (err) {
        say("Filing the signed copy in Signed/", err);
      }
    }
  }

  // 2. The unsigned original — only once the signed copy holds its pages.
  if (signedFileId && !note.originalRemoved && ["Originals", "root"].includes(note.sourceFolder)) {
    if (!includesSource) {
      errors.push("The original could not be read into the signed copy, so it was left in Originals/");
    } else {
      try {
        await deleteFileById(tenantId, note.sourceItemId);
        await db.creditNote.update({ where: { id: note.id }, data: { originalRemoved: true, sourceFolder: "Signed" } });
      } catch (err) {
        say("Removing the original from Originals/", err);
      }
    }
  }

  const error = errors.length ? errors.join(" · ") : null;
  await db.creditNote.update({ where: { id: note.id }, data: { filingError: error } });
  return { done: !error, error, signedCopyFiledNow };
}

export type RejectResult = { outcome: "rejected" } | { outcome: "not_found" | "closed" } | { outcome: "invalid"; error: string };

/** The office will not sign this note: out of the queue, with a reason, into Rejected/. */
export async function rejectCreditNote(
  tenantId: string,
  creditNoteId: string,
  reason: unknown,
  by: string
): Promise<RejectResult> {
  const text = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim() : "";
  if (text.length < 3) return { outcome: "invalid", error: "Say why the credit note is rejected." };
  if (text.length > 600) return { outcome: "invalid", error: "Keep the reason under 600 characters." };

  const db = scopedPrisma(tenantId);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    select: { id: true, status: true, creditNo: true, sourceItemId: true, sourceFilename: true, sourceFolder: true, sourceModifiedAt: true },
  });
  if (!note) return { outcome: "not_found" };

  const res = await db.creditNote.updateMany({
    where: { id: creditNoteId, status: { in: LIVE } },
    // The claim is released: a corrected note re-issued under the same number
    // can then be taken in.
    data: { status: "REJECTED", creditNoClaim: null, rejectReason: text, rejectedBy: by, rejectedAt: new Date() },
  });
  if (res.count === 0) return { outcome: "closed" };

  if (note.sourceFolder === "Originals" || note.sourceFolder === "root") {
    await fileAway(
      tenantId,
      note.id,
      {
        itemId: note.sourceItemId,
        filename: note.sourceFilename,
        subfolder: note.sourceFolder,
        lastModified: note.sourceModifiedAt?.toISOString() ?? null,
      },
      "rejected"
    );
  }

  await logAudit({
    action: "STATUS_CHANGE",
    entity: "credit_note",
    entityId: creditNoteId,
    userName: by,
    details: JSON.stringify({ event: "credit_note_rejected", reason: text, creditNo: note.creditNo }),
    tenantId,
  });
  return { outcome: "rejected" };
}

/** Signed notes whose filing did not finish, tried again. A few per look. */
export async function retryPendingFilings(tenantId: string, limit = 5): Promise<number> {
  const db = scopedPrisma(tenantId);
  const pending = await db.creditNote.findMany({
    where: { status: "SIGNED", filingError: { not: null } },
    select: { id: true },
    orderBy: { signedAt: "asc" },
    take: limit,
  });
  let done = 0;
  for (const p of pending) {
    if ((await finishSignedCreditNote(tenantId, p.id, "Retry filing")).filing.done) done++;
  }
  return done;
}

/**
 * Everything the Credits page sets off when it is open: a look at the folder,
 * then any filing left unfinished. After the response; never inline.
 */
export function scheduleCreditsWork(tenantId: string): void {
  try {
    after(async () => {
      try {
        // Retried only by whoever won the folder check's claim, so a page
        // open on several screens does not retry once per screen.
        const look = await syncCreditsFolder(tenantId);
        if (look.outcome === "checked") await retryPendingFilings(tenantId);
      } catch (err) {
        console.error(`Credits work failed for scope ${tenantId}:`, err);
      }
    });
  } catch {
    // No request scope.
  }
}

