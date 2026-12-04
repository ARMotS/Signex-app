/**
 * Trip sheet data — PostgreSQL via Prisma.
 * Each trip sheet is assigned to a specific driver and contains stops.
 * Operations include eager loading of related stops.
 *
 * Every function takes `tenantId` as its first argument and it is REQUIRED.
 * It used to be optional on the read paths, which meant an omitted argument
 * silently returned every tenant's data.
 */

import { scopedPrisma } from "./db-scoped";
import { collectionReasonLines, type ReasonLine } from "./collection-confirm";
import { logAudit } from "./audit";
import { Prisma, StopStatus as PrismaStopStatus, type TripSource } from "@prisma/client";
import type {
  CollectionStatus,
  CollectionType,
  UpliftSubtype,
} from "@prisma/client";
import { isTerminalStatus, removeSettledOriginals } from "./collections";
import { moveToProcessed } from "./trip-sheet-folder";
import { mapWithConcurrency } from "./concurrency";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo, normalizedInvoiceNoOrNull, type InvoiceNoPattern } from "./invoice-number";
import { ensureInvoices, scheduleInvoiceHeaders } from "./invoice-registry";
import { scheduleCollectionSheets } from "./collection-sheet-sync";
import { vehicleIdForRegNo } from "./vehicles";
import { readOfficeEdits, type OfficeEdit } from "./trip-edit-rules";
import { lockInvoiceKeys, lockTrip } from "./trip-office-edits";
import { findAlreadyOnRun, type AlreadyOnRunInvoice } from "./trip-parser";

/** A completion that finds the run changed under its lock; rolls the archive back. */
class CompletionRefused extends Error {}

/**
 * A delivery that went out on another run between the deploy's
 * ALREADY_ON_RUN gate and its save (found under the invoice's lock). Nothing
 * of this trip is written; the deploy paths answer 409 ALREADY_ON_RUN.
 */
export class AlreadyOnRunRace extends Error {
  /** Runs the same deploy saved before this one was refused (several drivers): live. */
  deployed: { id: string; driverName: string }[] = [];
  constructor(readonly invoices: AlreadyOnRunInvoice[]) {
    super("ALREADY_ON_RUN");
  }
}

export type StopStatus = "PENDING" | "IN_PROGRESS" | "SIGNED";

/**
 * One collection hanging off a stop.
 *
 * A collection is the mirror image of a delivery: goods going back with the
 * driver, signed for the same way. It lives on the stop rather than beside it
 * so a driver sees one visit to one address with two lists — Deliveries and
 * Collections — instead of two unrelated jobs at the same place.
 */
export interface TripCollection {
  id: string;
  collectionNo: string;
  type: CollectionType;
  /**
   * PDF: the office's sheet (matched by filename, read into lines). DATA:
   * entered in Signex — its lines come with it and nothing is looked for.
   */
  collectionSource?: "PDF" | "DATA";
  upliftSubtype?: UpliftSubtype | null;
  notes?: string | null;
  originalInvoiceNo?: string | null;
  /**
   * The invoice folder's PDF for originalInvoiceNo, if the preview found one.
   * Parse-time only — not a Collection column. Tells the deploy that the
   * invoice is on file, so it is not registered as a stub.
   */
  originalInvoiceFile?: string | null;
  status: CollectionStatus | string;
  exceptionReason?: string | null;
  expectedQty?: number | null;
  collectedQty?: number | null;
  /** The pending document matched out of Collections/Pending, if any */
  sourceFileId?: string | null;
  sourceFilePath?: string | null;
  /** The stamped output in Collections/Signed, once the driver has closed it */
  signedFileId?: string | null;
  signedFilePath?: string | null;
  /** The signed receipt contains the office's sheet (officeSheetDiscarded). */
  signedIncludesSource?: boolean;
  signedByName?: string | null;
  collectedAt?: Date | null;
  driverId?: string | null;
  /** Whether the office's sheet has been read into lines (lib/collection-sheet.ts). */
  sheetStatus?: "MISSING" | "READY" | "NEEDS_REVIEW";
  sheetIssues?: { code: string; level: "review" | "warning"; message: string }[] | null;
  /** What the office's sheet lists — the driver brings these back. Never priced. */
  lines?: TripCollectionLine[];
  /** The driver recorded "Not as listed". */
  hasVariance?: boolean;
  failReason?: string | null;
  /** Why the last attempt to read the office's sheet failed, if it did. */
  sheetError?: string | null;
  /** The office's decision on a CR that came back (collection-confirm.ts). */
  creditReview?: "APPROVED" | "REJECTED" | null;
  creditReviewReason?: string | null;
  creditReviewedBy?: string | null;
  creditReviewedAt?: Date | null;
}

export interface TripCollectionLine {
  lineNo: number;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qtyListed: number;
  reasonCode: string | null;
  type: CollectionType;
  /** Set at the door; null until the collection has an outcome. */
  qtyCollected?: number | null;
  diffReason?: string | null;
  diffNote?: string | null;
  /** Handed over but not on the sheet. */
  isExtra?: boolean;
}

export interface TripStop {
  id: string;
  stopNumber: number;
  /** Empty on a collection-only stop — nothing is being delivered there. */
  invoiceNumber: string;
  customerName: string;
  address: string;
  nop: number;
  invoiceFile?: string | null;
  status: string;
  signedAt?: Date | null;
  emailSentAt?: Date | null;
  emailStatus?: string;
  emailError?: string | null;
  emailAttempts?: number;
  contact?: { email?: string | null };
  collections?: TripCollection[];
  /** Lines of this invoice the customer refused — see lib/stop-removal.ts. */
  rejectedLines?: TripRejectedLine[];
}

export interface TripRejectedLine {
  id: string;
  description: string;
  quantity: number | null;
  reason: string;
  recordedBy: string;
  createdAt: Date;
}

/** An invoice taken off this run before it was signed — see RemovedStop. */
export interface TripRemovedStop {
  id: string;
  stopNumber: number;
  invoiceNumber: string;
  customerName: string;
  source: string;
  reason: string;
  removedBy: string;
  removedAt: Date;
  keptForCollections: boolean;
}

/** A collection taken off this run before the driver got to it — see RemovedCollection. */
export interface TripRemovedCollection {
  id: string;
  stopNumber: number;
  collectionNo: string;
  customerName: string;
  reason: string;
  removedBy: string;
  removedAt: Date;
  stopRemoved: boolean;
}

/** A stop moved between drivers' runs — see ReallocatedStop. */
export interface TripReallocation {
  id: string;
  fromTripSheetId: string;
  toTripSheetId: string;
  fromDriverName: string;
  toDriverName: string;
  fromStopNumber: number;
  toStopNumber: number;
  invoiceNumber: string;
  customerName: string;
  reason: string | null;
  reallocatedBy: string;
  reallocatedAt: Date;
}

/**
 * Whether a stop's delivery is finished. A stop with no invoice number has
 * nothing to deliver — a collection-only stop, or one whose invoice was taken
 * off the run — so only its collections decide it. Mirrors isStopDone on the
 * driver's run sheet.
 */
export function isDeliveryDone(stop: { invoiceNumber: string; status: string }): boolean {
  return !stop.invoiceNumber || stop.status === "SIGNED";
}

export interface TripSheet {
  id: string;
  driverId: string;
  driverName: string;
  regNo: string;
  status: "ACTIVE" | "QUEUED";
  uploadedAt: Date;
  uploadedBy: string;
  sourceFilename: string;
  /** EXCEL (a Trip program sheet) or MANUAL (built in Signex, named by its SX- number). */
  source: TripSource;
  /** The fleet vehicle, when the run names one (a manual trip always does). */
  vehicleId?: string | null;
  /** What the office changed after the run went out, oldest first (lib/trip-office-edits.ts). */
  officeEdits?: OfficeEdit[];
  stops: TripStop[];
  /** Invoices the office took off this run before they were signed. */
  removedStops?: TripRemovedStop[];
  /** Collections the office took off this run before they were collected. */
  removedCollections?: TripRemovedCollection[];
  /** Stops moved off this run to another driver. */
  reallocatedOut?: TripReallocation[];
  /** Stops this run received from another driver's run. */
  reallocatedIn?: TripReallocation[];
}

/** One frozen stop inside a CompletedTripSheet.stops snapshot. */
export interface ArchivedStop {
  stopNumber: number;
  invoiceNumber: string;
  customerName: string;
  address: string;
  nop: number;
  signedAt: string | null;
  /** Absent on snapshots taken before the signer's name was captured. */
  signedByName?: string | null;
  /** The signed PDF's filename, for resending. Absent on older snapshots. */
  invoiceFile?: string | null;
  emailStatus: string;
  /** Lines the customer refused. Absent on snapshots taken before rejections. */
  rejectedLines?: { description: string; quantity: number | null; reason: string }[];
  /** Resends from the archive that went out — not part of the frozen JSON;
   *  joined in from ArchivedEmailResend by getCompletedTripSheets. */
  resends?: number;
  lastResentAt?: string | null;
}

/**
 * One frozen collection inside a CompletedTripSheet.collections snapshot.
 *
 * Carries both file references on purpose. The Collection row cascades away
 * with the trip sheet, so this is the only record left of where the stamped PDF
 * and the original document went — and the archive view offers both. A
 * NOT_AVAILABLE collection has no signed file and still belongs here: "we went
 * and it was not there" is part of a complete record.
 */
export interface ArchivedCollection {
  /**
   * The Collection row, which outlives the trip (detached at completion).
   * Absent on snapshots taken before collections were kept.
   */
  collectionId?: string;
  collectionNo: string;
  type: string;
  upliftSubtype: string | null;
  originalInvoiceNo: string | null;
  status: string;
  exceptionReason: string | null;
  notes: string | null;
  expectedQty: number | null;
  collectedQty: number | null;
  customerName: string;
  stopNumber: number | null;
  signedByName: string | null;
  collectedAt: string | null;
  sourceFilePath: string | null;
  signedFileId: string | null;
  signedFilePath: string | null;
  /** Added when read, from the row: not frozen, and absent on very old snapshots. */
  signedIncludesSource?: boolean;
  /** Absent on snapshots taken before receipts were emailed. */
  emailStatus?: string | null;
  /** The driver recorded "Not as listed". Absent before confirm-by-exception. */
  hasVariance?: boolean;
  failReason?: string | null;
  /** Items on the sheet / items that came back; null when the sheet was never read. */
  itemsListed?: number | null;
  itemsCollected?: number | null;
  /** The office's decision on a CR that came back. Absent before approvals. */
  creditReview?: "APPROVED" | "REJECTED" | null;
  creditReviewReason?: string | null;
  creditReviewedBy?: string | null;
}

export interface CompletedTripSheet {
  id: string;
  tripSheetId: string;
  driverId: string;
  driverName: string;
  regNo: string;
  sourceFilename: string;
  source: TripSource;
  archivedFile: string | null;
  uploadedAt: Date;
  uploadedBy: string;
  completedAt: Date;
  completedBy: string | null;
  totalStops: number;
  signedStops: number;
  totalCollections: number;
  collectedCollections: number;
  stops: ArchivedStop[];
  collections: ArchivedCollection[];
  /** Invoices taken off this run before it closed. Joined from RemovedStop. */
  removedStops: TripRemovedStop[];
  /** Collections taken off this run before it closed. Joined from RemovedCollection. */
  removedCollections: TripRemovedCollection[];
  /** Stops handed to another driver before it closed. */
  reallocatedOut: TripReallocation[];
  /** Stops it took over from another driver's run. */
  reallocatedIn: TripReallocation[];
}

// ─── Trip Sheet Operations ────────────────────────────────────────────────

/**
 * Save a new trip sheet for a driver.
 * All trip sheets are immediately ACTIVE — drivers can have multiple active sheets.
 */
export async function saveTripSheet(
  tenantId: string,
  trip: {
    driverId: string;
    driverName: string;
    regNo: string;
    uploadedBy: string;
    sourceFilename: string;
    stops: (Omit<TripStop, "id"> & { collections?: Omit<TripCollection, "id">[] })[];
    /** The saved import template that read the sheet; absent for the built-in layout. */
    importTemplateId?: string | null;
    mappingSnapshot?: Prisma.InputJsonValue;
    /** MANUAL for a trip built in Signex; the column's EXCEL default otherwise. */
    source?: TripSource;
    /**
     * A manual trip's vehicle, chosen in the builder. Checked to be this
     * scope's by the composite FK. Absent, the sheet's REGNO decides.
     */
    vehicleId?: string;
    /**
     * Runs the same deploy saved just before this one (a sheet's other
     * drivers): left out of the ALREADY_ON_RUN re-check, as the gate never
     * saw them — a sheet may list one invoice under two drivers.
     */
    deployedWith?: string[];
  }
): Promise<TripSheet> {
  const db = scopedPrisma(tenantId);
  const status: "ACTIVE" | "QUEUED" = "ACTIVE";
  const pattern = await readInvoiceNoPattern(tenantId);

  // Register every invoice this run touches BEFORE anything of the run is
  // written, so a failure here leaves no half-saved trip. Delivery invoices
  // come first (their row names the customer); a collection's invoice that is
  // not on file becomes a stub, so the chain still has an anchor.
  const knownCustomer = (name: string) => (name && name !== "Unknown" ? name : null);
  const invoiceIds = await ensureInvoices(
    tenantId,
    [
      ...trip.stops
        .filter((stop) => stop.invoiceNumber)
        .map((stop) => ({
          invoiceNo: stop.invoiceNumber,
          pdfFilename: stop.invoiceFile ?? null,
          customerName: knownCustomer(stop.customerName),
        })),
      ...trip.stops.flatMap((stop) =>
        (stop.collections ?? [])
          .filter((c) => c.originalInvoiceNo)
          .map((c) => ({
            invoiceNo: c.originalInvoiceNo!,
            pdfFilename: c.originalInvoiceFile ?? null,
            customerName: knownCustomer(stop.customerName),
            stubIfNew: true,
          }))
      ),
    ],
    pattern
  );

  // REGNO stays exactly what the sheet said; when it names one of this scope's
  // vehicles the trip is linked to it as well. Never a warning, never required.
  const vehicleId = trip.vehicleId ?? (await vehicleIdForRegNo(tenantId, trip.regNo));

  // Stop numbers are unique within a sheet (both deploy paths renumber them
  // 1..n), so they are what the preview rows are joined back to their
  // persisted stops by. A stop number that does not come back is a caller bug:
  // saying so beats writing a collection with no stop, or dropping it — a
  // collection the driver never sees is goods left at a customer with no record.
  const stopNumbers = new Set<number>();
  for (const stop of trip.stops) {
    if ((stop.collections?.length ?? 0) > 0 && stopNumbers.has(stop.stopNumber)) {
      throw new Error(
        `saveTripSheet: stop number ${stop.stopNumber} carries collections but is not unique — stop numbers must be unique within a sheet`
      );
    }
    stopNumbers.add(stop.stopNumber);
  }

  // A DATA collection's lines, by its number (unique on the trip).
  const dataLines = new Map(
    trip.stops.flatMap((stop) =>
      (stop.collections ?? [])
        .filter((c) => c.collectionSource === "DATA" && (c.lines?.length ?? 0) > 0)
        .map((c) => [c.collectionNo, c.lines!] as const)
    )
  );

  // The trip, its stops, its collections and their lines in ONE transaction:
  // a run that went live without its collections would be reported deployed
  // (a manual trip's draft — the only other record of them — is then deleted),
  // and a collection marked READY must never stand without its lines.
  const now = new Date();
  const { created, stops, collections } = await db.$transaction(async (tx) => {
    // The deploy's ALREADY_ON_RUN gate ran before this, outside any lock: under
    // the lock every path that puts an invoice on a run or a draft takes, look
    // again, so two deploys (or a deploy and an Add invoices) of one invoice
    // at the same moment cannot both put it out.
    const delivering = trip.stops.filter((s) => s.invoiceNumber);
    if (delivering.length > 0) {
      await lockInvoiceKeys(
        tenantId,
        tx,
        delivering.flatMap((s) => normalizedInvoiceNoOrNull(s.invoiceNumber, pattern) ?? [])
      );
      // The gate's own rule (findAlreadyOnRun), so the two never disagree.
      const onRun = await findAlreadyOnRun(
        tx,
        delivering.map((s) => s.invoiceNumber),
        pattern,
        { exceptTripIds: trip.deployedWith }
      );
      if (onRun.length > 0) throw new AlreadyOnRunRace(onRun);
    }

    // The scoped client stamps tenantId on the sheet AND on the nested stops.
    const created = await tx.tripSheet.create({
      data: {
        sourceFilename: trip.sourceFilename,
        uploadedBy: trip.uploadedBy,
        driverId: trip.driverId,
        regNo: trip.regNo || null,
        vehicleId,
        status,
        ...(trip.source ? { source: trip.source } : {}),
        importTemplateId: trip.importTemplateId ?? null,
        ...(trip.mappingSnapshot !== undefined ? { mappingSnapshot: trip.mappingSnapshot } : {}),
        stops: {
          create: trip.stops.map((stop) => ({
            stopNumber: stop.stopNumber,
            invoiceNumber: stop.invoiceNumber,
            invoiceNoNormalized: normalizedInvoiceNoOrNull(stop.invoiceNumber, pattern),
            customerName: stop.customerName,
            address: stop.address || "",
            nop: stop.nop || 0,
            invoiceFile: stop.invoiceFile,
            status: (stop.status || "PENDING") as PrismaStopStatus,
          })),
        },
      },
    });

    const stops = await tx.stop.findMany({
      where: { tripSheetId: created.id },
      orderBy: { stopNumber: "asc" },
    });

    // Collections are written after the stops rather than nested inside them:
    // Collection carries composite foreign keys to BOTH the trip sheet and the
    // stop, and a nested create under Stop has no way to name the trip sheet
    // that is being created in the same statement.
    const stopIdByNumber = new Map(stops.map((s) => [s.stopNumber, s.id]));
    const collectionRows = trip.stops.flatMap((stop) =>
      (stop.collections ?? []).map((collection) => ({
        collectionNo: collection.collectionNo,
        type: collection.type,
        upliftSubtype: collection.upliftSubtype ?? null,
        notes: collection.notes ?? null,
        // DATA: its lines arrive with it (written below), so it is READY as
        // deployed and never looked for in the collections folder.
        ...(collection.collectionSource === "DATA"
          ? {
              collectionSource: "DATA" as const,
              sheetStatus: (collection.lines?.length ? "READY" : "MISSING") as "READY" | "MISSING",
              sheetSource: "DATA",
              sheetReadAt: now,
              sheetCheckedAt: now,
            }
          : {}),
        originalInvoiceNo: collection.originalInvoiceNo ?? null,
        invoiceNoNormalized: normalizedInvoiceNoOrNull(collection.originalInvoiceNo, pattern),
        invoiceId:
          invoiceIds.get(normalizedInvoiceNoOrNull(collection.originalInvoiceNo, pattern) ?? "") ?? null,
        exceptionReason: null,
        expectedQty: collection.expectedQty ?? null,
        sourceFileId: collection.sourceFileId ?? null,
        sourceFilePath: collection.sourceFilePath ?? null,
        // Copied now so the row still names its customer after completion has
        // detached it from the stop.
        customerName: stop.customerName || null,
        tripSheetId: created.id,
        stopId: stopIdByNumber.get(stop.stopNumber)!,
      }))
    );
    if (collectionRows.some((c) => !c.stopId)) {
      throw new Error("saveTripSheet: a stop carrying collections did not persist");
    }

    let collections: Awaited<ReturnType<typeof tx.collection.findMany>> = [];
    if (collectionRows.length > 0) {
      await tx.collection.createMany({ data: collectionRows });
      collections = await tx.collection.findMany({
        where: { tripSheetId: created.id },
        orderBy: { collectionNo: "asc" },
      });
      const lineRows = collections.flatMap((c) =>
        (dataLines.get(c.collectionNo) ?? []).map((l, idx) => ({
          collectionId: c.id,
          lineNo: idx + 1,
          itemCode: l.itemCode,
          shortName: l.shortName,
          description: l.description,
          qtyListed: l.qtyListed,
          reasonCode: l.reasonCode,
          type: l.type,
        }))
      );
      if (lineRows.length > 0) await tx.collectionLine.createMany({ data: lineRows });
    }
    return { created, stops, collections };
  });

  // Date and customer off each new invoice's PDF, after the response.
  scheduleInvoiceHeaders(tenantId, { ids: [...invoiceIds.values()], limit: 50 });
  // Each office sheet (PDF collections only), read into lines after the response.
  if (collections.some((c) => c.collectionSource === "PDF")) {
    scheduleCollectionSheets(tenantId, { tripSheetIds: [created.id], minIntervalMs: 0 });
  }

  const collectionsByStop = new Map<string, typeof collections>();
  for (const collection of collections) {
    if (!collection.stopId) continue; // just created on this trip — always attached
    const existing = collectionsByStop.get(collection.stopId) || [];
    existing.push(collection);
    collectionsByStop.set(collection.stopId, existing);
  }

  await logAudit({
    action: "UPLOAD",
    entity: "trip_sheet",
    entityId: created.id,
    userName: trip.uploadedBy,
    details: `Trip sheet deployed: ${trip.sourceFilename} for driver ${trip.driverName} (${trip.stops.length} stops${
      collections.length ? `, ${collections.length} collections` : ""
    })`,
    tenantId,
  });

  return {
    id: created.id,
    driverId: created.driverId,
    driverName: trip.driverName,
    regNo: trip.regNo,
    status,
    uploadedAt: created.date,
    uploadedBy: created.uploadedBy,
    sourceFilename: created.sourceFilename,
    source: created.source,
    stops: stops.map((s) =>
      mapStop({ ...s, collections: collectionsByStop.get(s.id) })
    ),
  };
}

/**
 * Exactly the columns mapStop / mapCollection read, for every trip list: the
 * dispatcher's trip view, the dashboard and each driver's run sheet.
 *
 * Selected, not `include`d: whole rows carry every signed stop's
 * `signatureData` and every collection's `signature` — full-size PNG data
 * URLs that the mappers drop. A branch's live runs held ~17 MB of them, read
 * out of Postgres on each dashboard and trip-sheet refresh to send ~0.5 MB.
 */
const TRIP_COLLECTION_SELECT = {
  id: true,
  collectionNo: true,
  type: true,
  upliftSubtype: true,
  collectionSource: true,
  notes: true,
  originalInvoiceNo: true,
  status: true,
  exceptionReason: true,
  expectedQty: true,
  collectedQty: true,
  sourceFileId: true,
  sourceFilePath: true,
  signedFileId: true,
  signedFilePath: true,
  signedIncludesSource: true,
  signedByName: true,
  collectedAt: true,
  driverId: true,
  sheetStatus: true,
  sheetIssues: true,
  hasVariance: true,
  failReason: true,
  sheetError: true,
  creditReview: true,
  creditReviewReason: true,
  creditReviewedBy: true,
  creditReviewedAt: true,
  // The office sheet's lines: small, never priced, read by the trip view.
  lines: {
    orderBy: { lineNo: "asc" },
    select: {
      lineNo: true,
      itemCode: true,
      shortName: true,
      description: true,
      qtyListed: true,
      reasonCode: true,
      type: true,
      qtyCollected: true,
      diffReason: true,
      diffNote: true,
      isExtra: true,
    },
  },
} satisfies Prisma.CollectionSelect;

const TRIP_STOP_SELECT = {
  id: true,
  tripSheetId: true,
  stopNumber: true,
  invoiceNumber: true,
  customerName: true,
  address: true,
  nop: true,
  invoiceFile: true,
  status: true,
  signedAt: true,
  emailSentAt: true,
  emailStatus: true,
  emailError: true,
  emailAttempts: true,
  contact: { select: { email: true } },
  // A stop's collections travel with it everywhere a stop is read. The
  // driver's run sheet, the dispatcher's trip view and the completion
  // guard all need them, and a stop whose collections were silently
  // absent would look finished when it is not.
  collections: { orderBy: { collectionNo: "asc" }, select: TRIP_COLLECTION_SELECT },
  // Lines the customer refused — the driver must not hand them over.
  rejectedLines: {
    orderBy: { createdAt: "asc" },
    select: { id: true, description: true, quantity: true, reason: true, recordedBy: true, createdAt: true },
  },
} satisfies Prisma.StopSelect;

/**
 * Whether this scope has ever had a manual trip (live, or in the completed
 * archive). The trip lists show the source badge and filter only then, so a
 * branch that only ever imports Trip program sheets sees no change. `live` is
 * the trips the caller already read.
 */
export async function hasManualTrips(tenantId: string, live: { source: TripSource }[]): Promise<boolean> {
  if (live.some((t) => t.source === "MANUAL")) return true;
  const archived = await scopedPrisma(tenantId).completedTripSheet.findFirst({
    where: { source: "MANUAL" },
    select: { id: true },
  });
  return archived !== null;
}

/**
 * Get all trip sheets in a scope, with their stops.
 */
export async function getAllTripSheets(tenantId: string): Promise<TripSheet[]> {
  const db = scopedPrisma(tenantId);

  const trips = await db.tripSheet.findMany({
    orderBy: { date: "desc" },
  });

  if (trips.length === 0) return [];

  const driverIds = [...new Set(trips.map((t) => t.driverId))];
  const [drivers, allStops] = await Promise.all([
    db.driver.findMany({
      where: { id: { in: driverIds } },
      select: { id: true, name: true },
    }),
    db.stop.findMany({
      where: { tripSheetId: { in: trips.map((t) => t.id) } },
      orderBy: { stopNumber: "asc" },
      select: TRIP_STOP_SELECT,
    }),
  ]);

  const driverMap = new Map(drivers.map((d) => [d.id, d]));
  const [removedByTrip, realloc, removedCollectionsByTrip] = await Promise.all([
    loadRemovedStops(tenantId, trips.map((t) => t.id)),
    loadReallocations(tenantId, trips.map((t) => t.id)),
    loadRemovedCollections(tenantId, trips.map((t) => t.id)),
  ]);
  const stopsByTrip = new Map<string, typeof allStops>();
  for (const stop of allStops) {
    const existing = stopsByTrip.get(stop.tripSheetId) || [];
    existing.push(stop);
    stopsByTrip.set(stop.tripSheetId, existing);
  }

  return trips.map((t) => {
    const driver = driverMap.get(t.driverId);
    return {
      id: t.id,
      driverId: t.driverId,
      driverName: driver?.name || "Unknown",
      regNo: t.regNo || "",
      status: t.status as "ACTIVE" | "QUEUED",
      uploadedAt: t.date,
      uploadedBy: t.uploadedBy,
      sourceFilename: t.sourceFilename,
      source: t.source,
      vehicleId: t.vehicleId,
      officeEdits: readOfficeEdits(t.officeEdits),
      stops: (stopsByTrip.get(t.id) || []).map(mapStop),
      removedStops: removedByTrip.get(t.id) ?? [],
      removedCollections: removedCollectionsByTrip.get(t.id) ?? [],
      reallocatedOut: realloc.out.get(t.id) ?? [],
      reallocatedIn: realloc.inbound.get(t.id) ?? [],
    };
  });
}

/**
 * Get one trip sheet by id, or null if it isn't in this scope.
 */
export async function getTripSheet(
  tenantId: string,
  tripId: string
): Promise<TripSheet | null> {
  const db = scopedPrisma(tenantId);

  const trip = await db.tripSheet.findFirst({ where: { id: tripId } });
  if (!trip) return null;

  const [driver, stops] = await Promise.all([
    db.driver.findFirst({
      where: { id: trip.driverId },
      select: { name: true },
    }),
    db.stop.findMany({
      where: { tripSheetId: trip.id },
      orderBy: { stopNumber: "asc" },
      select: TRIP_STOP_SELECT,
    }),
  ]);

  return {
    id: trip.id,
    driverId: trip.driverId,
    driverName: driver?.name || "Unknown",
    regNo: trip.regNo || "",
    status: trip.status as "ACTIVE" | "QUEUED",
    uploadedAt: trip.date,
    uploadedBy: trip.uploadedBy,
    sourceFilename: trip.sourceFilename,
    source: trip.source,
    vehicleId: trip.vehicleId,
    officeEdits: readOfficeEdits(trip.officeEdits),
    stops: stops.map(mapStop),
    removedStops: (await loadRemovedStops(tenantId, [trip.id])).get(trip.id) ?? [],
    ...(await loadReallocations(tenantId, [trip.id]).then((r) => ({
      reallocatedOut: r.out.get(trip.id) ?? [],
      reallocatedIn: r.inbound.get(trip.id) ?? [],
    }))),
  };
}

/**
 * Get all trip sheets for a specific driver (active first, then queued by date).
 */
export async function getTripSheetsForDriver(
  tenantId: string,
  driverId: string
): Promise<TripSheet[]> {
  const db = scopedPrisma(tenantId);

  const trips = await db.tripSheet.findMany({
    where: { driverId },
    orderBy: [{ status: "asc" }, { date: "asc" }],
  });

  if (trips.length === 0) return [];

  const [driver, allStops] = await Promise.all([
    db.driver.findFirst({
      where: { id: driverId },
      select: { name: true },
    }),
    db.stop.findMany({
      where: { tripSheetId: { in: trips.map((t) => t.id) } },
      orderBy: { stopNumber: "asc" },
      select: TRIP_STOP_SELECT,
    }),
  ]);

  const stopsByTrip = new Map<string, typeof allStops>();
  for (const stop of allStops) {
    const existing = stopsByTrip.get(stop.tripSheetId) || [];
    existing.push(stop);
    stopsByTrip.set(stop.tripSheetId, existing);
  }

  // The driver is told which stops the office took off and why — otherwise
  // they simply vanish, and a run whose rest was rejected looks unfinished
  // rather than done. Keyed to this driver's own trip ids.
  const [removedByTrip, realloc] = await Promise.all([
    loadRemovedStops(tenantId, trips.map((t) => t.id)),
    loadReallocations(tenantId, trips.map((t) => t.id)),
  ]);

  return trips.map((t) => ({
    id: t.id,
    driverId: t.driverId,
    driverName: driver?.name || "Unknown",
    regNo: t.regNo || "",
    status: t.status as "ACTIVE" | "QUEUED",
    uploadedAt: t.date,
    uploadedBy: t.uploadedBy,
    sourceFilename: t.sourceFilename,
    source: t.source,
    vehicleId: t.vehicleId,
    officeEdits: readOfficeEdits(t.officeEdits),
    stops: (stopsByTrip.get(t.id) || []).map(mapStop),
    removedStops: removedByTrip.get(t.id) ?? [],
    reallocatedOut: realloc.out.get(t.id) ?? [],
    reallocatedIn: realloc.inbound.get(t.id) ?? [],
  }));
}

/**
 * Get the active trip sheet for a specific driver (backwards compat).
 */
export async function getTripSheetForDriver(
  tenantId: string,
  driverId: string
): Promise<TripSheet | null> {
  const sheets = await getTripSheetsForDriver(tenantId, driverId);
  return sheets.find((s) => s.status === "ACTIVE") || sheets[0] || null;
}

/**
 * Get all stops from the active trip sheet for a specific driver.
 */
export async function getStopsForDriver(
  tenantId: string,
  driverId: string
): Promise<TripStop[]> {
  const trip = await getTripSheetForDriver(tenantId, driverId);
  return trip?.stops || [];
}

/** Longest signer name kept; the PDF stamp has one line for it. */
export const SIGNER_NAME_MAX = 80;

/**
 * Tidy the name a customer typed beside their signature: trimmed, inner
 * whitespace collapsed, capped. Blank reads as "not given" (null).
 */
export function normalizeSignerName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim().slice(0, SIGNER_NAME_MAX);
  return name || null;
}

/**
 * Update a stop's status. A stop id from another scope is "not found".
 */
export async function updateStopStatus(
  tenantId: string,
  stopId: string,
  status: StopStatus,
  signatureData?: string,
  signedByName?: string | null
): Promise<{ success: boolean; error?: string }> {
  try {
    const db = scopedPrisma(tenantId);

    const stop = await db.stop.findFirst({ where: { id: stopId } });

    if (!stop) {
      return { success: false, error: "Stop not found" };
    }

    await db.stop.update({
      where: { id: stopId },
      data: {
        status: status as PrismaStopStatus,
        ...(status === "SIGNED" && { signedAt: new Date() }),
        ...(signatureData && { signatureData }),
        ...(status === "SIGNED" && signedByName && { signedByName }),
      },
    });

    // Get driver info for audit log
    const tripSheet = await db.tripSheet.findFirst({
      where: { id: stop.tripSheetId },
    });
    const driver = tripSheet
      ? await db.driver.findFirst({ where: { id: tripSheet.driverId } })
      : null;

    await logAudit({
      action: status === "SIGNED" ? "SIGN" : "STATUS_CHANGE",
      entity: "stop",
      entityId: stopId,
      userName: driver?.name || "Unknown",
      details: `Stop ${stop.stopNumber} (${stop.invoiceNumber}) → ${status}`,
      tenantId,
    });

    return { success: true };
  } catch (err) {
    console.error("Failed to update stop status:", err);
    return { success: false, error: "Failed to update stop" };
  }
}

/**
 * Delete a trip sheet by ID.
 */
export async function deleteTripSheet(
  tenantId: string,
  tripId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const db = scopedPrisma(tenantId);

    const trip = await db.tripSheet.findFirst({ where: { id: tripId } });

    if (!trip) {
      return { success: false, error: "Trip sheet not found" };
    }

    const driver = await db.driver.findFirst({ where: { id: trip.driverId } });

    await db.tripSheet.delete({ where: { id: tripId } });

    await logAudit({
      action: "STATUS_CHANGE",
      entity: "trip_sheet",
      entityId: tripId,
      userName: trip.uploadedBy,
      details: `Trip sheet deleted for driver ${driver?.name || "Unknown"}`,
      tenantId,
    });

    return { success: true };
  } catch (err) {
    console.error("Failed to delete trip sheet:", err);
    return { success: false, error: "Failed to delete trip sheet" };
  }
}

/**
 * Complete a trip sheet: verify all stops are SIGNED, move the source file
 * to the processed/ subfolder, snapshot it into the archive, and delete the
 * trip sheet from the DB.
 * Returns { success, error?, archivedFile? }.
 */
export async function completeTripSheet(
  tenantId: string,
  tripId: string,
  completedBy?: string
): Promise<{ success: boolean; error?: string; archivedFile?: string | null }> {
  try {
    const db = scopedPrisma(tenantId);

    const trip = await db.tripSheet.findFirst({ where: { id: tripId } });

    if (!trip) {
      return { success: false, error: "Trip sheet not found" };
    }

    // Verify every delivery is signed. A stop with no invoice number has
    // nothing to sign (collection-only, or its invoice was taken off the run)
    // — it used to count as unsigned forever, so such a trip could never close.
    const [stops, removedCount, reallocatedCount, removedCollectionCount] = await Promise.all([
      db.stop.findMany({
        where: { tripSheetId: tripId },
        orderBy: { stopNumber: "asc" },
        include: { rejectedLines: { orderBy: { createdAt: "asc" } } },
      }),
      db.removedStop.count({ where: { tripSheetId: tripId } }),
      db.reallocatedStop.count({ where: { fromTripSheetId: tripId } }),
      db.removedCollection.count({ where: { tripSheetId: tripId } }),
    ]);

    const unsigned = stops.filter((s) => !isDeliveryDone(s));
    // A run emptied by rejections, by removed collections or by handing its
    // stops to another driver still has a trip to close out: those records
    // are its history.
    if (
      unsigned.length > 0 ||
      (stops.length === 0 && removedCount + reallocatedCount + removedCollectionCount === 0)
    ) {
      return {
        success: false,
        error:
          stops.length === 0
            ? "Cannot complete: this trip sheet has no stops"
            : `Cannot complete: ${unsigned.length} stop(s) are not yet signed`,
      };
    }

    // A stop is not finished until everything at that address is finished —
    // every invoice signed AND every collection given a final outcome. Closing
    // out a trip with a collection still PENDING would delete the row and leave
    // goods the customer believes were taken with no record at all, because the
    // archive below can only freeze what it can see.
    const collections = await db.collection.findMany({
      where: { tripSheetId: tripId },
      orderBy: { collectionNo: "asc" },
      include: { lines: { select: { qtyListed: true, qtyCollected: true, isExtra: true } } },
    });

    const outstanding = collections.filter((c) => !isTerminalStatus(c.status));
    if (outstanding.length > 0) {
      return {
        success: false,
        error: `Cannot complete: ${outstanding.length} collection(s) have no outcome yet (${outstanding
          .slice(0, 3)
          .map((c) => c.collectionNo)
          .join(", ")}${outstanding.length > 3 ? "…" : ""})`,
      };
    }

    // A credit return still awaiting the office's approval does NOT hold the
    // trip open (client decision): the driver's work is done, and the decision
    // is made on the Collections tab against the collection row, which
    // outlives the trip.

    const driver = await db.driver.findFirst({ where: { id: trip.driverId } });

    // A trip built in Signex has no file — its sourceFilename is its SX number.
    // The sheet itself is moved to processed/ once the run is closed (below).
    const hasSourceFile = !!trip.sourceFilename && trip.source !== "MANUAL";

    // Snapshot, detach and delete in ONE transaction. Deleting the sheet is
    // what keeps finished stops out of every driver's run sheet and out of the
    // change-feed cursor; the snapshot is the day's record (frozen as JSON, so
    // later edits to a driver or contact cannot rewrite what was delivered).
    // Together, so a failure cannot leave a snapshot of a trip that is still
    // live, and a second completion of the same trip rolls back whole rather
    // than archiving it twice.
    //
    // Collections are DETACHED, not deleted: a credit note references the
    // invoice and arrives after the trip has gone, so the rows must outlive
    // it. Clearing tripSheetId/stopId is what lets the delete below pass them
    // by instead of cascading through them.
    const closed = await db.$transaction(async (tx) => {
    // Under the trip's lock, as every live edit takes it (lib/trip-office-edits.ts),
    // and read again: the checks above ran outside any lock, and an
    // invoice added to the run meanwhile would otherwise be deleted with the
    // trip and appear in no archive. An edit waiting on this lock finds the
    // trip gone and is refused.
    if (!(await lockTrip(tenantId, tx, tripId))) throw new CompletionRefused("Trip sheet not found");
    const [current, liveStops, liveCollections] = await Promise.all([
      tx.tripSheet.findFirst({ where: { id: tripId }, select: { regNo: true, vehicleId: true } }),
      tx.stop.findMany({
        where: { tripSheetId: tripId },
        orderBy: { stopNumber: "asc" },
        include: { rejectedLines: { orderBy: { createdAt: "asc" } } },
      }),
      tx.collection.findMany({
        where: { tripSheetId: tripId },
        orderBy: { collectionNo: "asc" },
        include: { lines: { select: { qtyListed: true, qtyCollected: true, isExtra: true } } },
      }),
    ]);
    const nowUnsigned = liveStops.filter((s) => !isDeliveryDone(s)).length;
    const nowOutstanding = liveCollections.filter((c) => !isTerminalStatus(c.status)).length;
    if (nowUnsigned > 0 || nowOutstanding > 0) {
      throw new CompletionRefused(
        `Cannot complete: the run changed while it was being completed (${
          nowUnsigned > 0 ? `${nowUnsigned} stop(s) not yet signed` : `${nowOutstanding} collection(s) with no outcome yet`
        })`
      );
    }
    const stopById = new Map(liveStops.map((s) => [s.id, s]));

    const snapshot = await tx.completedTripSheet.create({
      data: {
        tripSheetId: trip.id,
        driverId: trip.driverId,
        driverName: driver?.name || "Unknown",
        regNo: (current ?? trip).regNo,
        vehicleId: (current ?? trip).vehicleId,
        source: trip.source,
        sourceFilename: trip.sourceFilename,
        // Filled in below once the sheet is in processed/.
        archivedFile: null,
        uploadedAt: trip.date,
        uploadedBy: trip.uploadedBy,
        completedBy: completedBy ?? null,
        totalStops: liveStops.length,
        signedStops: liveStops.filter((s) => s.status === "SIGNED").length,
        totalCollections: liveCollections.length,
        collectedCollections: liveCollections.filter(
          (c) => c.status === "COLLECTED" || c.status === "PARTIAL"
        ).length,
        stops: liveStops.map((s) => ({
          stopNumber: s.stopNumber,
          invoiceNumber: s.invoiceNumber,
          customerName: s.customerName,
          address: s.address,
          nop: s.nop,
          signedAt: s.signedAt ? s.signedAt.toISOString() : null,
          signedByName: s.signedByName,
          invoiceFile: s.invoiceFile,
          emailStatus: s.emailStatus,
          // Frozen with the stop: the credit note for a refused line is raised
          // after the trip closes, and the RejectedLine rows cascade away.
          ...(s.rejectedLines.length > 0 && {
            rejectedLines: s.rejectedLines.map((l) => ({
              description: l.description,
              quantity: l.quantity,
              reason: l.reason,
            })),
          }),
        })),
        // Frozen for the same reason the stops are: this is what the archive
        // view and the credit-return report show of the day. The rows
        // themselves now live on (detached below) for credit matching; the
        // collectionId ties each frozen entry to its row. Signed PDFs stay in
        // Collections/Signed permanently.
        collections: liveCollections.map((c) => {
          const stop = c.stopId ? stopById.get(c.stopId) : undefined;
          return {
            collectionId: c.id,
            collectionNo: c.collectionNo,
            type: c.type,
            upliftSubtype: c.upliftSubtype,
            originalInvoiceNo: c.originalInvoiceNo,
            status: c.status,
            exceptionReason: c.exceptionReason,
            notes: c.notes,
            expectedQty: c.expectedQty,
            collectedQty: c.collectedQty,
            customerName: stop?.customerName ?? c.customerName ?? "Unknown",
            stopNumber: stop?.stopNumber ?? null,
            signedByName: c.signedByName,
            collectedAt: c.collectedAt ? c.collectedAt.toISOString() : null,
            sourceFilePath: c.sourceFilePath,
            signedFileId: c.signedFileId,
            signedFilePath: c.signedFilePath,
            emailStatus: c.emailStatus,
            hasVariance: c.hasVariance,
            failReason: c.failReason,
            creditReview: c.creditReview,
            creditReviewReason: c.creditReviewReason,
            creditReviewedBy: c.creditReviewedBy,
            ...lineTotals(c.lines),
          };
        }),
      },
    });

    if (liveCollections.length > 0) {
      // The customer, for rows deployed before it was copied onto them —
      // after the detach there is no stop left to read it from.
      for (const stop of liveStops) {
        await tx.collection.updateMany({
          where: { stopId: stop.id, customerName: null },
          data: { customerName: stop.customerName },
        });
      }
      // The signed PDF is the record of the signature; the PNG is the bulk
      // of the row. Kept only where filing failed, so the office can still
      // produce the document by hand.
      await tx.collection.updateMany({
        where: { tripSheetId: tripId, signedFilePath: { not: null } },
        data: { signature: null },
      });
      await tx.collection.updateMany({
        where: { tripSheetId: tripId },
        data: { tripSheetId: null, stopId: null, completedTripSheetId: snapshot.id },
      });
    }

    // Cascades to the stops; the collections were detached above.
    await tx.tripSheet.delete({ where: { id: tripId } });
    return { snapshot, stops: liveStops, collections: liveCollections };
    });

    // Originals the signed copies now fully contain. After the commit, and
    // best-effort: a leftover file is harmless, the archive is already safe.
    const archive = closed.snapshot;

    // Move source file to processed/ subfolder — in this scope's own folder or
    // OneDrive connection, never another admin's. This is what backups read as
    // the set of "completed" trip sheets, so a failure here must be visible.
    // Only now the run is closed: moved before, a completion the re-check
    // refused left a live run's sheet among the completed ones. The run is
    // archived whatever happens here, so a failed move is a warning, not an
    // error; it is recorded on its own snapshot.
    let archivedFile: string | null = null;
    if (hasSourceFile) {
      try {
        archivedFile = await moveToProcessed(tenantId, trip.sourceFilename);
        if (archivedFile) {
          await db.completedTripSheet.updateMany({ where: { id: archive.id }, data: { archivedFile } });
        }
      } catch (err) {
        console.error(`completeTripSheet: moving "${trip.sourceFilename}" to processed/ failed:`, err);
        archivedFile = null;
      }
      if (!archivedFile) {
        console.warn(
          `completeTripSheet: source file "${trip.sourceFilename}" was not archived to processed/ (not found or move failed) — it will not appear in backups`
        );
      }
    }
    const settled = await removeSettledOriginals(
      tenantId,
      closed.collections.map((c) => c.id)
    );

    await logAudit({
      action: "STATUS_CHANGE",
      entity: "trip_sheet",
      entityId: tripId,
      userName: trip.uploadedBy,
      details: `Trip sheet completed for driver ${driver?.name || "Unknown"} (${closed.stops.length} stops, all signed${
        closed.collections.length ? `; ${closed.collections.length} collections closed out` : ""
      }${removedCount ? `; ${removedCount} invoice(s) removed before signing` : ""}${
        reallocatedCount ? `; ${reallocatedCount} stop(s) reallocated to another driver` : ""
      }${
        settled.removed.length ? `; ${settled.removed.length} settled collection original(s) removed from Pending` : ""
      }; archive ${archive.id})${
        hasSourceFile
          ? archivedFile
            ? ` — archived ${trip.sourceFilename} to processed/`
            : ` — WARNING: ${trip.sourceFilename} could not be archived to processed/`
          : ""
      }`,
      tenantId,
    });

    return { success: true, archivedFile };
  } catch (err) {
    if (err instanceof CompletionRefused) return { success: false, error: err.message };
    console.error("Failed to complete trip sheet:", err);
    return { success: false, error: "Failed to complete trip sheet" };
  }
}

/**
 * Batch complete multiple trip sheets.
 *
 * Each sheet costs several database round trips plus a OneDrive file move, so
 * these run with bounded parallelism — sequentially, an end-of-day close-out of
 * twenty sheets could outlast the serverless function's time limit.
 *
 * Partial success is deliberate: one sheet failing (a stop still unsigned, a
 * source file already moved) must not abandon the rest, so the worker resolves
 * to a result rather than throwing.
 */
export async function completeTripSheets(
  tenantId: string,
  tripIds: string[],
  completedBy?: string
): Promise<{ completed: number; failed: { id: string; error: string }[] }> {
  const results = await mapWithConcurrency(tripIds, async (id) => ({
    id,
    outcome: await completeTripSheet(tenantId, id, completedBy),
  }));

  let completed = 0;
  const failed: { id: string; error: string }[] = [];

  for (const { id, outcome } of results) {
    if (outcome.success) {
      completed++;
    } else {
      failed.push({ id, error: outcome.error || "Unknown error" });
    }
  }

  return { completed, failed };
}

/**
 * Batch delete multiple trip sheets by IDs.
 * Bounded parallelism, partial success — see completeTripSheets above.
 */
export async function deleteTripSheets(
  tenantId: string,
  tripIds: string[]
): Promise<{ deleted: number; failed: string[] }> {
  const results = await mapWithConcurrency(tripIds, async (id) => ({
    id,
    outcome: await deleteTripSheet(tenantId, id),
  }));

  let deleted = 0;
  const failed: string[] = [];

  for (const { id, outcome } of results) {
    if (outcome.success) {
      deleted++;
    } else {
      failed.push(id);
    }
  }

  return { deleted, failed };
}

/**
 * What an archived collection's frozen entry cannot hold: the office's credit
 * decision (made on the Collections tab, possibly after the trip closed) and
 * its invoice. Read from the detached Collection rows, by id.
 */
async function liveCollectionFacts(
  tenantId: string,
  ids: (string | null | undefined)[]
): Promise<
  Map<
    string,
    {
      creditReview: "APPROVED" | "REJECTED" | null;
      creditReviewReason: string | null;
      creditReviewedBy: string | null;
      creditCharge: "CHARGED" | "NO_CHARGE" | "CUSTOMER_20" | null;
      invoiceId: string | null;
      signedIncludesSource: boolean;
    }
  >
> {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (wanted.length === 0) return new Map();
  const rows = await scopedPrisma(tenantId).collection.findMany({
    where: { id: { in: wanted } },
    select: { id: true, creditReview: true, creditReviewReason: true, creditReviewedBy: true, creditCharge: true, invoiceId: true, signedIncludesSource: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Read the completed-trip-sheet archive for one scope, newest first.
 *
 * @param opts.since  Inclusive lower bound on completedAt. The trip sheet page
 *                    passes the start of the dispatcher's local day.
 * @param opts.until  Exclusive upper bound on completedAt.
 * @param opts.limit  Hard cap; the archive grows without bound, so every caller
 *                    gets one whether it asks or not.
 */
export async function getCompletedTripSheets(
  tenantId: string,
  opts: { since?: Date; until?: Date; limit?: number } = {}
): Promise<CompletedTripSheet[]> {
  const db = scopedPrisma(tenantId);
  const { since, until, limit = 100 } = opts;

  const rows = await db.completedTripSheet.findMany({
    where:
      since || until
        ? { completedAt: { ...(since && { gte: since }), ...(until && { lt: until }) } }
        : {},
    orderBy: { completedAt: "desc" },
    take: Math.min(Math.max(limit, 1), 500),
  });

  // Resends that went out, per archived stop. Kept beside the snapshot rather
  // than written into it: the archive is frozen.
  const resends = rows.length
    ? await db.archivedEmailResend.findMany({
        where: { completedTripSheetId: { in: rows.map((r) => r.id) }, sentAt: { not: null } },
        select: { completedTripSheetId: true, stopNumber: true, sentAt: true },
      })
    : [];
  // RemovedStop rows outlive the sheet and keep its old id, so the archive
  // finds them by tripSheetId the same way the live view does.
  const [removedByTrip, realloc, removedCollectionsByTrip, decisions] = await Promise.all([
    loadRemovedStops(tenantId, rows.map((r) => r.tripSheetId)),
    loadReallocations(tenantId, rows.map((r) => r.tripSheetId)),
    loadRemovedCollections(tenantId, rows.map((r) => r.tripSheetId)),
    liveCollectionFacts(
      tenantId,
      rows.flatMap((r) => (Array.isArray(r.collections) ? (r.collections as unknown as ArchivedCollection[]) : []).map((c) => c.collectionId))
    ),
  ]);
  const resendsByStop = new Map<string, { count: number; last: Date }>();
  for (const r of resends) {
    const key = `${r.completedTripSheetId}:${r.stopNumber}`;
    const prev = resendsByStop.get(key);
    resendsByStop.set(key, {
      count: (prev?.count ?? 0) + 1,
      last: prev && prev.last > r.sentAt! ? prev.last : r.sentAt!,
    });
  }

  return rows.map((r) => ({
    id: r.id,
    tripSheetId: r.tripSheetId,
    driverId: r.driverId,
    driverName: r.driverName,
    regNo: r.regNo || "",
    sourceFilename: r.sourceFilename,
    source: r.source,
    archivedFile: r.archivedFile,
    uploadedAt: r.uploadedAt,
    uploadedBy: r.uploadedBy,
    completedAt: r.completedAt,
    completedBy: r.completedBy,
    totalStops: r.totalStops,
    signedStops: r.signedStops,
    totalCollections: r.totalCollections,
    collectedCollections: r.collectedCollections,
    // Written by completeTripSheet above and never updated, so the shape is
    // ours — but it is still JSON coming back out of the database.
    stops: (Array.isArray(r.stops) ? (r.stops as unknown as ArchivedStop[]) : []).map(
      (s) => {
        const sent = resendsByStop.get(`${r.id}:${s.stopNumber}`);
        return {
          ...s,
          resends: sent?.count ?? 0,
          lastResentAt: sent ? sent.last.toISOString() : null,
        };
      }
    ),
    // Null on every trip archived before collections existed, which reads
    // correctly as "this trip had none". The office's decision comes from the
    // live row: it may be made after the trip closed.
    collections: (Array.isArray(r.collections) ? (r.collections as unknown as ArchivedCollection[]) : []).map((c) => {
      const row = c.collectionId ? decisions.get(c.collectionId) : undefined;
      return row
        ? { ...c, creditReview: row.creditReview, creditReviewReason: row.creditReviewReason, creditReviewedBy: row.creditReviewedBy, signedIncludesSource: row.signedIncludesSource }
        : c;
    }),
    removedStops: removedByTrip.get(r.tripSheetId) ?? [],
    removedCollections: removedCollectionsByTrip.get(r.tripSheetId) ?? [],
    reallocatedOut: realloc.out.get(r.tripSheetId) ?? [],
    reallocatedIn: realloc.inbound.get(r.tripSheetId) ?? [],
  }));
}

/**
 * Get summary stats across one scope's trip sheets.
 */
export async function getTripStats(tenantId: string): Promise<{
  totalStops: number;
  signed: number;
  pending: number;
  inProgress: number;
  activeDrivers: number;
}> {
  const db = scopedPrisma(tenantId);

  const [totalStops, signed, pending, inProgress, activeDrivers] =
    await Promise.all([
      db.stop.count(),
      db.stop.count({ where: { status: "SIGNED" } }),
      db.stop.count({ where: { status: "PENDING" } }),
      db.stop.count({ where: { status: "IN_PROGRESS" } }),
      db.tripSheet.findMany({
        select: { driverId: true },
        distinct: ["driverId"],
      }),
    ]);

  return {
    totalStops,
    signed,
    pending,
    inProgress,
    activeDrivers: activeDrivers.length,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function mapStop(stop: {
  id: string;
  stopNumber: number;
  invoiceNumber: string;
  customerName: string;
  address: string;
  nop: number;
  invoiceFile: string | null;
  status: string;
  signedAt: Date | null;
  emailSentAt?: Date | null;
  emailStatus?: string;
  emailError?: string | null;
  emailAttempts?: number;
  contact?: { email: string | null } | null;
  collections?: RawCollection[] | null;
  rejectedLines?: TripRejectedLine[] | null;
}): TripStop {
  return {
    id: stop.id,
    stopNumber: stop.stopNumber,
    invoiceNumber: stop.invoiceNumber,
    customerName: stop.customerName,
    address: stop.address,
    nop: stop.nop,
    invoiceFile: stop.invoiceFile,
    status: stop.status,
    signedAt: stop.signedAt,
    emailSentAt: stop.emailSentAt,
    emailStatus: stop.emailStatus,
    emailError: stop.emailError,
    emailAttempts: stop.emailAttempts,
    contact: stop.contact ? { email: stop.contact.email } : undefined,
    collections: stop.collections ? stop.collections.map(mapCollection) : undefined,
    rejectedLines: stop.rejectedLines
      ? stop.rejectedLines.map((l) => ({
          id: l.id,
          description: l.description,
          quantity: l.quantity,
          reason: l.reason,
          recordedBy: l.recordedBy,
          createdAt: l.createdAt,
        }))
      : undefined,
  };
}

/**
 * Reallocations touching these runs, from both ends: `out` keyed by the run
 * the stops left, `inbound` by the run that received them. One query.
 */
async function loadReallocations(
  tenantId: string,
  tripSheetIds: string[]
): Promise<{ out: Map<string, TripReallocation[]>; inbound: Map<string, TripReallocation[]> }> {
  const out = new Map<string, TripReallocation[]>();
  const inbound = new Map<string, TripReallocation[]>();
  if (tripSheetIds.length === 0) return { out, inbound };

  const rows = await scopedPrisma(tenantId).reallocatedStop.findMany({
    where: {
      OR: [{ fromTripSheetId: { in: tripSheetIds } }, { toTripSheetId: { in: tripSheetIds } }],
    },
    orderBy: [{ reallocatedAt: "asc" }, { toStopNumber: "asc" }],
  });
  const ids = new Set(tripSheetIds);
  for (const r of rows) {
    const item: TripReallocation = {
      id: r.id,
      fromTripSheetId: r.fromTripSheetId,
      toTripSheetId: r.toTripSheetId,
      fromDriverName: r.fromDriverName,
      toDriverName: r.toDriverName,
      fromStopNumber: r.fromStopNumber,
      toStopNumber: r.toStopNumber,
      invoiceNumber: r.invoiceNumber,
      customerName: r.customerName,
      reason: r.reason,
      reallocatedBy: r.reallocatedBy,
      reallocatedAt: r.reallocatedAt,
    };
    if (ids.has(r.fromTripSheetId)) {
      out.set(r.fromTripSheetId, [...(out.get(r.fromTripSheetId) ?? []), item]);
    }
    if (ids.has(r.toTripSheetId)) {
      inbound.set(r.toTripSheetId, [...(inbound.get(r.toTripSheetId) ?? []), item]);
    }
  }
  return { out, inbound };
}

/** Invoices taken off these runs, grouped by trip sheet, oldest first. */
async function loadRemovedStops(
  tenantId: string,
  tripSheetIds: string[]
): Promise<Map<string, TripRemovedStop[]>> {
  const byTrip = new Map<string, TripRemovedStop[]>();
  if (tripSheetIds.length === 0) return byTrip;

  const rows = await scopedPrisma(tenantId).removedStop.findMany({
    where: { tripSheetId: { in: tripSheetIds } },
    orderBy: { removedAt: "asc" },
  });
  for (const r of rows) {
    const list = byTrip.get(r.tripSheetId) ?? [];
    list.push({
      id: r.id,
      stopNumber: r.stopNumber,
      invoiceNumber: r.invoiceNumber,
      customerName: r.customerName,
      source: r.source,
      reason: r.reason,
      removedBy: r.removedBy,
      removedAt: r.removedAt,
      keptForCollections: r.keptForCollections,
    });
    byTrip.set(r.tripSheetId, list);
  }
  return byTrip;
}

/** RemovedCollection rows by the trip they were taken off — live or archived. */
async function loadRemovedCollections(
  tenantId: string,
  tripSheetIds: string[]
): Promise<Map<string, TripRemovedCollection[]>> {
  const byTrip = new Map<string, TripRemovedCollection[]>();
  if (tripSheetIds.length === 0) return byTrip;

  const rows = await scopedPrisma(tenantId).removedCollection.findMany({
    where: { tripSheetId: { in: tripSheetIds } },
    orderBy: { removedAt: "asc" },
  });
  for (const r of rows) {
    const list = byTrip.get(r.tripSheetId) ?? [];
    list.push({
      id: r.id,
      stopNumber: r.stopNumber,
      collectionNo: r.collectionNo,
      customerName: r.customerName,
      reason: r.reason,
      removedBy: r.removedBy,
      removedAt: r.removedAt,
      stopRemoved: r.stopRemoved,
    });
    byTrip.set(r.tripSheetId, list);
  }
  return byTrip;
}

/** The Collection columns mapStop is handed, whichever query loaded them. */
interface RawCollection {
  id: string;
  collectionNo: string;
  type: CollectionType;
  upliftSubtype: UpliftSubtype | null;
  collectionSource: "PDF" | "DATA";
  notes: string | null;
  originalInvoiceNo: string | null;
  status: CollectionStatus;
  exceptionReason: string | null;
  expectedQty: number | null;
  collectedQty: number | null;
  sourceFileId: string | null;
  sourceFilePath: string | null;
  signedFileId: string | null;
  signedFilePath: string | null;
  signedIncludesSource?: boolean;
  signedByName: string | null;
  collectedAt: Date | null;
  driverId: string | null;
  sheetStatus?: "MISSING" | "READY" | "NEEDS_REVIEW";
  sheetIssues?: unknown;
  lines?: TripCollectionLine[];
  hasVariance?: boolean;
  failReason?: string | null;
  sheetError?: string | null;
  creditReview?: "APPROVED" | "REJECTED" | null;
  creditReviewReason?: string | null;
  creditReviewedBy?: string | null;
  creditReviewedAt?: Date | null;
}

/**
 * Note what is deliberately NOT mapped: `signature`. It is a full-size PNG data
 * URL and every stop list would otherwise carry one per collection, over a
 * mobile connection, for a payload nothing on those screens renders.
 */
function mapCollection(collection: RawCollection): TripCollection {
  return {
    id: collection.id,
    collectionNo: collection.collectionNo,
    type: collection.type,
    upliftSubtype: collection.upliftSubtype,
    collectionSource: collection.collectionSource,
    notes: collection.notes,
    originalInvoiceNo: collection.originalInvoiceNo,
    status: collection.status,
    exceptionReason: collection.exceptionReason,
    expectedQty: collection.expectedQty,
    collectedQty: collection.collectedQty,
    sourceFileId: collection.sourceFileId,
    sourceFilePath: collection.sourceFilePath,
    signedFileId: collection.signedFileId,
    signedFilePath: collection.signedFilePath,
    signedIncludesSource: collection.signedIncludesSource,
    signedByName: collection.signedByName,
    collectedAt: collection.collectedAt,
    driverId: collection.driverId,
    sheetStatus: collection.sheetStatus,
    sheetIssues: Array.isArray(collection.sheetIssues)
      ? (collection.sheetIssues as TripCollection["sheetIssues"])
      : null,
    lines: collection.lines?.map((l) => ({
      lineNo: l.lineNo,
      itemCode: l.itemCode,
      shortName: l.shortName,
      description: l.description,
      qtyListed: l.qtyListed,
      reasonCode: l.reasonCode,
      type: l.type,
      qtyCollected: l.qtyCollected,
      diffReason: l.diffReason,
      diffNote: l.diffNote,
      isExtra: l.isExtra,
    })),
    hasVariance: collection.hasVariance,
    failReason: collection.failReason,
    sheetError: collection.sheetError,
    creditReview: collection.creditReview ?? null,
    creditReviewReason: collection.creditReviewReason ?? null,
    creditReviewedBy: collection.creditReviewedBy ?? null,
    creditReviewedAt: collection.creditReviewedAt ?? null,
  };
}

/**
 * Items listed on the office's sheet and items that came back. Null when the
 * sheet was never read, so readers fall back to the box count.
 */
/** What the collections list reads of each sheet line: totals and the Reason. */
const REASON_LINE_SELECT = {
  lineNo: true,
  itemCode: true,
  description: true,
  qtyListed: true,
  qtyCollected: true,
  isExtra: true,
  diffReason: true,
  diffNote: true,
  reasonCode: true,
} as const;

function lineTotals(
  lines: { qtyListed: number; qtyCollected: number | null; isExtra: boolean }[]
): { itemsListed: number | null; itemsCollected: number | null } {
  if (lines.length === 0) return { itemsListed: null, itemsCollected: null };
  const anyCollected = lines.some((l) => l.qtyCollected !== null);
  return {
    itemsListed: lines.filter((l) => !l.isExtra).reduce((n, l) => n + l.qtyListed, 0),
    itemsCollected: anyCollected ? lines.reduce((n, l) => n + (l.qtyCollected ?? 0), 0) : null,
  };
}

// ─── Collections reporting ────────────────────────────────────────────────
//
// Accounts reconciles credit returns from two places, because a collection has
// two lives. While its trip is open it is a Collection row; once the trip is
// closed out the row cascades away and it survives as a frozen entry in that
// trip's CompletedTripSheet.collections snapshot.
//
// Merging them here rather than at each call site is what keeps "credit returns
// in September" from silently meaning "credit returns in September on trips
// nobody has closed yet" — which, at the end of a month, is almost none of them.

/** One collection as the dispatcher and accounts see it, live or archived. */
export interface CollectionRecord {
  /** Null once the trip is closed — the row is gone and this is a snapshot. */
  id: string | null;
  collectionNo: string;
  type: string;
  upliftSubtype: string | null;
  originalInvoiceNo: string | null;
  status: string;
  exceptionReason: string | null;
  notes: string | null;
  expectedQty: number | null;
  collectedQty: number | null;
  customerName: string;
  stopNumber: number | null;
  signedByName: string | null;
  collectedAt: Date | null;
  sourceFilePath: string | null;
  signedFileId: string | null;
  signedFilePath: string | null;
  /** The signed receipt contains the office's sheet. Undefined when no row is left to say. */
  signedIncludesSource?: boolean;
  driverId: string | null;
  driverName: string | null;
  /** Whether the customer's receipt went out. Null on old archive snapshots. */
  emailStatus: string | null;
  /** Live rows only — the archive keeps the outcome, not the transport error. */
  emailError: string | null;
  /** The live trip sheet, or the archived trip's original id. */
  tripSheetId: string;
  /** True when this came out of a CompletedTripSheet snapshot. */
  archived: boolean;
  /** The archive row it came from, for linking back to the completed trip. */
  completedTripSheetId: string | null;
  /** The driver recorded "Not as listed" — what came back differs from the sheet. */
  hasVariance: boolean;
  /**
   * Items on the office's sheet, and items that came back — null when the
   * sheet was never read (then expectedQty / collectedQty are the box count).
   */
  itemsListed: number | null;
  itemsCollected: number | null;
  /** The office's decision on a CR that came back; null when none (yet). */
  creditReview: "APPROVED" | "REJECTED" | null;
  creditReviewReason: string | null;
  /** The handling charge ticked with the decision (the sheet's boxes); optional. */
  creditCharge: "CHARGED" | "NO_CHARGE" | "CUSTOMER_20" | null;
  /** The sheet lines with something to explain: the office's reason, what differed. */
  reasonLines: ReasonLine[];
  /** The invoice registry row it is credited against — its chain page. */
  invoiceId: string | null;
  /**
   * The Collection row behind this record — the live row, or the detached row
   * an archived entry was frozen from. What an approval acts on: the decision
   * is made on the Collections tab, before or after the trip closes.
   */
  rowId: string | null;
  creditReviewedBy: string | null;
  /** The day its trip ran (YYYY-MM-DD) and the trip sheet's file, for the filter bar. */
  tripDate: string | null;
  tripName: string | null;
}

/** Completed trips read per collections list (those holding collections, newest first). */
const ARCHIVE_READ_CAP = 500;

export interface CollectionQuery {
  type?: CollectionType;
  status?: CollectionStatus;
  /** Inclusive lower bound on collectedAt (archived rows included by trip). */
  since?: Date;
  /** Exclusive upper bound. */
  until?: Date;
  driverId?: string;
  tripSheetId?: string;
  /** Default true. Set false for "what is still outstanding today". */
  includeArchived?: boolean;
  /** Default false — only collections that reached an outcome. */
  onlyCompleted?: boolean;
  limit?: number;
  /**
   * Set to true when a ceiling cut the read short (live rows, archived trips,
   * or the merged list): rows older than those returned exist. Lets a list say
   * "narrow the dates" instead of silently ending.
   */
  report?: { capped: boolean };
}

/**
 * Read collections across the live trips and the archive.
 *
 * The date bound is applied to `collectedAt` on both sides — the moment the
 * driver closed it out, not the moment the trip was archived, because a trip
 * closed on Monday can contain a collection made on Friday. A collection with
 * no outcome yet has no collectedAt and so falls outside any date range by
 * construction, which is the right answer for a credit report and the wrong one
 * for an outstanding-work list; that is what `onlyCompleted` distinguishes.
 */
export async function listCollections(
  tenantId: string,
  query: CollectionQuery = {}
): Promise<CollectionRecord[]> {
  const db = scopedPrisma(tenantId);
  const {
    type,
    status,
    since,
    until,
    driverId,
    tripSheetId,
    includeArchived = true,
    onlyCompleted = false,
    limit = 500,
  } = query;

  const cap = Math.min(Math.max(limit, 1), 2000);

  const inRange = (at: Date | null): boolean => {
    if (!since && !until) return true;
    if (!at) return false;
    if (since && at < since) return false;
    if (until && at >= until) return false;
    return true;
  };

  const live = await db.collection.findMany({
    where: {
      // Live only. Archived rows (detached at completion) are reported from
      // the frozen snapshot below, exactly as before they were kept — reading
      // them here too would list every closed-out collection twice.
      tripSheetId: { not: null },
      ...(type && { type }),
      ...(status && { status }),
      ...(tripSheetId && { tripSheetId }),
      ...(driverId && { tripSheet: { driverId } }),
      ...(onlyCompleted && { collectedAt: { not: null } }),
      ...((since || until) && {
        collectedAt: {
          ...(since && { gte: since }),
          ...(until && { lt: until }),
        },
      }),
    },
    // Selected, not the whole row: `signature` is a full-size PNG data URL on
    // every collected row, and a list of up to 2000 never shows one.
    select: {
      id: true,
      collectionNo: true,
      type: true,
      upliftSubtype: true,
      originalInvoiceNo: true,
      status: true,
      exceptionReason: true,
      notes: true,
      expectedQty: true,
      collectedQty: true,
      customerName: true,
      signedByName: true,
      collectedAt: true,
      sourceFilePath: true,
      signedFileId: true,
      signedFilePath: true,
      signedIncludesSource: true,
      driverId: true,
      hasVariance: true,
      emailStatus: true,
      emailError: true,
      creditReview: true,
      creditReviewReason: true,
      creditReviewedBy: true,
      creditCharge: true,
      invoiceId: true,
      tripSheetId: true,
      stop: { select: { customerName: true, stopNumber: true } },
      tripSheet: { select: { driverId: true, date: true, sourceFilename: true, driver: { select: { name: true } } } },
      lines: { select: REASON_LINE_SELECT },
    },
    orderBy: { createdAt: "desc" },
    take: cap,
  });

  const records: CollectionRecord[] = live.map((c) => ({
    id: c.id,
    collectionNo: c.collectionNo,
    type: c.type,
    upliftSubtype: c.upliftSubtype,
    originalInvoiceNo: c.originalInvoiceNo,
    status: c.status,
    exceptionReason: c.exceptionReason,
    notes: c.notes,
    expectedQty: c.expectedQty,
    collectedQty: c.collectedQty,
    customerName: c.stop?.customerName ?? c.customerName ?? "Unknown",
    stopNumber: c.stop?.stopNumber ?? null,
    signedByName: c.signedByName,
    collectedAt: c.collectedAt,
    sourceFilePath: c.sourceFilePath,
    signedFileId: c.signedFileId,
    signedFilePath: c.signedFilePath,
    signedIncludesSource: c.signedIncludesSource,
    driverId: c.tripSheet?.driverId ?? c.driverId,
    driverName: c.tripSheet?.driver?.name ?? null,
    hasVariance: c.hasVariance,
    ...lineTotals(c.lines),
    emailStatus: c.emailStatus,
    emailError: c.emailError,
    creditReview: c.creditReview,
    creditReviewReason: c.creditReviewReason,
    creditReviewedBy: c.creditReviewedBy,
    creditCharge: c.creditCharge,
    reasonLines: collectionReasonLines(c.lines),
    invoiceId: c.invoiceId,
    rowId: c.id,
    tripDate: c.tripSheet ? c.tripSheet.date.toISOString().slice(0, 10) : null,
    tripName: c.tripSheet?.sourceFilename ?? null,
    // Filtered to attached rows above.
    tripSheetId: c.tripSheetId!,
    archived: false,
    completedTripSheetId: null,
  }));

  if (query.report) query.report.capped = live.length >= cap;
  if (!includeArchived) return records.slice(0, cap);

  // The archive is filtered in JS because the collections are JSON. Bounded
  // rather than open-ended: the candidate archive rows are narrowed by driver
  // and by a generous completedAt window first, so this never walks a scope's
  // whole history. A collection is closed out on the trip that carried it, so
  // an archive row completed before the window opened cannot hold one inside it.
  const archives = await db.completedTripSheet.findMany({
    where: {
      totalCollections: { gt: 0 },
      ...(driverId && { driverId }),
      ...(tripSheetId && { tripSheetId }),
      ...(since && { completedAt: { gte: since } }),
    },
    orderBy: { completedAt: "desc" },
    take: ARCHIVE_READ_CAP,
    // Not the whole row: `stops` (every run's full stop list, as JSON) is the
    // bulk of it and nothing here reads it.
    select: {
      id: true,
      tripSheetId: true,
      driverId: true,
      driverName: true,
      uploadedAt: true,
      sourceFilename: true,
      collections: true,
    },
  });

  if (query.report && archives.length >= ARCHIVE_READ_CAP) query.report.capped = true;

  // The rows outlive their trips (detached at completion), so an archived
  // entry's invoice — and the office's decision, which may be made after the
  // trip closed — are one lookup away through its collectionId.
  const frozenFacts = await liveCollectionFacts(
    tenantId,
    archives.flatMap((a) =>
      (Array.isArray(a.collections) ? (a.collections as unknown as ArchivedCollection[]) : []).map((c) => c.collectionId)
    )
  );

  // The snapshot froze totals, not lines; the lines live on with the row, and
  // the Reason column reads them so nobody has to open the signed receipt.
  const frozenIds = [...frozenFacts.keys()];
  const frozenLines = frozenIds.length
    ? await db.collectionLine.findMany({
        where: { collectionId: { in: frozenIds } },
        select: { collectionId: true, ...REASON_LINE_SELECT },
      })
    : [];
  const linesByCollection = new Map<string, typeof frozenLines>();
  for (const line of frozenLines) {
    const list = linesByCollection.get(line.collectionId);
    if (list) list.push(line);
    else linesByCollection.set(line.collectionId, [line]);
  }

  for (const archive of archives) {
    const frozen = Array.isArray(archive.collections)
      ? (archive.collections as unknown as ArchivedCollection[])
      : [];

    for (const c of frozen) {
      if (type && c.type !== type) continue;
      if (status && c.status !== status) continue;

      const collectedAt = c.collectedAt ? new Date(c.collectedAt) : null;
      if (onlyCompleted && !collectedAt) continue;
      if (!inRange(collectedAt)) continue;

      records.push({
        id: null,
        collectionNo: c.collectionNo,
        type: c.type,
        upliftSubtype: c.upliftSubtype,
        originalInvoiceNo: c.originalInvoiceNo,
        status: c.status,
        exceptionReason: c.exceptionReason,
        notes: c.notes,
        expectedQty: c.expectedQty,
        collectedQty: c.collectedQty,
        customerName: c.customerName,
        stopNumber: c.stopNumber,
        signedByName: c.signedByName,
        collectedAt,
        sourceFilePath: c.sourceFilePath,
        signedFileId: c.signedFileId,
        signedFilePath: c.signedFilePath,
        driverId: archive.driverId,
        driverName: archive.driverName,
        emailStatus: c.emailStatus ?? null,
        emailError: null,
        tripSheetId: archive.tripSheetId,
        archived: true,
        completedTripSheetId: archive.id,
        hasVariance: c.hasVariance ?? false,
        itemsListed: c.itemsListed ?? null,
        itemsCollected: c.itemsCollected ?? null,
        ...(() => {
          const row = c.collectionId ? frozenFacts.get(c.collectionId) : undefined;
          return {
            creditReview: row ? row.creditReview : c.creditReview ?? null,
            creditReviewReason: row ? row.creditReviewReason : c.creditReviewReason ?? null,
            creditReviewedBy: row ? row.creditReviewedBy : c.creditReviewedBy ?? null,
            creditCharge: row?.creditCharge ?? null,
            reasonLines: collectionReasonLines(row ? linesByCollection.get(c.collectionId!) ?? [] : []),
            invoiceId: row?.invoiceId ?? null,
            signedIncludesSource: row?.signedIncludesSource,
            rowId: row ? c.collectionId! : null,
          };
        })(),
        tripDate: archive.uploadedAt.toISOString().slice(0, 10),
        tripName: archive.sourceFilename,
      });
    }
  }

  // Newest outcome first; anything still outstanding sorts to the top, because
  // that is what a dispatcher is looking for in a mixed list.
  records.sort((a, b) => {
    if (!a.collectedAt && !b.collectedAt) return 0;
    if (!a.collectedAt) return -1;
    if (!b.collectedAt) return 1;
    return b.collectedAt.getTime() - a.collectedAt.getTime();
  });

  if (query.report && records.length > cap) query.report.capped = true;
  return records.slice(0, cap);
}

// ─── Normalized invoice numbers ───────────────────────────────────────────

/**
 * Bring this scope's stored invoiceNoNormalized values in line with its
 * current pattern: after the pattern changes in Settings, and from the
 * backfill for rows written before the column existed.
 *
 * Only live rows carry the column — completed trips are archived as JSON and
 * their readers normalize the raw value on the fly. That keeps this small: a
 * scope's live stops and collections, not its history.
 *
 * Updates are keyed on the RAW value, not on row ids: every row holding
 * "INV-2026-1047" gets that value's normalization. A row whose invoice number
 * changes underneath (a stop taken off its run has it blanked) is therefore
 * never handed a value computed from what it used to hold. No transaction:
 * rows are independent, and a run cut short converges when run again.
 *
 * @param apply false counts what would change and writes nothing.
 */
export async function renormalizeInvoiceNumbers(
  tenantId: string,
  pattern: InvoiceNoPattern,
  { apply = true }: { apply?: boolean } = {}
): Promise<{
  stops: number;
  collections: number;
  invoices: number;
  invoiceConflicts: number;
  draftDeliveries: number;
  draftConflicts: number;
  draftCollections: number;
}> {
  const db = scopedPrisma(tenantId);

  const [stops, collections, invoices, draftDeliveries, draftCollections] = await Promise.all([
    db.stop.findMany({ select: { invoiceNumber: true, invoiceNoNormalized: true } }),
    db.collection.findMany({ select: { originalInvoiceNo: true, invoiceNoNormalized: true } }),
    db.invoice.findMany({ select: { id: true, invoiceNo: true, invoiceNoNormalized: true } }),
    db.tripDraftDelivery.findMany({ select: { id: true, invoiceNo: true, invoiceNoNormalized: true } }),
    db.tripDraftCollection.findMany({
      where: { invoiceNo: { not: null } },
      select: { invoiceNo: true, invoiceNoNormalized: true },
    }),
  ]);

  // The invoice registry is keyed on the normalized number, so a new pattern
  // can make two rows claim one number. Those are left as they are and
  // counted: merging them would re-point collections, which is a decision for
  // a person, not a settings save.
  const invoiceChanges = invoices
    .map((inv) => ({ ...inv, next: normalizeInvoiceNo(inv.invoiceNo, pattern) }))
    .filter((inv) => inv.next && inv.next !== inv.invoiceNoNormalized);
  let invoiceConflicts = 0;
  if (apply) {
    await mapWithConcurrency(
      invoiceChanges,
      async (inv) => {
        try {
          await db.invoice.update({ where: { id: inv.id }, data: { invoiceNoNormalized: inv.next } });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            invoiceConflicts++;
          } else {
            throw err;
          }
        }
      },
      4
    );
  }

  /** raw value → its normalization, for every raw value with a row that disagrees */
  const stale = <T>(rows: T[], raw: (r: T) => string | null, stored: (r: T) => string | null) => {
    const changes = new Map<string, string | null>();
    let count = 0;
    for (const row of rows) {
      const value = raw(row) ?? "";
      const next = normalizedInvoiceNoOrNull(value, pattern);
      if (next !== stored(row)) {
        changes.set(value, next);
        count++;
      }
    }
    return { changes, count };
  };

  const stopChanges = stale(stops, (s) => s.invoiceNumber, (s) => s.invoiceNoNormalized);
  const collectionChanges = stale(
    collections,
    (c) => c.originalInvoiceNo,
    (c) => c.invoiceNoNormalized
  );

  if (apply) {
    await mapWithConcurrency(
      [...stopChanges.changes],
      ([raw, next]) =>
        db.stop.updateMany({ where: { invoiceNumber: raw }, data: { invoiceNoNormalized: next } }),
      4
    );
    await mapWithConcurrency(
      [...collectionChanges.changes],
      ([raw, next]) =>
        db.collection.updateMany({
          // A blank originalInvoiceNo is stored as null; "" never reaches the DB.
          where: { originalInvoiceNo: raw === "" ? null : raw },
          data: { invoiceNoNormalized: next },
        }),
      4
    );
  }

  // A draft's delivery number is its HOLD (unique per scope) and what the
  // picker and the Excel preview look up, so it must follow the pattern too.
  // By row id, like the registry: a new pattern can make two drafts' invoices
  // one number, and that clash is left as it is and counted — the draft
  // deploy's own re-parse still checks every invoice.
  const draftChanges = draftDeliveries
    .map((d) => ({ ...d, next: normalizeInvoiceNo(d.invoiceNo, pattern) }))
    .filter((d) => d.next && d.next !== d.invoiceNoNormalized);
  let draftConflicts = 0;
  if (apply) {
    await mapWithConcurrency(
      draftChanges,
      async (d) => {
        try {
          await db.tripDraftDelivery.update({ where: { id: d.id }, data: { invoiceNoNormalized: d.next } });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            draftConflicts++;
          } else if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025")) {
            // P2025: the draft was saved or deployed meanwhile — its rows are new.
            throw err;
          }
        }
      },
      4
    );
  }

  // A draft collection's invoice number is what its quantity cap and the
  // builder's line lookup key on. Not a hold (no unique), so by raw value.
  const draftCollectionChanges = stale(
    draftCollections,
    (c) => c.invoiceNo,
    (c) => c.invoiceNoNormalized
  );
  if (apply) {
    await mapWithConcurrency(
      [...draftCollectionChanges.changes],
      ([raw, next]) =>
        db.tripDraftCollection.updateMany({ where: { invoiceNo: raw }, data: { invoiceNoNormalized: next } }),
      4
    );
  }

  return {
    stops: stopChanges.count,
    collections: collectionChanges.count,
    invoices: invoiceChanges.length - invoiceConflicts,
    invoiceConflicts,
    draftDeliveries: draftChanges.length - draftConflicts,
    draftConflicts,
    draftCollections: draftCollectionChanges.count,
  };
}
