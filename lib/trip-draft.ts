/**
 * trip-draft.ts
 * Manual trips (Trip Sheets → Build trip): a draft is built, saved and
 * finished later, then deployed through the EXISTING preview → deploy.
 *
 *   • A draft is its own table (TripDraft), never a TripSheet status, so the
 *     driver's run, the sync cursor, badges and completion never see one.
 *   • Its invoices are held while it exists: TripDraftDelivery is unique per
 *     [scope, normalized number], and the picker reads them as ON_DRAFT.
 *     Deleting the draft (or deploying it) releases them.
 *   • Deploying turns the draft into the rows an Excel sheet parses to
 *     (`draftRows`) and hands them to `buildTripPreview` and lib/trip-deploy.ts
 *     — the same matching, grouping, gates and save as an uploaded sheet. A
 *     manual trip additionally BLOCKS an invoice on a courier sheet (the Excel
 *     route only warns), and must have a driver and a vehicle chosen on purpose.
 */

import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { scopedPrisma } from "./db-scoped";
import { logAudit } from "./audit";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo } from "./invoice-number";
import { issueManualTripNumber } from "./trip-number";
import { ALLOCATION_LABEL, readInvoiceAllocations, type AllocationState } from "./invoice-allocation";
import { buildTripPreview, type ParsedRow, type ParseResult } from "./trip-parser";
import { readInvoiceFolderListing } from "./invoice-folder-listing";
import { draftReadiness, type DraftInput } from "./trip-draft-input";
import {
  deployGates,
  deploysSomething,
  NOTHING_TO_DEPLOY,
  saveDeployedTrips,
  type DeployRefusal,
} from "./trip-deploy";

/** A deploy claim older than this can be taken again (a lease, not a lock). */
export const DRAFT_DEPLOY_LEASE_MS = 2 * 60 * 1000;

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/** Today in Johannesburg, YYYY-MM-DD — a new draft's trip date. */
export function saIsoDay(at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

// ─── Reading ──────────────────────────────────────────────────────────────

export interface DraftDeliveryView {
  invoiceNo: string;
  invoiceNoNormalized: string;
  pdfFilename: string;
  nop: number;
  /** The invoice registry row, for the review panel ("Check invoice"). */
  recordId: string | null;
  /** Where else the invoice is held now — anything but AVAILABLE blocks the deploy. */
  allocation: AllocationState;
  allocationLabel: string;
  heldBy: string | null;
}

export interface DraftView {
  id: string;
  tripNumber: string;
  tripDate: string;
  driverId: string | null;
  vehicleId: string | null;
  /** The version a save must name (`basedOn`). */
  updatedAt: string;
  updatedBy: string;
  createdBy: string;
  createdAt: string;
  deploying: boolean;
  stops: { id: string; customerName: string; deliveries: DraftDeliveryView[] }[];
}

const DRAFT_SELECT = {
  id: true,
  tripNumber: true,
  tripDate: true,
  driverId: true,
  vehicleId: true,
  updatedAt: true,
  updatedBy: true,
  createdBy: true,
  createdAt: true,
  deployClaimedAt: true,
  stops: {
    orderBy: { position: "asc" },
    select: {
      id: true,
      customerName: true,
      deliveries: {
        orderBy: { position: "asc" },
        select: { invoiceNo: true, invoiceNoNormalized: true, pdfFilename: true, nop: true },
      },
    },
  },
} satisfies Prisma.TripDraftSelect;

type DraftRow = Prisma.TripDraftGetPayload<{ select: typeof DRAFT_SELECT }>;

const claimLive = (claimedAt: Date | null, now = Date.now()) =>
  !!claimedAt && now - claimedAt.getTime() < DRAFT_DEPLOY_LEASE_MS;

async function toView(tenantId: string, d: DraftRow): Promise<DraftView> {
  const keys = d.stops.flatMap((s) => s.deliveries.map((x) => x.invoiceNoNormalized));
  const [allocations, records] = await Promise.all([
    readInvoiceAllocations(tenantId, keys, { exceptDraftId: d.id }),
    keys.length
      ? scopedPrisma(tenantId).invoice.findMany({
          where: { invoiceNoNormalized: { in: keys } },
          select: { id: true, invoiceNoNormalized: true },
        })
      : Promise.resolve([]),
  ]);
  const recordIdOf = new Map(records.map((r) => [r.invoiceNoNormalized, r.id]));
  return {
    id: d.id,
    tripNumber: d.tripNumber,
    tripDate: d.tripDate.toISOString().slice(0, 10),
    driverId: d.driverId,
    vehicleId: d.vehicleId,
    updatedAt: d.updatedAt.toISOString(),
    updatedBy: d.updatedBy,
    createdBy: d.createdBy,
    createdAt: d.createdAt.toISOString(),
    deploying: claimLive(d.deployClaimedAt),
    stops: d.stops.map((s) => ({
      id: s.id,
      customerName: s.customerName,
      deliveries: s.deliveries.map((x) => {
        const a = allocations.get(x.invoiceNoNormalized);
        const state = a?.state ?? "AVAILABLE";
        return {
          ...x,
          recordId: recordIdOf.get(x.invoiceNoNormalized) ?? null,
          allocation: state,
          allocationLabel: ALLOCATION_LABEL[state],
          heldBy: a?.run
            ? [a.run.tripName, a.run.driverName].filter(Boolean).join(" · ")
            : a?.courierSheet
              ? `Courier sheet ${a.courierSheet.courierSheetNo}`
              : a?.draft
                ? `Draft trip ${a.draft.tripNumber}`
                : null,
        };
      }),
    })),
  };
}

export async function getDraft(tenantId: string, id: string): Promise<DraftView | null> {
  const d = await scopedPrisma(tenantId).tripDraft.findFirst({ where: { id }, select: DRAFT_SELECT });
  return d ? toView(tenantId, d) : null;
}

export interface DraftSummary {
  id: string;
  tripNumber: string;
  tripDate: string;
  driverName: string | null;
  registration: string | null;
  stops: number;
  invoices: number;
  updatedAt: string;
  updatedBy: string;
}

/** Every draft in the scope, most recently changed first. Columns only. */
export async function listDrafts(tenantId: string): Promise<DraftSummary[]> {
  const rows = await scopedPrisma(tenantId).tripDraft.findMany({
    orderBy: { updatedAt: "desc" },
    take: 200,
    select: {
      id: true,
      tripNumber: true,
      tripDate: true,
      updatedAt: true,
      updatedBy: true,
      driver: { select: { name: true } },
      vehicle: { select: { registration: true } },
      _count: { select: { stops: true, deliveries: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    tripNumber: r.tripNumber,
    tripDate: r.tripDate.toISOString().slice(0, 10),
    driverName: r.driver?.name ?? null,
    registration: r.vehicle?.registration ?? null,
    stops: r._count.stops,
    invoices: r._count.deliveries,
    updatedAt: r.updatedAt.toISOString(),
    updatedBy: r.updatedBy,
  }));
}

export async function countDrafts(tenantId: string): Promise<number> {
  return scopedPrisma(tenantId).tripDraft.count();
}

// ─── Creating, saving, deleting ───────────────────────────────────────────

/** A new, empty draft with its SX number issued now (a deleted draft skips its number). */
export async function createDraft(tenantId: string, userName: string): Promise<DraftView> {
  const tripNumber = await issueManualTripNumber(tenantId);
  const today = saIsoDay();
  const created = await scopedPrisma(tenantId).tripDraft.create({
    data: {
      tripNumber,
      tripDate: new Date(`${today}T00:00:00Z`),
      createdBy: userName,
      updatedBy: userName,
    },
    select: DRAFT_SELECT,
  });
  await logAudit({
    action: "TRIP_DRAFT_CREATE",
    entity: "trip_draft",
    entityId: created.id,
    userName,
    details: `Manual trip ${tripNumber} started`,
    tenantId,
  });
  return toView(tenantId, created);
}

export type SaveDraftResult =
  | { ok: true; draft: DraftView }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string; draft?: DraftView; invoices?: unknown[] };

/**
 * Replace the draft's header and stops with `input`.
 *
 * Conditional on `basedOn` (the updatedAt the builder loaded): a colleague's
 * save in between answers 409 DRAFT_CHANGED with the draft as it is now,
 * never a silent overwrite. Refused while a deploy holds the draft.
 *
 * Invoices new to this draft must be AVAILABLE (a manual trip blocks what the
 * Excel route only warns about). One that is already here is kept even if it
 * has since been allocated elsewhere — the builder shows it, and the deploy
 * refuses it — so a save never silently drops a delivery.
 */
export async function saveDraft(
  tenantId: string,
  id: string,
  input: DraftInput,
  opts: { basedOn: string; userName: string }
): Promise<SaveDraftResult> {
  const db = scopedPrisma(tenantId);
  const current = await db.tripDraft.findFirst({ where: { id }, select: DRAFT_SELECT });
  if (!current) return { ok: false, status: 404, code: "NOT_FOUND", error: "Draft trip not found" };

  const pattern = await readInvoiceNoPattern(tenantId);
  const keyed = input.stops.map((s) => ({
    ...s,
    deliveries: s.deliveries.map((d) => ({ ...d, key: normalizeInvoiceNo(d.invoiceNo, pattern) })),
  }));

  const all = keyed.flatMap((s) => s.deliveries);
  const noKey = all.find((d) => !d.key);
  if (noKey) {
    return { ok: false, status: 400, code: "NO_INVOICE_NUMBER", error: `"${noKey.invoiceNo}" holds no invoice number.` };
  }
  const seen = new Set<string>();
  for (const d of all) {
    if (seen.has(d.key)) {
      return { ok: false, status: 400, code: "DUPLICATE_INVOICE", error: `Invoice ${d.invoiceNo} is on this trip twice.` };
    }
    seen.add(d.key);
  }

  // Driver and vehicle: this scope's (the composite FKs make anything else
  // unstorable; this answers 404 instead of a 500). A newly chosen one must be
  // active; one chosen earlier and deactivated since stays until changed.
  if (input.driverId && input.driverId !== current.driverId) {
    const driver = await db.driver.findFirst({ where: { id: input.driverId }, select: { active: true } });
    if (!driver) return { ok: false, status: 404, code: "DRIVER_NOT_FOUND", error: "Driver not found" };
    if (!driver.active) return { ok: false, status: 400, code: "DRIVER_INACTIVE", error: "That driver is deactivated." };
  }
  if (input.vehicleId && input.vehicleId !== current.vehicleId) {
    const vehicle = await db.vehicle.findFirst({ where: { id: input.vehicleId }, select: { isActive: true } });
    if (!vehicle) return { ok: false, status: 404, code: "VEHICLE_NOT_FOUND", error: "Vehicle not found" };
    if (!vehicle.isActive) return { ok: false, status: 400, code: "VEHICLE_INACTIVE", error: "That vehicle is deactivated." };
  }

  const held = new Set(current.stops.flatMap((s) => s.deliveries.map((d) => d.invoiceNoNormalized)));
  const added = all.filter((d) => !held.has(d.key));
  if (added.length > 0) {
    const allocations = await readInvoiceAllocations(
      tenantId,
      added.map((d) => d.key),
      { exceptDraftId: id, signedKeys: await signedKeysOf(tenantId, pattern) }
    );
    const taken = added
      .map((d) => ({ d, a: allocations.get(d.key) }))
      .filter(({ a }) => a && !a.selectable)
      .map(({ d, a }) => ({ invoiceNo: d.invoiceNo, state: a!.state, stateLabel: ALLOCATION_LABEL[a!.state] }));
    if (taken.length > 0) {
      return {
        ok: false,
        status: 409,
        code: "INVOICE_NOT_AVAILABLE",
        error: `${taken.map((t) => `${t.invoiceNo} (${t.stateLabel.toLowerCase()})`).join(", ")} cannot be added — already allocated.`,
        invoices: taken,
      };
    }
  }

  const basedOn = new Date(opts.basedOn);
  if (Number.isNaN(basedOn.getTime())) {
    return { ok: false, status: 400, code: "BASED_ON_REQUIRED", error: "Reload the draft and try again." };
  }

  try {
    const saved = await db.$transaction(async (tx) => {
      const now = new Date();
      const claim = await tx.tripDraft.updateMany({
        where: {
          id,
          updatedAt: basedOn,
          OR: [{ deployClaimedAt: null }, { deployClaimedAt: { lt: new Date(now.getTime() - DRAFT_DEPLOY_LEASE_MS) } }],
        },
        data: {
          tripDate: new Date(`${input.tripDate}T00:00:00Z`),
          driverId: input.driverId,
          vehicleId: input.vehicleId,
          updatedBy: opts.userName,
          deployClaimedAt: null,
        },
      });
      if (claim.count === 0) return false;

      // Rows are recreated on every save: nothing points at a draft row.
      await tx.tripDraftStop.deleteMany({ where: { draftId: id } });
      const stops = keyed.map((s, i) => ({ id: crypto.randomUUID(), position: i + 1, s }));
      if (stops.length > 0) {
        await tx.tripDraftStop.createMany({
          data: stops.map(({ id: stopId, position, s }) => ({
            id: stopId,
            draftId: id,
            position,
            customerName: s.customerName,
          })),
        });
        const deliveries = stops.flatMap(({ id: stopId, s }) =>
          s.deliveries.map((d, j) => ({
            draftId: id,
            stopId,
            position: j + 1,
            invoiceNo: d.invoiceNo,
            invoiceNoNormalized: d.key,
            pdfFilename: d.pdfFilename,
            nop: d.nop,
          }))
        );
        if (deliveries.length > 0) await tx.tripDraftDelivery.createMany({ data: deliveries });
      }
      return true;
    });

    if (!saved) {
      const now = await getDraft(tenantId, id);
      if (!now) return { ok: false, status: 404, code: "NOT_FOUND", error: "Draft trip not found" };
      return now.deploying
        ? { ok: false, status: 409, code: "DRAFT_DEPLOYING", error: "This trip is being deployed.", draft: now }
        : {
            ok: false,
            status: 409,
            code: "DRAFT_CHANGED",
            error: `${now.updatedBy} changed this draft since you opened it. It has been reloaded.`,
            draft: now,
          };
    }
  } catch (err) {
    // Another draft took one of the new invoices between the check and the write.
    if (isUniqueViolation(err)) {
      return {
        ok: false,
        status: 409,
        code: "INVOICE_NOT_AVAILABLE",
        error: "One of these invoices was just added to another draft trip. Reload and pick again.",
      };
    }
    throw err;
  }

  // Deleted by a colleague between the save and this read.
  const saved = await getDraft(tenantId, id);
  if (!saved) return { ok: false, status: 404, code: "NOT_FOUND", error: "Draft trip not found" };
  return { ok: true, draft: saved };
}

/**
 * Invoice numbers with a signed copy filed (the folder's signed/), as the
 * picker reads them — so an invoice delivered last week cannot be added from
 * a stale tab. Read only when invoices are added. An unreadable folder adds
 * nothing here: the preview's already-signed check still runs at deploy.
 */
async function signedKeysOf(tenantId: string, pattern: Awaited<ReturnType<typeof readInvoiceNoPattern>>): Promise<Set<string>> {
  try {
    const { files } = await readInvoiceFolderListing(tenantId);
    const keys = new Set<string>();
    for (const f of files) {
      if (!f.isSigned) continue;
      const key = normalizeInvoiceNo(f.name, pattern);
      if (key) keys.add(key);
    }
    return keys;
  } catch {
    return new Set();
  }
}

/** Delete a draft, releasing its invoices. Refused while it is being deployed. */
export async function deleteDraft(
  tenantId: string,
  id: string,
  userName: string
): Promise<{ ok: true } | { ok: false; status: 404 | 409; code: string; error: string }> {
  const db = scopedPrisma(tenantId);
  const draft = await db.tripDraft.findFirst({ where: { id }, select: { tripNumber: true, _count: { select: { deliveries: true } } } });
  if (!draft) return { ok: false, status: 404, code: "NOT_FOUND", error: "Draft trip not found" };

  const { count } = await db.tripDraft.deleteMany({
    where: {
      id,
      OR: [{ deployClaimedAt: null }, { deployClaimedAt: { lt: new Date(Date.now() - DRAFT_DEPLOY_LEASE_MS) } }],
    },
  });
  if (count === 0) return { ok: false, status: 409, code: "DRAFT_DEPLOYING", error: "This trip is being deployed." };

  await logAudit({
    action: "TRIP_DRAFT_DELETE",
    entity: "trip_draft",
    entityId: id,
    userName,
    details: `Draft trip ${draft.tripNumber} deleted (${draft._count.deliveries} invoice${draft._count.deliveries === 1 ? "" : "s"} released)`,
    tenantId,
    metadata: { tripNumber: draft.tripNumber },
  });
  return { ok: true };
}

// ─── Preview and deploy ───────────────────────────────────────────────────

/**
 * The draft as trip sheet rows, in run order: one row per invoice, as an
 * Excel sheet would carry it. Pure.
 */
export function draftRows(
  draft: Pick<DraftView, "tripDate" | "stops">,
  driverName: string,
  registration: string
): ParsedRow[] {
  const [y, m, d] = draft.tripDate.split("-");
  return draft.stops.flatMap((s) =>
    s.deliveries.map((x) => ({
      date: `${d}/${m}/${y}`,
      driverName,
      regNo: registration,
      customerName: s.customerName,
      invoiceNumber: x.invoiceNo,
      collectionNo: "",
      collectionType: "",
      originalInvoiceNo: "",
      collectQty: null,
      nop: x.nop,
    }))
  );
}

/** What the preview screen needs to know about the manual trip behind it. */
export interface ManualPreviewInfo {
  draftId: string;
  tripNumber: string;
  driverName: string;
  registration: string;
  /** Invoices on a courier sheet: a manual trip refuses them (the Excel route warns). */
  courierBlocked: string[];
  /**
   * The draft's version (updatedAt) this preview was built from. The deploy
   * sends it back and is refused if the draft has changed since: unlike a
   * sheet, a colleague can edit a draft between Preview and Deploy.
   */
  version: string;
}

type PreparedDraft =
  | { ok: false; status: number; body: Record<string, unknown> }
  | {
      ok: true;
      draft: DraftView;
      preview: ParseResult;
      manual: ManualPreviewInfo;
      driver: { id: string; name: string };
      vehicleId: string;
    };

/** Load a draft and run it through the Excel route's matching and checks. */
async function prepareDraft(tenantId: string, id: string): Promise<PreparedDraft> {
  const db = scopedPrisma(tenantId);
  const draft = await getDraft(tenantId, id);
  if (!draft) return { ok: false, status: 404, body: { error: "Draft trip not found", code: "NOT_FOUND" } };

  const missing = draftReadiness({
    tripDate: draft.tripDate,
    driverId: draft.driverId,
    vehicleId: draft.vehicleId,
    stops: draft.stops.map((s) => ({ customerName: s.customerName, deliveries: s.deliveries })),
  });
  if (missing.length > 0) {
    return { ok: false, status: 400, body: { error: missing.join(" "), code: "DRAFT_INCOMPLETE", missing } };
  }

  const [driver, vehicle] = await Promise.all([
    db.driver.findFirst({ where: { id: draft.driverId! }, select: { id: true, name: true } }),
    db.vehicle.findFirst({ where: { id: draft.vehicleId! }, select: { id: true, registration: true } }),
  ]);
  if (!driver || !vehicle) {
    return { ok: false, status: 400, body: { error: "Choose the driver and vehicle again.", code: "DRAFT_INCOMPLETE" } };
  }

  const built = await buildTripPreview(tenantId, draftRows(draft, driver.name, vehicle.registration), {
    exceptDraftId: draft.id,
  });
  if (!built.success) {
    return { ok: false, status: 400, body: { error: built.error ?? "Could not prepare the trip", code: "PREVIEW_FAILED" } };
  }
  // Every row carries the one driver's name, so the matcher makes one group —
  // and it is the driver chosen BY ID that it belongs to. Matching by name
  // could land on another driver whose name differs only in capitals, or on
  // "Unassigned" after a rename.
  const preview: ParseResult = {
    ...built,
    driverResults: built.driverResults.map((r) => ({ ...r, driverId: driver.id, driverName: driver.name })),
  };

  const courierBlocked = draft.stops
    .flatMap((s) => s.deliveries)
    .filter((x) => x.allocation === "ON_COURIER_SHEET" || x.allocation === "WITH_COURIER")
    .map((x) => x.invoiceNo);

  return {
    ok: true,
    draft,
    preview,
    driver,
    vehicleId: vehicle.id,
    manual: {
      draftId: draft.id,
      tripNumber: draft.tripNumber,
      driverName: driver.name,
      registration: vehicle.registration,
      courierBlocked,
      version: draft.updatedAt,
    },
  };
}

export async function previewDraft(tenantId: string, id: string) {
  const prepared = await prepareDraft(tenantId, id);
  if (!prepared.ok) return prepared;
  return { ok: true as const, preview: prepared.preview, manual: prepared.manual };
}

/**
 * Deploy a draft: claim it, re-run the preview, apply every gate the Excel
 * routes apply (plus the courier block), save the trip as MANUAL under its SX
 * number with its chosen vehicle, then delete the draft. Any refusal releases
 * the claim and leaves the draft as it was.
 */
export async function deployDraft(
  tenantId: string,
  id: string,
  opts: {
    skipInvoices: ReadonlySet<string>;
    uploadedBy: string;
    /** The preview's `manual.version`: the draft the dispatcher approved. */
    basedOn: string;
  }
): Promise<{ ok: true; tripSheets: number; totalStops: number } | { ok: false; status: number; body: Record<string, unknown> }> {
  const db = scopedPrisma(tenantId);
  const now = new Date();
  const before = await db.tripDraft.findFirst({ where: { id }, select: { updatedAt: true } });
  if (!before) return { ok: false, status: 404, body: { error: "Draft trip not found", code: "NOT_FOUND" } };
  if (!opts.basedOn) {
    return { ok: false, status: 400, body: { error: "Preview the trip again before deploying it.", code: "BASED_ON_REQUIRED" } };
  }
  // Deploy only what was previewed: a colleague's edit since (another driver,
  // more invoices) would otherwise go live unseen, with these skip choices.
  if (before.updatedAt.toISOString() !== opts.basedOn) {
    return {
      ok: false,
      status: 409,
      body: { error: "This draft changed since you previewed it. Check the preview again, then deploy.", code: "DRAFT_CHANGED" },
    };
  }

  // The claim and its release keep updatedAt as it was: it is the version a
  // builder's save names, and a refused deploy is not an edit.
  // Conditional on the version read just now, so restoring it can never
  // wind back a save that landed in between.
  const claim = await db.tripDraft.updateMany({
    where: {
      id,
      updatedAt: before.updatedAt,
      OR: [{ deployClaimedAt: null }, { deployClaimedAt: { lt: new Date(now.getTime() - DRAFT_DEPLOY_LEASE_MS) } }],
    },
    data: { deployClaimedAt: now, updatedAt: before.updatedAt },
  });
  if (claim.count === 0) {
    const row = await db.tripDraft.findFirst({ where: { id }, select: { deployClaimedAt: true } });
    if (!row) return { ok: false, status: 404, body: { error: "Draft trip not found", code: "NOT_FOUND" } };
    return claimLive(row.deployClaimedAt)
      ? { ok: false, status: 409, body: { error: "This trip is already being deployed.", code: "DRAFT_DEPLOYING" } }
      : { ok: false, status: 409, body: { error: "This draft changed just now. Go back to the builder and try again.", code: "DRAFT_CHANGED" } };
  }

  // Released on any refusal. Conditional on our own claim, so a lease taken
  // over after expiry is not released by us. The version is restored only if
  // nothing wrote the row meanwhile (saves are refused while it is claimed,
  // but a driver or vehicle delete clears it); otherwise it moves on.
  const release = async () => {
    const restored = await db.tripDraft.updateMany({
      where: { id, deployClaimedAt: now, updatedAt: before.updatedAt },
      data: { deployClaimedAt: null, updatedAt: before.updatedAt },
    });
    if (restored.count === 0) {
      await db.tripDraft.updateMany({ where: { id, deployClaimedAt: now }, data: { deployClaimedAt: null } });
    }
  };
  const refuse = async (r: DeployRefusal | { status: number; body: Record<string, unknown> }) => {
    await release();
    return { ok: false as const, status: r.status, body: r.body };
  };

  try {
    const prepared = await prepareDraft(tenantId, id);
    if (!prepared.ok) return refuse(prepared);

    const blocked = prepared.manual.courierBlocked.filter((n) => !opts.skipInvoices.has(n.toUpperCase()));
    if (blocked.length > 0) {
      return refuse({
        status: 409,
        body: {
          error: `${blocked.join(", ")} ${blocked.length === 1 ? "is" : "are"} on a courier sheet. Take ${blocked.length === 1 ? "it" : "them"} off this trip first.`,
          code: "ON_COURIER_SHEET",
          invoices: blocked,
        },
      });
    }

    const gate = deployGates(prepared.preview, opts.skipInvoices, null);
    if (gate) return refuse(gate);
    if (!deploysSomething(prepared.preview, opts.skipInvoices, null)) return refuse(NOTHING_TO_DEPLOY);

    let result: { tripSheets: number; totalStops: number };
    try {
      const { savedTrips, totalStops } = await saveDeployedTrips(tenantId, prepared.preview, {
        skipInvoices: opts.skipInvoices,
        assignTo: null,
        uploadedBy: opts.uploadedBy,
        sourceFilename: prepared.draft.tripNumber,
        source: "MANUAL",
        vehicleId: prepared.vehicleId,
      });
      result = { tripSheets: savedTrips.length, totalStops };
    } catch (err) {
      // Something after the save (linking contacts) can fail with the run
      // already live. Then the deploy DID happen: answer it as such, rather
      // than a 500 over a run the driver already has.
      const live = await db.tripSheet.findMany({
        where: { sourceFilename: prepared.draft.tripNumber, source: "MANUAL" },
        select: { _count: { select: { stops: true } } },
      });
      if (live.length === 0) throw err;
      console.error(`deployDraft: ${prepared.draft.tripNumber} is live, but a step after saving it failed:`, err);
      result = { tripSheets: live.length, totalStops: live.reduce((n, t) => n + t._count.stops, 0) };
    }

    // The trip holds its invoices now; the draft goes, releasing any skipped.
    // A failed delete does not undo the deploy: the run outranks the draft
    // everywhere, and the draft can still be deleted by hand.
    try {
      await db.tripDraft.deleteMany({ where: { id, deployClaimedAt: now } });
    } catch (err) {
      console.error(`deployDraft: ${prepared.draft.tripNumber} deployed, but its draft was not deleted:`, err);
    }
    return { ok: true, ...result };
  } catch (err) {
    await release().catch(() => {});
    throw err;
  }
}
