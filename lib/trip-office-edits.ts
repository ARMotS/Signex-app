/**
 * trip-office-edits.ts
 * The note every office edit leaves on a live trip, for the driver's
 * "Trip updated by the office" banner (TripSheet.officeEdits).
 *
 * Kept apart from lib/trip-edit.ts so the older edit paths (removing a stop
 * or a collection, refused lines, reallocation) can write the note without
 * importing the invoice and preview machinery.
 *
 * Lock order: an edit's transaction locks the trip row FIRST (`lockTrip`),
 * then touches its stops, and writes the note last. Every edit taking the
 * trip before any stop is what keeps two edits from deadlocking; a driver
 * signing touches only the stop, never the trip, so it never waits on one.
 */

import type { Prisma } from "@prisma/client";
import type { scopedPrisma } from "./db-scoped";
import { appendOfficeEdit, readOfficeEdits } from "./trip-edit-rules";

/** The tables these helpers touch, on a transaction opened from the scoped client. */
export type EditTx = Pick<ReturnType<typeof scopedPrisma>, "tripSheet" | "$queryRaw" | "$executeRaw">;

/**
 * Lock one trip row for the rest of the transaction; false when it is not
 * there (completed, deleted, or another scope's). NO KEY UPDATE, so a stop
 * written meanwhile (which takes KEY SHARE on its trip) is not blocked by it.
 * The raw query bypasses the scoped client, so it names the scope itself.
 */
export async function lockTrip(tenantId: string, tx: EditTx, tripSheetId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "TripSheet"
    WHERE "id" = ${tripSheetId} AND "tenantId" = ${tenantId}
    FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/**
 * Hold these invoices (normalized numbers) for the rest of the transaction,
 * scope-wide: every path that puts an invoice on a run or a draft takes it
 * (adding to a live run, saving a draft, saving a deployed trip) and then
 * looks for the invoice again, so two of them at once are serialised and the
 * second sees the first's row. A transaction-scoped advisory lock touches no
 * data; the key carries the scope. Sorted, so two holders never wait on each
 * other in a cycle.
 */
export async function lockInvoiceKeys(tenantId: string, tx: EditTx, keys: Iterable<string>): Promise<void> {
  for (const key of [...new Set(keys)].filter(Boolean).sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`trip-stop:${tenantId}:${key}`}, 0))`;
  }
}

/**
 * Add a note to the trip's office edits (the last 20 are kept). Takes the
 * trip's lock itself (a no-op when the caller already holds it), so two
 * edits can never lose each other's note. Moves the trip's updatedAt, which
 * the driver's sync cursor watches.
 */
export async function noteOfficeEdit(
  tenantId: string,
  tx: EditTx,
  tripSheetId: string,
  text: string,
  at: Date = new Date()
): Promise<void> {
  if (!(await lockTrip(tenantId, tx, tripSheetId))) return;
  const row = await tx.tripSheet.findFirst({ where: { id: tripSheetId }, select: { officeEdits: true } });
  if (!row) return;
  const next = appendOfficeEdit(readOfficeEdits(row.officeEdits), { at: at.toISOString(), text: text.slice(0, 300) });
  await tx.tripSheet.updateMany({
    where: { id: tripSheetId },
    data: { officeEdits: next as unknown as Prisma.InputJsonValue },
  });
}
