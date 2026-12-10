/**
 * trip-edit.ts
 * Editing a trip after it went out (session 9), for both routes — a Trip
 * program sheet and a manual trip alike:
 *
 *   • add deliveries (invoices) to the run,
 *   • reorder the stops still to do,
 *   • change the vehicle.
 *
 * Taking a stop or a collection off (lib/stop-removal.ts) and giving stops to
 * another driver (lib/stop-reallocation.ts) were already here. What is done
 * is locked: a signed delivery is never touched, and keeps its number
 * (lib/trip-edit-rules.ts).
 *
 * An added delivery goes through the deploy's own checks, never a second
 * set: the invoice must be AVAILABLE (not on a run, a courier sheet or a
 * draft, nor signed — a filed signed copy counts), and the rows are run
 * through `buildTripPreview` + `deployGates`, so it is matched to its PDF
 * exactly as a deploy matches it and is refused without one
 * (MISSING_INVOICES) or while it is out on a run (ALREADY_ON_RUN).
 *
 * Every edit leaves a note for the driver (lib/trip-office-edits.ts) and an
 * audit entry (TRIP_EDIT): who, when, what.
 */

import type { Prisma } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { logAudit } from "./audit";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo } from "./invoice-number";
import { ALLOCATION_LABEL, readInvoiceAllocations } from "./invoice-allocation";
import { buildTripPreview, type ParsedRow, type ParseResult } from "./trip-parser";
import { deployGates } from "./trip-deploy";
import { checkCollectionBookings, lockCollectionBookings, signedKeysOf, typingOf } from "./trip-draft";
import { readCollectionInvoices } from "./draft-collections";
import { ensureInvoices, scheduleInvoiceHeaders } from "./invoice-registry";
import { matchStopsToContacts, applyContactMatches } from "./contact-matcher";
import { companyKey } from "./courier-sheet";
import { lockInvoiceKeys, lockTrip, noteOfficeEdit } from "./trip-office-edits";
import {
  EDIT_CUSTOMER_MAX,
  collectionNumberBase,
  isStopLocked,
  nextCollectionNumber,
  placeNewStops,
  planStopNumbers,
  stopForCollection,
  tidyEditText,
  type AddDeliveryInput,
  type EditStop,
} from "./trip-edit-rules";
import {
  COLLECT_KINDS,
  DRAFT_LIMITS,
  collectKindLabel,
  collectionIssues,
  readCollection,
  returnReasonText,
  type CollectKind,
  type DraftCollectionInput,
} from "./trip-draft-input";

export type EditResult<T> = ({ ok: true } & T) | { ok: false; status: number; body: { error: string; code: string; [k: string]: unknown } };

function refuse(status: number, code: string, error: string, extra: Record<string, unknown> = {}) {
  return { ok: false as const, status, body: { error, code, ...extra } };
}

const TRIP_NOT_FOUND = refuse(404, "TRIP_NOT_FOUND", "Trip sheet not found — it may have been completed.");
const TRIP_CHANGED = refuse(
  409,
  "TRIP_CHANGED",
  "This trip changed while you were editing it — a stop was signed, added or taken off. Look at it again and retry."
);

/** Thrown inside a transaction to roll it back with an answer. */
class EditRefused extends Error {
  constructor(readonly result: ReturnType<typeof refuse>) {
    super(result.body.code);
  }
}

/** Stops named in a reorder's note to the driver. */
const REORDER_NOTE_STOPS = 4;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A stop as the edit rules read it, from a stop row with its collections. */
const EDIT_STOP_SELECT = {
  id: true,
  stopNumber: true,
  invoiceNumber: true,
  customerName: true,
  status: true,
  collections: { select: { status: true } },
} satisfies Prisma.StopSelect;

/**
 * `isStopLocked`'s opposite as a filter, for the conditional renumber: a
 * stop that became done since it was read (signed, or the last collection
 * on a collection-only stop given an outcome — the driver's confirm writes
 * only the collection, never the trip) fails the whole edit.
 */
const STILL_TO_DO = {
  status: { not: "SIGNED" },
  OR: [
    { invoiceNumber: { not: "" } },
    { collections: { none: {} } },
    { collections: { some: { status: "PENDING" } } },
  ],
} satisfies Prisma.StopWhereInput;

type EditStopRow = Prisma.StopGetPayload<{ select: typeof EDIT_STOP_SELECT }>;

/**
 * Place new stops among the unlocked ones (after their customer's last, else
 * at the end) and move the existing stops to make room — still-to-do stops
 * only, conditionally: a stop done since it was read fails the whole edit.
 * Returns every stop's number, the new ones by their `ref`.
 */
async function makeRoom(
  tx: Pick<ReturnType<typeof scopedPrisma>, "stop">,
  tripSheetId: string,
  stops: EditStopRow[],
  fresh: { ref: string; customerName: string; invoiceNumber: string }[]
): Promise<Map<string, number>> {
  const order = placeNewStops(
    stops.filter((s) => !isStopLocked(s)),
    fresh,
    (name) => companyKey(name)
  );
  const planned: EditStop[] = [
    ...stops,
    ...fresh.map((f) => ({ id: f.ref, stopNumber: 0, invoiceNumber: f.invoiceNumber, status: "PENDING" })),
  ];
  const numbers = planStopNumbers(planned, order);
  if (!numbers) throw new EditRefused(TRIP_CHANGED);
  for (const s of stops) {
    const n = numbers.get(s.id)!;
    if (n === s.stopNumber) continue;
    const moved = await tx.stop.updateMany({
      where: { id: s.id, tripSheetId, ...STILL_TO_DO },
      data: { stopNumber: n },
    });
    if (moved.count !== 1) throw new EditRefused(TRIP_CHANGED);
  }
  return numbers;
}

// ─── Add deliveries ──────────────────────────────────────────────────────

export interface AddedDelivery {
  stopId: string;
  invoiceNo: string;
  customerName: string;
  stopNumber: number;
}

export async function addDeliveriesToTrip(
  tenantId: string,
  tripSheetId: string,
  items: AddDeliveryInput[],
  by: string
): Promise<EditResult<{ added: AddedDelivery[] }>> {
  const db = scopedPrisma(tenantId);
  const trip = await db.tripSheet.findFirst({
    where: { id: tripSheetId },
    select: { id: true, driverId: true, regNo: true, sourceFilename: true },
  });
  if (!trip) return TRIP_NOT_FOUND;
  const driver = await db.driver.findFirst({ where: { id: trip.driverId }, select: { id: true, name: true } });
  if (!driver) return TRIP_NOT_FOUND;

  const pattern = await readInvoiceNoPattern(tenantId);
  const keyed = items.map((i) => ({ ...i, key: normalizeInvoiceNo(i.invoiceNo, pattern) }));
  const noNumber = keyed.filter((i) => !i.key);
  if (noNumber.length > 0) {
    return refuse(400, "NO_NUMBER", `${noNumber.map((i) => i.invoiceNo).join(", ")} has no invoice number Signex can read.`);
  }
  const seen = new Set<string>();
  for (const i of keyed) {
    if (seen.has(i.key)) return refuse(400, "DUPLICATE", `${i.invoiceNo} is listed twice.`);
    seen.add(i.key);
  }
  const keys = [...seen];

  // Only an AVAILABLE invoice can go on a run — as in the builder and picker.
  const allocations = await readInvoiceAllocations(tenantId, keys, {
    signedKeys: await signedKeysOf(tenantId, pattern),
  });
  const taken = keyed
    .map((i) => ({ i, a: allocations.get(i.key) }))
    .filter(({ a }) => a && !a.selectable)
    .map(({ i, a }) => ({ invoiceNo: i.invoiceNo, state: a!.state, stateLabel: ALLOCATION_LABEL[a!.state] }));
  if (taken.length > 0) {
    return refuse(
      409,
      "INVOICE_NOT_AVAILABLE",
      `${taken.map((t) => `${t.invoiceNo} (${t.stateLabel.toLowerCase()})`).join(", ")} cannot be added — already allocated.`,
      { invoices: taken }
    );
  }

  // The deploy's matching and gates, on rows shaped as a sheet's would be.
  const rows: ParsedRow[] = keyed.map((i) => ({
    date: "",
    driverName: driver.name,
    regNo: trip.regNo ?? "",
    customerName: i.customerName,
    invoiceNumber: i.invoiceNo,
    collectionNo: "",
    collectionType: "",
    originalInvoiceNo: "",
    collectQty: null,
    nop: i.nop,
  }));
  const built = await buildTripPreview(tenantId, rows);
  if (!built.success) return refuse(400, "PREVIEW_FAILED", built.error ?? "Could not check these invoices.");
  // Every row names this trip's driver; they are this trip's, whatever the
  // name matcher made of them (a rename would otherwise read "Unassigned").
  const preview: ParseResult = {
    ...built,
    driverResults: built.driverResults.map((r) => ({ ...r, driverId: driver.id, driverName: driver.name })),
  };
  const gate = deployGates(preview, new Set(), null);
  if (gate) return { ok: false, status: gate.status, body: gate.body };
  if (preview.alreadySigned.length > 0) {
    const names = preview.alreadySigned.map((s) => s.invoiceNumber).join(", ");
    return refuse(409, "ALREADY_SIGNED", `${names} has already been signed for.`, { alreadySigned: preview.alreadySigned });
  }
  const newStops = preview.driverResults.flatMap((r) => r.stops).filter((s) => s.invoiceNumber);
  if (newStops.length !== keyed.length) {
    return refuse(400, "PREVIEW_FAILED", "Could not match every invoice — check them and try again.");
  }

  // The registry first, as a deploy does: a failure here leaves the run as it was.
  const invoiceIds = await ensureInvoices(
    tenantId,
    newStops.map((s) => ({ invoiceNo: s.invoiceNumber, pdfFilename: s.invoiceFile ?? null, customerName: s.customerName })),
    pattern
  );

  let added: AddedDelivery[];
  try {
    added = await db.$transaction(async (tx) => {
      if (!(await lockTrip(tenantId, tx, trip.id))) throw new EditRefused(TRIP_NOT_FOUND);
      // One holder per invoice at a time, scope-wide (drafts and deploys take
      // the same lock): the second finds the first's stop or draft below.
      await lockInvoiceKeys(tenantId, tx, keys);
      const [onRun, onDraft] = await Promise.all([
        tx.stop.findMany({ where: { invoiceNoNormalized: { in: keys } }, select: { invoiceNumber: true } }),
        tx.tripDraftDelivery.findMany({ where: { invoiceNoNormalized: { in: keys } }, select: { invoiceNo: true } }),
      ]);
      if (onRun.length + onDraft.length > 0) {
        const names = [...onRun.map((s) => s.invoiceNumber), ...onDraft.map((d) => d.invoiceNo)].join(", ");
        throw new EditRefused(refuse(409, "INVOICE_NOT_AVAILABLE", `${names} was just put on a run or a draft by someone else.`));
      }

      const stops = await tx.stop.findMany({
        where: { tripSheetId: trip.id },
        orderBy: { stopNumber: "asc" },
        select: EDIT_STOP_SELECT,
      });
      const fresh = newStops.map((s, i) => ({ ref: `new:${i}`, customerName: s.customerName, invoiceNumber: s.invoiceNumber, stop: s }));
      const numbers = await makeRoom(tx, trip.id, stops, fresh);
      const result: AddedDelivery[] = [];
      for (const f of fresh) {
        const created = await tx.stop.create({
          data: {
            tripSheetId: trip.id,
            stopNumber: numbers.get(f.ref)!,
            invoiceNumber: f.stop.invoiceNumber,
            invoiceNoNormalized: normalizeInvoiceNo(f.stop.invoiceNumber, pattern) || null,
            customerName: f.stop.customerName,
            address: f.stop.address || "",
            nop: f.stop.nop || 0,
            invoiceFile: f.stop.invoiceFile,
            status: "PENDING",
          },
          select: { id: true, stopNumber: true },
        });
        result.push({
          stopId: created.id,
          invoiceNo: f.stop.invoiceNumber,
          customerName: f.stop.customerName,
          stopNumber: created.stopNumber,
        });
      }

      const text =
        result.length === 1
          ? `Invoice ${result[0].invoiceNo} added as stop ${result[0].stopNumber} (${result[0].customerName})`
          : `${plural(result.length, "invoice")} added: ${result.map((r) => `${r.invoiceNo} (stop ${r.stopNumber})`).join(", ")}`;
      await noteOfficeEdit(tenantId, tx, trip.id, text);
      return result;
    });
  } catch (err) {
    if (err instanceof EditRefused) return err.result;
    throw err;
  }

  // As a deploy does: contacts for the confirmation email, then the headers.
  try {
    const matches = await matchStopsToContacts(
      tenantId,
      added.map((a) => ({ id: a.stopId, customerName: a.customerName }))
    );
    const auto = matches
      .filter((m) => m.status === "auto" && m.contactId)
      .map((m) => ({ stopId: m.stopId, contactId: m.contactId! }));
    if (auto.length > 0) await applyContactMatches(tenantId, auto);
  } catch (err) {
    // The stops are on the run; a contact can still be linked by hand.
    console.error("addDeliveriesToTrip: linking contacts failed:", err);
  }
  scheduleInvoiceHeaders(tenantId, { ids: [...invoiceIds.values()], limit: 50 });

  await logAudit({
    action: "TRIP_EDIT",
    entity: "trip_sheet",
    entityId: trip.id,
    userName: by,
    details: `${plural(added.length, "invoice")} added to ${trip.sourceFilename} for driver ${driver.name}: ${added
      .map((a) => `${a.invoiceNo} (stop ${a.stopNumber}, ${a.customerName})`)
      .join(", ")}`,
    metadata: { edit: "add_deliveries", invoices: added.map((a) => a.invoiceNo) },
    tenantId,
  });

  return { ok: true, added };
}

// ─── Add a collection (session 9b) ───────────────────────────────────────

export interface AddCollectionInput {
  customerName: string;
  collection: DraftCollectionInput;
}

/**
 * A collection to add to a live run, as the screen sends it: the builder's
 * own collection rules (lib/trip-draft-input.ts) plus the customer. It must
 * be complete — unlike a draft, there is no later step to finish it in.
 */
export function readAddCollection(
  body: unknown
): { ok: true; value: AddCollectionInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const customerName = tidyEditText(b.customerName, EDIT_CUSTOMER_MAX);
  if (!customerName) return { ok: false, error: "Give the collection a customer." };
  const read = readCollection(b.collection, "The collection");
  if (!read.ok) return read;
  // The server numbers it, always.
  const collection = { ...read.value, collectionNo: null };
  const issues = collectionIssues(collection, collection.invoiceNo ? `The collection against ${collection.invoiceNo}` : "The collection");
  if (issues.length > 0) return { ok: false, error: issues.map((i) => i.text).join(" ") };
  return { ok: true, value: { customerName, collection } };
}

export interface AddedCollection {
  collectionId: string;
  collectionNo: string;
  stopId: string;
  stopNumber: number;
  /** A collection-only stop was made for it (no unlocked stop for that customer). */
  newStop: boolean;
  customerName: string;
  invoiceNo: string | null;
}

/**
 * Add a DATA collection to a live run — the builder's collection, after
 * deploy. Against an invoice it is checked exactly as a draft's is: the
 * invoice registered, its lines read and right (INVOICE_NEEDS_REVIEW), the
 * quantities within what is left (OVER_COLLECTED), under the same per-invoice
 * lock a draft's save takes. One pending collection per invoice per run.
 *
 * It joins the last stop still to do for its customer, else becomes a
 * collection-only stop at the end. Numbered {sheet}-C{n} past every number
 * that sheet's series has issued (trip-edit-rules.ts), under a lock per
 * series, so runs sharing a sheet never issue one number twice.
 */
export async function addCollectionToTrip(
  tenantId: string,
  tripSheetId: string,
  input: AddCollectionInput,
  by: string
): Promise<EditResult<{ added: AddedCollection }>> {
  const db = scopedPrisma(tenantId);
  const trip = await db.tripSheet.findFirst({
    where: { id: tripSheetId },
    select: { id: true, sourceFilename: true, driverId: true },
  });
  if (!trip) return TRIP_NOT_FOUND;
  const driver = await db.driver.findFirst({ where: { id: trip.driverId }, select: { name: true } });

  const c = input.collection;
  const pattern = await readInvoiceNoPattern(tenantId);
  const key = c.invoiceNo ? normalizeInvoiceNo(c.invoiceNo, pattern) : null;
  if (c.invoiceNo && !key) return refuse(400, "NO_NUMBER", `"${c.invoiceNo}" holds no invoice number.`);
  const typing = typingOf(c.kind);
  const reasonCode = c.kind === "CREDIT_RETURN" ? returnReasonText(c.reason, c.reasonNote) : null;
  const base = collectionNumberBase(trip.sourceFilename);

  let added: AddedCollection;
  try {
    added = await db.$transaction(async (tx) => {
      if (!(await lockTrip(tenantId, tx, trip.id))) throw new EditRefused(TRIP_NOT_FOUND);

      let invoiceId: string | null = null;
      if (key) {
        // The cap is checked under the lock every booking against this
        // invoice takes (a draft's save too), so the last units go once.
        await lockCollectionBookings(tenantId, tx, [key]);
        const invoice = (await readCollectionInvoices(tenantId, [key], tx)).get(key);
        if (!invoice) {
          throw new EditRefused(
            refuse(400, "INVOICE_NOT_FOUND", `${c.invoiceNo} is not a registered invoice. Pick it from the invoice list.`)
          );
        }
        if (invoice.linesStatus !== "OK") {
          throw new EditRefused(
            refuse(
              409,
              "INVOICE_NEEDS_REVIEW",
              `Check the lines of ${c.invoiceNo} first: a collection is booked from an invoice's lines, and they have not been read or need review.`,
              { invoices: [{ invoiceNo: c.invoiceNo, linesStatus: invoice.linesStatus }] }
            )
          );
        }
        invoiceId = invoice.id;
        const twice = await tx.collection.findFirst({
          where: { tripSheetId: trip.id, invoiceNoNormalized: key, status: "PENDING" },
          select: { collectionNo: true },
        });
        if (twice) {
          throw new EditRefused(
            refuse(
              409,
              "DUPLICATE_COLLECTION",
              `${c.invoiceNo} already has a collection on this run (${twice.collectionNo}). Remove it and add one with every line, or wait until it is collected.`
            )
          );
        }
        const refusal = await checkCollectionBookings(tenantId, null, [{ invoiceNo: c.invoiceNo, key, lines: c.lines }], tx);
        if (refusal) {
          const { status, ok: _refused, ...body } = refusal;
          void _refused;
          throw new EditRefused({ ok: false, status, body });
        }
      }

      // The number: one series per sheet, scope-wide — live, archived (the
      // row outlives its trip), removed, or still held by a draft.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`collection-no:${tenantId}:${base.toUpperCase()}`}, 0))`;
      const series = { startsWith: `${base}-C`, mode: "insensitive" as const };
      const issued = [
        ...(await tx.collection.findMany({ where: { collectionNo: series }, select: { collectionNo: true } })),
        ...(await tx.removedCollection.findMany({ where: { collectionNo: series }, select: { collectionNo: true } })),
        ...(await tx.tripDraftCollection.findMany({ where: { collectionNo: series }, select: { collectionNo: true } })),
      ].map((r) => r.collectionNo);
      const collectionNo = nextCollectionNumber(base, issued);

      const stops = await tx.stop.findMany({
        where: { tripSheetId: trip.id },
        orderBy: { stopNumber: "asc" },
        select: EDIT_STOP_SELECT,
      });
      const join = stopForCollection(stops, input.customerName, (name) => companyKey(name));
      let stop: { id: string; stopNumber: number; customerName: string };
      if (join) {
        // Still to do as we write (the row lock holds it so until commit):
        // a stop finished meanwhile refuses, and the next try makes a new one.
        const held = await tx.stop.updateMany({
          where: { id: join.id, tripSheetId: trip.id, ...STILL_TO_DO },
          data: { updatedAt: new Date() },
        });
        if (held.count !== 1) throw new EditRefused(TRIP_CHANGED);
        stop = join;
      } else {
        const numbers = await makeRoom(tx, trip.id, stops, [
          { ref: "new", customerName: input.customerName, invoiceNumber: "" },
        ]);
        stop = await tx.stop.create({
          data: {
            tripSheetId: trip.id,
            stopNumber: numbers.get("new")!,
            invoiceNumber: "",
            invoiceNoNormalized: null,
            customerName: input.customerName,
            address: "",
            nop: 0,
            status: "PENDING",
          },
          select: { id: true, stopNumber: true, customerName: true },
        });
      }

      // As a deployed DATA collection (saveTripSheet): its lines arrive with
      // it, so it is READY and never looked for in the collections folder.
      const now = new Date();
      const created = await tx.collection.create({
        data: {
          collectionNo,
          type: typing.type,
          upliftSubtype: typing.upliftSubtype,
          notes: c.notes,
          collectionSource: "DATA",
          sheetStatus: "READY",
          sheetSource: "DATA",
          sheetReadAt: now,
          sheetCheckedAt: now,
          originalInvoiceNo: c.invoiceNo,
          invoiceNoNormalized: key,
          invoiceId,
          expectedQty: c.nop || null,
          customerName: stop.customerName,
          tripSheetId: trip.id,
          stopId: stop.id,
          status: "PENDING",
        },
        select: { id: true },
      });
      await tx.collectionLine.createMany({
        data: c.lines.map((l, i) => ({
          collectionId: created.id,
          lineNo: i + 1,
          itemCode: l.itemCode,
          shortName: l.shortName,
          description: l.description,
          qtyListed: l.qty,
          reasonCode,
          type: typing.type,
        })),
      });

      const what = c.invoiceNo ? `Collection ${collectionNo} against invoice ${c.invoiceNo}` : `Collection ${collectionNo}`;
      await noteOfficeEdit(
        tenantId,
        tx,
        trip.id,
        join
          ? `${what} added to stop ${stop.stopNumber} (${stop.customerName})`
          : `${what} added as stop ${stop.stopNumber} (${stop.customerName})`
      );
      return {
        collectionId: created.id,
        collectionNo,
        stopId: stop.id,
        stopNumber: stop.stopNumber,
        newStop: !join,
        customerName: stop.customerName,
        invoiceNo: c.invoiceNo,
      };
    });
  } catch (err) {
    if (err instanceof EditRefused) return err.result;
    throw err;
  }

  // A new stop gets its contact as a deploy's would (the receipt's email).
  if (added.newStop) {
    try {
      const [match] = await matchStopsToContacts(tenantId, [{ id: added.stopId, customerName: added.customerName }]);
      if (match?.status === "auto" && match.contactId) {
        await applyContactMatches(tenantId, [{ stopId: added.stopId, contactId: match.contactId }]);
      }
    } catch (err) {
      console.error("addCollectionToTrip: linking the contact failed:", err);
    }
  }

  await logAudit({
    action: "TRIP_EDIT",
    entity: "trip_sheet",
    entityId: trip.id,
    userName: by,
    details: `Collection ${added.collectionNo}${added.invoiceNo ? ` against ${added.invoiceNo}` : ""} (${plural(
      c.lines.length,
      "line"
    )}) added to ${trip.sourceFilename}${driver ? ` for driver ${driver.name}` : ""}: stop ${added.stopNumber}, ${added.customerName}`,
    metadata: { edit: "add_collection", collectionNo: added.collectionNo, invoiceNo: added.invoiceNo, newStop: added.newStop },
    tenantId,
  });

  return { ok: true, added };
}

// ─── Reorder ─────────────────────────────────────────────────────────────

/**
 * Put the stops still to do in a new order. `order` names every unlocked
 * stop on the run exactly once; done stops keep their numbers. A screen that
 * no longer matches the run (a stop signed, added or taken off since) is
 * refused, never half-applied.
 */
export async function reorderTripStops(
  tenantId: string,
  tripSheetId: string,
  order: string[],
  by: string
): Promise<EditResult<{ changed: boolean }>> {
  const db = scopedPrisma(tenantId);
  const trip = await db.tripSheet.findFirst({
    where: { id: tripSheetId },
    select: { id: true, sourceFilename: true, driverId: true },
  });
  if (!trip) return TRIP_NOT_FOUND;

  let summary: string | null;
  try {
    summary = await db.$transaction(async (tx) => {
      if (!(await lockTrip(tenantId, tx, trip.id))) throw new EditRefused(TRIP_NOT_FOUND);
      const stops = await tx.stop.findMany({
        where: { tripSheetId: trip.id },
        orderBy: { stopNumber: "asc" },
        select: EDIT_STOP_SELECT,
      });
      const numbers = planStopNumbers(stops, order);
      if (!numbers) throw new EditRefused(TRIP_CHANGED);
      const moves = stops.filter((s) => numbers.get(s.id) !== s.stopNumber);
      if (moves.length === 0) return null;
      for (const s of moves) {
        const moved = await tx.stop.updateMany({
          where: { id: s.id, tripSheetId: trip.id, ...STILL_TO_DO },
          data: { stopNumber: numbers.get(s.id)! },
        });
        if (moved.count !== 1) throw new EditRefused(TRIP_CHANGED);
      }
      // The next few in the new order — enough to drive on; the run shows the rest.
      const next = [...stops]
        .filter((s) => !isStopLocked(s))
        .sort((a, b) => numbers.get(a.id)! - numbers.get(b.id)!)
        .map((s) => `${numbers.get(s.id)} ${s.customerName}`);
      const shown = next.slice(0, REORDER_NOTE_STOPS);
      const text = `Stop order changed — now ${shown.join(" · ")}${
        next.length > shown.length ? ` · +${next.length - shown.length} more` : ""
      }`;
      await noteOfficeEdit(tenantId, tx, trip.id, text);
      return text;
    });
  } catch (err) {
    if (err instanceof EditRefused) return err.result;
    throw err;
  }
  if (!summary) return { ok: true, changed: false };

  await logAudit({
    action: "TRIP_EDIT",
    entity: "trip_sheet",
    entityId: trip.id,
    userName: by,
    details: `${trip.sourceFilename}: ${summary}`,
    metadata: { edit: "reorder" },
    tenantId,
  });
  return { ok: true, changed: true };
}

// ─── Vehicle ─────────────────────────────────────────────────────────────

/**
 * Change the run's vehicle. Its REGNO becomes the vehicle's registration, so
 * the run reads the same as one deployed with it. Only an active vehicle can
 * be chosen.
 */
export async function changeTripVehicle(
  tenantId: string,
  tripSheetId: string,
  vehicleId: string,
  by: string
): Promise<EditResult<{ changed: boolean; regNo: string }>> {
  const db = scopedPrisma(tenantId);
  const [trip, vehicle] = await Promise.all([
    db.tripSheet.findFirst({
      where: { id: tripSheetId },
      select: { id: true, sourceFilename: true, vehicleId: true, regNo: true },
    }),
    db.vehicle.findFirst({ where: { id: vehicleId }, select: { id: true, registration: true, isActive: true } }),
  ]);
  if (!trip) return TRIP_NOT_FOUND;
  if (!vehicle) return refuse(404, "VEHICLE_NOT_FOUND", "Vehicle not found");
  if (!vehicle.isActive) return refuse(400, "VEHICLE_INACTIVE", "That vehicle is deactivated.");
  if (trip.vehicleId === vehicle.id && trip.regNo === vehicle.registration) {
    return { ok: true, changed: false, regNo: vehicle.registration };
  }

  try {
    await db.$transaction(async (tx) => {
      if (!(await lockTrip(tenantId, tx, trip.id))) throw new EditRefused(TRIP_NOT_FOUND);
      await tx.tripSheet.updateMany({
        where: { id: trip.id },
        data: { vehicleId: vehicle.id, regNo: vehicle.registration },
      });
      await noteOfficeEdit(tenantId, tx, trip.id, `Vehicle changed to ${vehicle.registration}`);
    });
  } catch (err) {
    if (err instanceof EditRefused) return err.result;
    throw err;
  }

  await logAudit({
    action: "TRIP_EDIT",
    entity: "trip_sheet",
    entityId: trip.id,
    userName: by,
    details: `${trip.sourceFilename}: vehicle changed from ${trip.regNo || "none"} to ${vehicle.registration}`,
    metadata: { edit: "vehicle", from: trip.regNo ?? null, to: vehicle.registration },
    tenantId,
  });
  return { ok: true, changed: true, regNo: vehicle.registration };
}

// ─── Change a collection's type (session 11) ─────────────────────────────

export interface RetypeCollectionInput {
  collectionId: string;
  kind: CollectKind;
  /** Given: the notes replace the stored ones (a special request needs some). Absent: kept. */
  notes?: string | null;
}

/** The change as the trip card sends it: `{ collectionId, kind, notes? }`. */
export function readRetypeCollection(
  body: unknown
): { ok: true; value: RetypeCollectionInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const collectionId = typeof b.collectionId === "string" ? b.collectionId.trim() : "";
  if (!collectionId) return { ok: false, error: "Say which collection to change." };
  const kind = COLLECT_KINDS.find((k) => k.value === b.kind)?.value;
  if (!kind) return { ok: false, error: "Choose what is being collected." };
  if (b.notes === undefined) return { ok: true, value: { collectionId, kind } };
  if (b.notes !== null && typeof b.notes !== "string") return { ok: false, error: "The notes must be text." };
  const notes = typeof b.notes === "string" ? b.notes.trim() : "";
  if (notes.length > DRAFT_LIMITS.notes) return { ok: false, error: "The notes are too long." };
  return { ok: true, value: { collectionId, kind, notes: notes || null } };
}

/** The builder's kind, from what is stored. */
const storedKind = (type: string, upliftSubtype: string | null): CollectKind =>
  type === "CREDIT_RETURN" ? "CREDIT_RETURN" : ((upliftSubtype ?? "COMPANY_PARCEL") as CollectKind);

/**
 * The office says what a collection entered in Signex really is — Crates,
 * not a Parcel — while it is still to do (user decision 2026-12-10). Only a
 * custom one: a collection against an invoice is booked from that invoice's
 * lines and is always a credit return, and an Excel collection's type is the
 * sheet's. Its lines take the new type; a return reason belongs to a credit
 * return only, so it goes when the collection stops being one. The driver
 * is told, as for every office edit.
 */
export async function retypeTripCollection(
  tenantId: string,
  tripSheetId: string,
  input: RetypeCollectionInput,
  by: string
): Promise<EditResult<{ changed: boolean; collectionNo: string }>> {
  const db = scopedPrisma(tenantId);
  const trip = await db.tripSheet.findFirst({
    where: { id: tripSheetId },
    select: { id: true, sourceFilename: true },
  });
  if (!trip) return TRIP_NOT_FOUND;
  const typing = typingOf(input.kind);

  let done: { changed: boolean; collectionNo: string; from: CollectKind; stopNumber: number | null; customerName: string };
  try {
    done = await db.$transaction(async (tx) => {
      if (!(await lockTrip(tenantId, tx, trip.id))) throw new EditRefused(TRIP_NOT_FOUND);
      const c = await tx.collection.findFirst({
        where: { id: input.collectionId, tripSheetId: trip.id },
        select: {
          id: true,
          collectionNo: true,
          collectionSource: true,
          status: true,
          originalInvoiceNo: true,
          invoiceId: true,
          type: true,
          upliftSubtype: true,
          notes: true,
          customerName: true,
          stop: { select: { stopNumber: true, customerName: true } },
        },
      });
      if (!c) {
        throw new EditRefused(refuse(404, "COLLECTION_NOT_FOUND", "That collection is not on this run any more — it may have been removed."));
      }
      if (c.collectionSource !== "DATA") {
        throw new EditRefused(
          refuse(409, "SHEET_COLLECTION", `${c.collectionNo} was booked on the trip sheet; its type is the sheet's.`)
        );
      }
      if (c.originalInvoiceNo || c.invoiceId) {
        throw new EditRefused(
          refuse(
            409,
            "AGAINST_INVOICE",
            `${c.collectionNo} is booked against ${c.originalInvoiceNo ? `invoice ${c.originalInvoiceNo}` : "an invoice"}, so it is a credit return: its lines are the invoice's.`
          )
        );
      }
      if (c.status !== "PENDING") {
        throw new EditRefused(
          refuse(409, "COLLECTION_DONE", `The driver has already recorded ${c.collectionNo} — its type can no longer change.`)
        );
      }
      const notes = input.notes !== undefined ? input.notes : c.notes;
      if (input.kind === "SPECIAL_REQUEST" && !notes?.trim()) {
        throw new EditRefused(refuse(400, "NEEDS_NOTES", "A special request needs notes saying what to collect."));
      }

      const from = storedKind(c.type, c.upliftSubtype);
      const base = { collectionNo: c.collectionNo, from, stopNumber: c.stop?.stopNumber ?? null, customerName: c.stop?.customerName ?? c.customerName ?? "" };
      if (from === input.kind && (notes ?? null) === (c.notes ?? null)) return { changed: false, ...base };

      // Conditional on what was checked, so a driver confirming at this
      // moment leaves it as they recorded it.
      const res = await tx.collection.updateMany({
        where: { id: c.id, tripSheetId: trip.id, status: "PENDING", collectionSource: "DATA", originalInvoiceNo: null, invoiceId: null },
        data: { type: typing.type, upliftSubtype: typing.upliftSubtype, notes: notes ?? null },
      });
      if (res.count !== 1) throw new EditRefused(TRIP_CHANGED);
      await tx.collectionLine.updateMany({
        where: { collectionId: c.id },
        data: { type: typing.type, ...(typing.type === "CREDIT_RETURN" ? {} : { reasonCode: null }) },
      });

      const where = base.stopNumber != null ? ` at stop ${base.stopNumber} (${base.customerName})` : "";
      const what =
        from === input.kind
          ? `Collection ${c.collectionNo}${where}: notes changed`
          : `Collection ${c.collectionNo}${where} is now ${collectKindLabel(input.kind)}, not ${collectKindLabel(from)}`;
      await noteOfficeEdit(tenantId, tx, trip.id, what);
      return { changed: true, ...base };
    });
  } catch (err) {
    if (err instanceof EditRefused) return err.result;
    throw err;
  }

  if (done.changed) {
    await logAudit({
      action: "TRIP_EDIT",
      entity: "trip_sheet",
      entityId: trip.id,
      userName: by,
      details:
        done.from === input.kind
          ? `Collection ${done.collectionNo} on ${trip.sourceFilename}: notes changed`
          : `Collection ${done.collectionNo} on ${trip.sourceFilename}: ${collectKindLabel(done.from)} → ${collectKindLabel(input.kind)}`,
      metadata: { edit: "collection_type", collectionNo: done.collectionNo, from: done.from, to: input.kind, notesChanged: input.notes !== undefined },
      tenantId,
    });
  }
  return { ok: true, changed: done.changed, collectionNo: done.collectionNo };
}
