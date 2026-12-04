/**
 * trip-deploy.ts
 * The one deploy path: the gates a previewed trip must pass, and the save.
 *
 * Shared by the three ways a run is deployed — an uploaded sheet
 * (POST /api/trip-sheet), a sheet in the cloud folder
 * (POST /api/trip-sheet/folder) and a manual trip's draft
 * (POST /api/trip-drafts/[id]/deploy). Each route keeps only what is its own
 * (saving the upload into the folder, marking a file imported, releasing a
 * draft); the rules below are the same for all of them.
 */

import type { Prisma, TripSource } from "@prisma/client";
import {
  collectMissingInvoices,
  collectAlreadyOnRun,
  alreadyOnRunRefusal,
  type ParseResult,
} from "./trip-parser";
import { AlreadyOnRunRace, saveTripSheet } from "./trip-data";
import { matchStopsToContacts, applyContactMatches } from "./contact-matcher";
import type { TripStop } from "./trip-data";

export interface AssignTo {
  driverId: string;
  driverName: string;
}

export interface DeployRefusal {
  status: number;
  body: { error: string; code: string; [key: string]: unknown };
}

/**
 * The gates, in order, on the deploy's own re-parse (never the preview the
 * browser holds):
 *
 *   1. ALREADY_ON_RUN — a delivery already out on a live run is never
 *      deployed a second time (ts-103573 went to the same driver twice, 51s
 *      apart). No override; an unfinished run is moved with Reallocate.
 *   2. MISSING_INVOICES — a stop is never deployed without its invoice PDF.
 *      The PDF is the physical record the signature is embedded on. No
 *      override: upload the invoice or skip the stop.
 */
export function deployGates(
  parseResult: ParseResult,
  skipInvoices: ReadonlySet<string>,
  assignTo: AssignTo | null
): DeployRefusal | null {
  const alreadyOnRun = collectAlreadyOnRun(parseResult, skipInvoices, {
    includeUnassigned: !!assignTo,
  });
  if (alreadyOnRun.length > 0) {
    return { status: 409, body: alreadyOnRunRefusal(alreadyOnRun) };
  }

  const missingInvoices = collectMissingInvoices(parseResult.driverResults, skipInvoices, {
    includeUnassigned: !!assignTo,
  });
  if (missingInvoices.length > 0) {
    return {
      status: 409,
      body: {
        error: `${missingInvoices.length} invoice${missingInvoices.length !== 1 ? "s have" : " has"} no PDF in the invoice folder`,
        code: "MISSING_INVOICES",
        missingInvoices,
      },
    };
  }

  return null;
}

/**
 * The stops a deploy writes, skipped deliveries taken out.
 *
 * `keepCollectionsOfSkipped` (a manual trip): a skipped stop that carries
 * collections stays as a collection-only stop — its delivery stripped, as
 * removeStopFromTrip strips one — because the draft holding those collections
 * is deleted on deploy. An Excel sheet keeps today's rule (the stop goes): its
 * rows are still on the sheet.
 */
export function deployedStops(
  stops: TripStop[],
  skipInvoices: ReadonlySet<string>,
  opts: { keepCollectionsOfSkipped?: boolean } = {}
): TripStop[] {
  if (skipInvoices.size === 0) return stops;
  return stops.flatMap((s) => {
    if (!skipInvoices.has(s.invoiceNumber.toUpperCase())) return [s];
    if (opts.keepCollectionsOfSkipped && (s.collections?.length ?? 0) > 0) {
      return [{ ...s, invoiceNumber: "", invoiceFile: null, nop: 0 }];
    }
    return [];
  });
}

/**
 * Whether the deploy would write any trip at all: not when every stop is
 * skipped, or only unassigned rows remain with no driver chosen.
 */
export function deploysSomething(
  parseResult: ParseResult,
  skipInvoices: ReadonlySet<string>,
  assignTo: AssignTo | null,
  opts: { keepCollectionsOfSkipped?: boolean } = {}
): boolean {
  return parseResult.driverResults.some((result) => {
    if (result.driverId === "__unassigned__" && !assignTo) return false;
    return deployedStops(result.stops, skipInvoices, opts).length > 0;
  });
}

/**
 * A save refused because a delivery went out on another run after the gate
 * (`AlreadyOnRunRace`): the same 409 ALREADY_ON_RUN the gate gives. Null for
 * any other error.
 *
 * On a sheet with several drivers, the runs saved before the refused one are
 * live (contacts linked) and named in the answer (`deployedTrips`). The
 * routes do NOT mark the file imported then: it stays importable, and
 * deploying it again lists those runs' invoices as already on a run, to skip.
 */
export function deployRaceRefusal(err: unknown): DeployRefusal | null {
  if (!(err instanceof AlreadyOnRunRace)) return null;
  const body = alreadyOnRunRefusal(err.invoices);
  if (err.deployed.length === 0) return { status: 409, body };
  const names = err.deployed.map((t) => t.driverName).join(", ");
  return {
    status: 409,
    body: {
      ...body,
      error: `${body.error} The run${err.deployed.length !== 1 ? "s" : ""} for ${names} went out before this was found. Deploy the sheet again for the rest — those invoices will show as already on a run, to skip.`,
      deployedTrips: err.deployed,
    },
  };
}

export const NOTHING_TO_DEPLOY: DeployRefusal = {
  status: 400,
  body: { error: "Nothing to deploy — every stop is skipped or has no driver", code: "NOTHING_TO_DEPLOY" },
};

/**
 * Save one trip sheet per driver group (skipped stops dropped, stops
 * renumbered 1..n), then link the saved stops to contacts by customer name.
 * Unassigned rows go to `assignTo`, or nowhere.
 */
export async function saveDeployedTrips(
  tenantId: string,
  parseResult: ParseResult,
  opts: {
    skipInvoices: ReadonlySet<string>;
    assignTo: AssignTo | null;
    uploadedBy: string;
    sourceFilename: string;
    importTemplateId?: string | null;
    mappingSnapshot?: Prisma.InputJsonValue;
    /** MANUAL for a trip built in Signex; EXCEL (the column default) otherwise. */
    source?: TripSource;
    /** A manual trip's chosen vehicle. Without it, the sheet's REGNO decides. */
    vehicleId?: string;
    /** A manual trip: a skipped delivery's collections stay (deployedStops). */
    keepCollectionsOfSkipped?: boolean;
  }
) {
  const savedTrips: Awaited<ReturnType<typeof saveTripSheet>>[] = [];
  let race: AlreadyOnRunRace | null = null;

  for (const result of parseResult.driverResults) {
    const stops = deployedStops(result.stops, opts.skipInvoices, {
      keepCollectionsOfSkipped: opts.keepCollectionsOfSkipped,
    });
    if (stops.length === 0) continue;

    const driver =
      result.driverId === "__unassigned__"
        ? opts.assignTo
        : { driverId: result.driverId, driverName: result.driverName };
    if (!driver) continue;

    try {
      savedTrips.push(
        await saveTripSheet(tenantId, {
          driverId: driver.driverId,
          driverName: driver.driverName,
          regNo: result.regNo,
          uploadedBy: opts.uploadedBy,
          sourceFilename: opts.sourceFilename,
          stops: stops.map((s, idx) => ({ ...s, stopNumber: idx + 1 })),
          importTemplateId: opts.importTemplateId,
          mappingSnapshot: opts.mappingSnapshot,
          source: opts.source,
          vehicleId: opts.vehicleId,
          deployedWith: savedTrips.map((t) => t.id),
        })
      );
    } catch (err) {
      // Refused under the invoice's lock (put on a run since the gate) after
      // earlier drivers' runs went out: those are live, so they are finished
      // below (contacts) before the refusal is answered. Nothing more is saved.
      if (err instanceof AlreadyOnRunRace && savedTrips.length > 0) {
        err.deployed = savedTrips.map((t) => ({ id: t.id, driverName: t.driverName }));
        race = err;
        break;
      }
      throw err;
    }
  }

  // Link stops to contacts, so delivery confirmations and collection receipts
  // have an address to go to.
  const savedStops = savedTrips.flatMap((t) => t.stops.map((s) => ({ id: s.id, customerName: s.customerName })));
  let matchResults: Awaited<ReturnType<typeof matchStopsToContacts>> | undefined;
  if (savedStops.length > 0) {
    matchResults = await matchStopsToContacts(tenantId, savedStops);
    const autoMatches = matchResults
      .filter((m) => m.status === "auto" && m.contactId)
      .map((m) => ({ stopId: m.stopId, contactId: m.contactId! }));
    if (autoMatches.length) await applyContactMatches(tenantId, autoMatches);
  }
  if (race) throw race;

  return {
    savedTrips,
    matchResults,
    totalStops: savedTrips.reduce((sum, t) => sum + t.stops.length, 0),
  };
}
