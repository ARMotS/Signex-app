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
import { signedKeysOf } from "./trip-draft";
import { ensureInvoices, scheduleInvoiceHeaders } from "./invoice-registry";
import { matchStopsToContacts, applyContactMatches } from "./contact-matcher";
import { companyKey } from "./courier-sheet";
import { lockInvoiceKeys, lockTrip, noteOfficeEdit } from "./trip-office-edits";
import {
  isStopLocked,
  placeNewStops,
  planStopNumbers,
  type AddDeliveryInput,
  type EditStop,
} from "./trip-edit-rules";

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
      const fresh = newStops.map((s, i) => ({ ref: `new:${i}`, customerName: s.customerName, stop: s }));
      const order = placeNewStops(
        stops.filter((s) => !isStopLocked(s)),
        fresh,
        (name) => companyKey(name)
      );
      const planned: EditStop[] = [
        ...stops,
        ...fresh.map((f) => ({ id: f.ref, stopNumber: 0, invoiceNumber: f.stop.invoiceNumber, status: "PENDING" })),
      ];
      const numbers = planStopNumbers(planned, order);
      if (!numbers) throw new EditRefused(TRIP_CHANGED);

      // Existing stops make room (still to do only — a stop done since the
      // read above fails the whole edit), then the new ones go in.
      for (const s of stops) {
        const n = numbers.get(s.id)!;
        if (n === s.stopNumber) continue;
        const moved = await tx.stop.updateMany({
          where: { id: s.id, tripSheetId: trip.id, ...STILL_TO_DO },
          data: { stopNumber: n },
        });
        if (moved.count !== 1) throw new EditRefused(TRIP_CHANGED);
      }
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
