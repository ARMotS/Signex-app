/**
 * Notice an office sheet saved into the collections folder after its trip
 * went out, so the trip card offers "Office sheet" / "Replace sheet" instead
 * of "Attach sheet" (which would then clash on the name).
 *
 * Records WHICH FILE belongs to each pending Excel collection — nothing more:
 * the sheet is never read here (Signex no longer reads sheets into lines;
 * the receipt reads its items at signing). The driver opening a collection
 * resolves it too (resolveCollectionSource); this keeps the office's view
 * current before that.
 *
 * Run after a deploy (a sheet saved between preview and deploy), then carried
 * by the trip sheet page's poll, after the response — throttled in memory per
 * scope and instance. Only for trips that have not started (no stop past
 * PENDING, no collection with an outcome): once the driver is out, opening the
 * collection resolves its sheet (resolveCollectionSource). No folder listing
 * at all while nothing is waiting.
 */

import { after } from "next/server";
import { scopedPrisma } from "./db-scoped";
import { buildCollectionLookup, listCollectionFolder, matchCollectionDocument, withoutSettledSheets } from "./collections";

const LOOK_EVERY_MS = 3 * 60 * 1000;
const lastLook = new Map<string, number>();

/** Match unattached pending Excel collections on live runs to the folder; returns how many were attached. */
export async function attachWaitingCollectionSheets(tenantId: string): Promise<number> {
  const db = scopedPrisma(tenantId);
  const candidates = await db.collection.findMany({
    where: { status: "PENDING", collectionSource: "PDF", sourceFilePath: null, tripSheetId: { not: null } },
    select: { id: true, collectionNo: true, tripSheetId: true },
    take: 200,
  });
  if (candidates.length === 0) return 0;

  const tripIds = [...new Set(candidates.map((c) => c.tripSheetId!))];
  const [movedStops, doneCollections] = await Promise.all([
    db.stop.findMany({
      where: { tripSheetId: { in: tripIds }, status: { not: "PENDING" } },
      select: { tripSheetId: true },
      distinct: ["tripSheetId"],
    }),
    db.collection.findMany({
      where: { tripSheetId: { in: tripIds }, status: { not: "PENDING" } },
      select: { tripSheetId: true },
      distinct: ["tripSheetId"],
    }),
  ]);
  const started = new Set([...movedStops, ...doneCollections].map((r) => r.tripSheetId));
  const waiting = candidates.filter((c) => !started.has(c.tripSheetId));
  if (waiting.length === 0) return 0;

  const listing = await listCollectionFolder(tenantId);
  if (listing.error || listing.documents.length === 0) return 0;
  const lookup = buildCollectionLookup(await withoutSettledSheets(tenantId, listing.documents));

  let attached = 0;
  for (const c of waiting) {
    const doc = matchCollectionDocument(lookup, c.collectionNo);
    if (!doc) continue;
    // Conditional on still unmatched: an office attach meanwhile wins.
    const res = await db.collection.updateMany({
      where: { id: c.id, status: "PENDING", collectionSource: "PDF", sourceFilePath: null },
      data: { sourceFilePath: doc.filename, sourceFileId: doc.itemId ?? null },
    });
    attached += res.count;
  }
  return attached;
}

/**
 * Schedule a look after the response, at most once per LOOK_EVERY_MS per
 * scope on this instance — or at once (`immediate`) after a deploy.
 */
export function scheduleWaitingSheetLookup(tenantId: string, opts: { immediate?: boolean; now?: number } = {}): void {
  const now = opts.now ?? Date.now();
  const last = lastLook.get(tenantId) ?? 0;
  if (!opts.immediate && now - last < LOOK_EVERY_MS) return;
  lastLook.set(tenantId, now);
  try {
    after(() =>
      attachWaitingCollectionSheets(tenantId).catch((err) =>
        console.error(`Collection sheet lookup failed for scope ${tenantId}:`, err)
      )
    );
  } catch {
    // No request scope (scripts, tests): nothing to do after.
  }
}
