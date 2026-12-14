/**
 * Deleting credit notes — the record and its PDFs.
 *
 * The credits folder brings in the same note more than once when the
 * accounting software saves it under different names: each copy is its own
 * file, so the folder look rightly takes each in. Rejecting a copy keeps it on
 * the list (and its file in Rejected/); deleting takes it away.
 *
 *   - The PDFs go too (user decision, 2026-12-14): a note read from Originals/
 *     or the folder root would otherwise be taken in again on the next look.
 *     The unsigned original wherever it sits (Originals/, root, Rejected/) and,
 *     for a signed note, its signed copy in Signed/. OneDrive keeps deleted
 *     files in its recycle bin.
 *   - Any note can be deleted, signed ones too (user decision) — but a signed
 *     note only with `confirmSigned`: it is the record behind a credit already
 *     given, and the customer's email is not taken back.
 *   - The row is locked (FOR UPDATE) while its files are deleted, so a sign-off
 *     landing at the same moment waits and then finds no note. A file that
 *     cannot be deleted rolls the whole note back — nothing is half deleted;
 *     a file already gone (404) counts as deleted, so a retry converges.
 *   - A note signed moments ago whose signed copy is still being filed is
 *     refused (`busy`): the filing would put a copy into Signed/ after us.
 *   - Lines and the old allocation rows cascade with the row. The file ids are
 *     our own row's, never the caller's.
 */

import { scopedPrisma } from "./db-scoped";
import { deleteFileWithToken, getValidAccessToken } from "./microsoft-graph";
import { logAudit } from "./audit";

/**
 * At most this many notes per request: each costs one or two Graph deletes,
 * and the route has 60 s. The page sends a larger selection in batches.
 */
export const MAX_DELETE = 25;

/** A signed note this recent with no signed copy filed yet is still being filed. */
const FILING_GRACE_MS = 2 * 60_000;

export type DeleteOutcome =
  | { id: string; outcome: "deleted"; creditNo: string | null; files: number }
  | { id: string; outcome: "not_found" }
  /** Signed: ask again with confirmSigned. */
  | { id: string; outcome: "needs_confirm"; creditNo: string | null }
  /** Signed moments ago and still being filed: try again in a minute. */
  | { id: string; outcome: "busy"; creditNo: string | null }
  /** A PDF could not be deleted: nothing was. */
  | { id: string; outcome: "failed"; creditNo: string | null; error: string };

class Refused extends Error {
  constructor(readonly result: DeleteOutcome) {
    super(result.outcome);
  }
}

/** Reason as typed: optional, tidied, capped. */
export function deleteReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim().slice(0, 600);
  return text || null;
}

/**
 * Delete these notes, one at a time (each in its own transaction), and say
 * what became of each. Ids from another scope are not_found.
 */
export async function deleteCreditNotes(
  tenantId: string,
  ids: string[],
  { by, reason, confirmSigned = false }: { by: string; reason?: string | null; confirmSigned?: boolean }
): Promise<DeleteOutcome[]> {
  const db = scopedPrisma(tenantId);
  const results: DeleteOutcome[] = [];

  for (const id of [...new Set(ids)].slice(0, MAX_DELETE)) {
    try {
      // The token before the lock: inside the transaction only Graph is
      // called, never a second pooled connection (lib/microsoft-graph.ts,
      // deleteFileWithToken). Asked per note, so a long batch never runs on an
      // expired one. A token that cannot be had (not connected, a refresh
      // refused) matters only once a file is to be deleted: a note not found
      // or needing confirmation is still answered as such.
      let token: string | null = null;
      let tokenError = "OneDrive is not connected";
      try {
        token = await getValidAccessToken(tenantId);
      } catch (err) {
        tokenError = `OneDrive could not be reached: ${err instanceof Error ? err.message : String(err)}`;
      }
      const deleted = await db.$transaction(
        async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "CreditNote"
            WHERE "id" = ${id} AND "tenantId" = ${tenantId}
            FOR UPDATE`;
          if (locked.length === 0) throw new Refused({ id, outcome: "not_found" });

          // Read under the lock: a sign-off that won before us is seen here.
          const note = await tx.creditNote.findFirst({
            where: { id },
            select: {
              id: true,
              status: true,
              creditNo: true,
              invoiceNo: true,
              sourceItemId: true,
              sourceFilename: true,
              sourceFolder: true,
              originalRemoved: true,
              signedFileId: true,
              signedFilename: true,
              signedAt: true,
            },
          });
          if (!note) throw new Refused({ id, outcome: "not_found" });

          if (note.status === "SIGNED") {
            if (!confirmSigned) throw new Refused({ id, outcome: "needs_confirm", creditNo: note.creditNo });
            const recent = note.signedAt && Date.now() - note.signedAt.getTime() < FILING_GRACE_MS;
            if (!note.signedFileId && recent) throw new Refused({ id, outcome: "busy", creditNo: note.creditNo });
          }

          // Our own row's files. The original is gone already once a signed
          // copy replaced it (originalRemoved); its id then answers 404 anyway.
          const files: { itemId: string; name: string }[] = [];
          if (!note.originalRemoved && note.sourceItemId) files.push({ itemId: note.sourceItemId, name: note.sourceFilename });
          if (note.signedFileId) files.push({ itemId: note.signedFileId, name: note.signedFilename ?? "signed copy" });

          for (const file of files) {
            try {
              if (!token) throw new Error(tokenError);
              await deleteFileWithToken(token, file.itemId);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              throw new Refused({
                id,
                outcome: "failed",
                creditNo: note.creditNo,
                error: `${file.name} could not be deleted from OneDrive (${message}). Nothing was deleted.`,
              });
            }
          }

          await tx.creditNote.deleteMany({ where: { id } });
          return { note, files };
        },
        { timeout: 30_000, maxWait: 10_000 }
      );

      const { note, files } = deleted;
      results.push({ id, outcome: "deleted", creditNo: note.creditNo, files: files.length });
      await logAudit({
        action: "FILE_DELETE",
        entity: "credit_note",
        entityId: id,
        userName: by,
        details: `Deleted credit note ${note.creditNo ?? note.sourceFilename}${note.status === "SIGNED" ? " (signed)" : ""}${reason ? `: ${reason}` : ""}`,
        metadata: {
          creditNo: note.creditNo,
          invoiceNo: note.invoiceNo,
          status: note.status,
          filenames: files.map((f) => f.name),
          ...(reason ? { reason } : {}),
        },
        tenantId,
      });
    } catch (err) {
      if (err instanceof Refused) results.push(err.result);
      else {
        console.error(`Credit note ${id} could not be deleted for scope ${tenantId}:`, err);
        results.push({ id, outcome: "failed", creditNo: null, error: "The credit note could not be deleted. Try again." });
      }
    }
  }
  return results;
}
