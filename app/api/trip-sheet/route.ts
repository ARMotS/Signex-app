import { NextRequest, NextResponse } from "next/server";
import { parseTripSheet } from "@/lib/trip-parser";
import { deployGates, deployRaceRefusal, saveDeployedTrips } from "@/lib/trip-deploy";
import {
  getAllTripSheets,
  hasManualTrips,
  deleteTripSheet,
  deleteTripSheets,
  completeTripSheet,
  completeTripSheets,
  getTripStats,
} from "@/lib/trip-data";
import { saveUploadedFile, markFileImported } from "@/lib/trip-sheet-folder";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { scheduleCollectionSheets } from "@/lib/collection-sheet-sync";
import { chooseTemplate, readPrompts, templateRef, templateSnapshot } from "@/lib/sheet-templates";

/**
 * Parsing a spreadsheet, and batch-completing a day's trip sheets, both do real
 * work: a full invoice-folder listing on the way in, and a OneDrive file move
 * per sheet on the way out. The platform default is far too short for an
 * end-of-day close-out, and a timeout here would leave sheets half-archived.
 */
export const maxDuration = 60;

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const formData = await request.formData();
  const file = formData.get("file") as File | null;

  if (!file) {
    return NextResponse.json(
      { error: "No file uploaded" },
      { status: 400 }
    );
  }

  if (file.size > 10 * 1024 * 1024) {
    return NextResponse.json(
      { error: "File too large. Maximum size is 10MB." },
      { status: 400 }
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  // The template is this scope's own (an id from another scope is not found),
  // and on a deploy it is the one the preview used, so the re-parse reads the
  // sheet the same way.
  const choice = await chooseTemplate(
    ctx.tenantId,
    "TRIP_SHEET",
    buffer,
    file.name,
    formData.get("templateId") as string | null
  );
  if (!choice.ok) {
    return NextResponse.json(
      { error: choice.error, code: choice.code, missingColumns: choice.missingColumns, template: choice.template },
      { status: choice.code === "TEMPLATE_NOT_FOUND" ? 404 : 400 }
    );
  }

  const parseResult = await parseTripSheet(ctx.tenantId, buffer, file.name, {
    template: choice.template,
    prompts: readPrompts(formData.get("prompts")),
  });

  if (!parseResult.success) {
    return NextResponse.json(
      {
        error: parseResult.error,
        code: parseResult.code,
        missingColumns: parseResult.missingColumns,
        template: templateRef(choice),
      },
      { status: 400 }
    );
  }
  const readWith = {
    importTemplateId: choice.id,
    mappingSnapshot: templateSnapshot(choice),
  };

  const action = formData.get("action") as string | null;

  if (action === "deploy") {
    const assignToRaw = formData.get("assignTo") as string | null;
    let assignTo: { driverId: string; driverName: string } | null = null;
    if (assignToRaw) {
      try {
        assignTo = JSON.parse(assignToRaw);
      } catch {
        // ignore
      }
    }

    // A driverId arriving in the request body is client-supplied, so it is
    // verified against this scope before anything is written to it.
    if (assignTo?.driverId) {
      const target = await ctx.db.driver.findFirst({
        where: { id: assignTo.driverId },
        select: { id: true, name: true },
      });
      if (!target) {
        return NextResponse.json({ error: "Driver not found" }, { status: 404 });
      }
      assignTo = { driverId: target.id, driverName: target.name };
    }

    const skipInvoicesRaw = formData.get("skipInvoices") as string | null;
    let skipInvoices: Set<string> = new Set();
    if (skipInvoicesRaw) {
      try {
        const arr = JSON.parse(skipInvoicesRaw);
        if (Array.isArray(arr)) {
          skipInvoices = new Set(arr.map((s: string) => s.toUpperCase()));
        }
      } catch {
        // ignore
      }
    }

    // The same gates as every deploy path (lib/trip-deploy.ts), on this
    // re-parse rather than the preview: it listed the invoice folder again, so
    // a PDF uploaded since the preview now counts, and one deleted since does not.
    const refusal = deployGates(parseResult, skipInvoices, assignTo);
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });

    // Archived only once the deploy is going ahead — a sheet bounced back for
    // missing invoices should not leave a copy in the trip sheet folder.
    await saveUploadedFile(ctx.tenantId, file.name, buffer);

    let deployed: Awaited<ReturnType<typeof saveDeployedTrips>>;
    try {
      deployed = await saveDeployedTrips(ctx.tenantId, parseResult, {
        skipInvoices,
        assignTo,
        uploadedBy: ctx.userId,
        sourceFilename: file.name,
        ...readWith,
      });
    } catch (err) {
      // Put on a run by someone else since the gate above.
      const race = deployRaceRefusal(err);
      if (race) return NextResponse.json(race.body, { status: race.status });
      throw err;
    }
    const { savedTrips, matchResults, totalStops } = deployed;

    // The upload was just saved into the trip sheet folder under this name, so
    // record it as imported there too. Without this the folder listed the file
    // as new, with an Import button that deployed the same sheet again.
    if (savedTrips.length > 0) {
      await markFileImported(ctx.tenantId, file.name, savedTrips[0].id, "imported");
    }

    return NextResponse.json({
      success: true,
      deployed: true,
      tripSheets: savedTrips.length,
      totalStops,
      matchResults,
    });
  }

  return NextResponse.json({
    success: true,
    deployed: false,
    preview: parseResult,
    // Sent back with the deploy as templateId.
    template: templateRef(choice),
  });
});

export const GET = withAuth(async () => {
  const ctx = await getScope();
  requireOffice(ctx);

  const tripSheets = await getAllTripSheets(ctx.tenantId);
  const stats = await getTripStats(ctx.tenantId);
  // This page polls, so it carries the re-check for collection sheets the
  // office saves after a trip went out (throttled per collection, after the
  // response — see lib/collection-sheet-sync.ts).
  scheduleCollectionSheets(ctx.tenantId);

  return NextResponse.json({
    tripSheets,
    stats,
    /** Show the trip source badge and filter only once the branch has run a manual trip. */
    hasManualTrips: await hasManualTrips(ctx.tenantId, tripSheets),
  });
});

export const DELETE = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json();
  const { id, ids } = body;

  if (ids && Array.isArray(ids) && ids.length > 0) {
    // Narrow client-supplied ids to this scope. Foreign ids simply drop out.
    const trips = await ctx.db.tripSheet.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const validIds = trips.map((t) => t.id);
    const result = await deleteTripSheets(ctx.tenantId, validIds);
    return NextResponse.json({
      success: true,
      deleted: result.deleted,
      failed: result.failed,
    });
  }

  if (!id) {
    return NextResponse.json(
      { error: "Trip sheet ID is required" },
      { status: 400 }
    );
  }

  const trip = await ctx.db.tripSheet.findFirst({ where: { id } });
  if (!trip) {
    // 404, not 403 — an id in another scope is indistinguishable from one that
    // doesn't exist.
    return NextResponse.json({ error: "Trip sheet not found" }, { status: 404 });
  }

  const result = await deleteTripSheet(ctx.tenantId, id);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json({ success: true });
});

export const PATCH = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json();
  const { id, ids } = body;

  if (ids && Array.isArray(ids) && ids.length > 0) {
    const trips = await ctx.db.tripSheet.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const validIds = trips.map((t) => t.id);
    const result = await completeTripSheets(ctx.tenantId, validIds, ctx.name);
    return NextResponse.json({
      success: true,
      completed: result.completed,
      failed: result.failed,
    });
  }

  if (!id) {
    return NextResponse.json(
      { error: "Trip sheet ID is required" },
      { status: 400 }
    );
  }

  const trip = await ctx.db.tripSheet.findFirst({ where: { id } });
  if (!trip) {
    return NextResponse.json({ error: "Trip sheet not found" }, { status: 404 });
  }

  const result = await completeTripSheet(ctx.tenantId, id, ctx.name);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json({
    success: true,
    archivedFile: result.archivedFile,
  });
});
