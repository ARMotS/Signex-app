import { NextRequest, NextResponse } from "next/server";
import { parseTripSheet } from "@/lib/trip-parser";
import { deployGates, deployRaceRefusal, deploysSomething, NOTHING_TO_DEPLOY, saveDeployedTrips } from "@/lib/trip-deploy";
import {
  listTripSheetFiles,
  readTripSheetFile,
  markFileImported,
  deleteTripSheetFiles,
  findDuplicateTripSheetFiles,
} from "@/lib/trip-sheet-folder";
import { describeCloudProvider } from "@/lib/cloud-detect";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { chooseTemplate, readPrompts, templateRef, templateSnapshot } from "@/lib/sheet-templates";

/** Cloud imports list a remote folder and parse a spreadsheet — see the note
 *  on maxDuration in ../route.ts. */
export const maxDuration = 60;

export const GET = withAuth(async () => {
  const ctx = await getScope();
  requireOffice(ctx);

  const [folderInfo, duplicates] = await Promise.all([
    listTripSheetFiles(ctx.tenantId),
    findDuplicateTripSheetFiles(ctx.tenantId),
  ]);

  // The label comes from whatever actually listed the files. It used to be
  // re-derived from getTripSheetFolderPath(), which reads only the LOCAL
  // config — so an ADMIN whose trip sheets live in OneDrive had an empty local
  // path and got a heading reading "Not configured Folder" above a folder that
  // was connected and listing files perfectly well.
  const cloudInfo = describeCloudProvider(folderInfo.provider, folderInfo.accessible);

  return NextResponse.json({
    ...folderInfo,
    cloud: cloudInfo,
    duplicates,
  });
});

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json();
  const { filename, action, assignTo, skipInvoices: skipInvoicesRaw } = body;

  if (!filename || typeof filename !== "string") {
    return NextResponse.json(
      { error: "Missing filename" },
      { status: 400 }
    );
  }

  const skipInvoices: Set<string> = new Set(
    Array.isArray(skipInvoicesRaw)
      ? skipInvoicesRaw.map((s: string) => String(s).toUpperCase())
      : []
  );

  const file = await readTripSheetFile(ctx.tenantId, filename);
  if (!file) {
    return NextResponse.json(
      { error: `File not found: ${filename}` },
      { status: 404 }
    );
  }

  // As on the upload path: this scope's template, and on a deploy the one the
  // preview used.
  const choice = await chooseTemplate(
    ctx.tenantId,
    "TRIP_SHEET",
    file.buffer,
    file.filename,
    typeof body.templateId === "string" ? body.templateId : null
  );
  if (!choice.ok) {
    return NextResponse.json(
      { error: choice.error, code: choice.code, missingColumns: choice.missingColumns, template: choice.template },
      { status: choice.code === "TEMPLATE_NOT_FOUND" ? 404 : 400 }
    );
  }

  const parseResult = await parseTripSheet(ctx.tenantId, file.buffer, file.filename, {
    template: choice.template,
    prompts: readPrompts(body.prompts),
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

  if (action === "deploy") {
    // assignTo.driverId is client-supplied — confirm it is in this scope before
    // any trip sheet is written against it.
    let resolvedAssignTo: { driverId: string; driverName: string } | null = null;
    if (assignTo?.driverId) {
      const target = await ctx.db.driver.findFirst({
        where: { id: assignTo.driverId },
        select: { id: true, name: true },
      });
      if (!target) {
        return NextResponse.json({ error: "Driver not found" }, { status: 404 });
      }
      resolvedAssignTo = { driverId: target.id, driverName: target.name };
    }

    // The same gates as every deploy path (lib/trip-deploy.ts), checked on
    // this re-parse, so a run deployed from another tab since the preview counts.
    const refusal = deployGates(parseResult, skipInvoices, resolvedAssignTo);
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });

    // A deploy that would write no trip sheet is refused rather than answered
    // "success": it used to mark the file imported anyway, leaving a file that
    // read "Imported" with no run behind it.
    if (!deploysSomething(parseResult, skipInvoices, resolvedAssignTo)) {
      return NextResponse.json(NOTHING_TO_DEPLOY.body, { status: NOTHING_TO_DEPLOY.status });
    }

    // Stops are linked to contacts as on the upload path — this path used to
    // skip it, leaving every folder-imported stop with no address.
    let deployed: Awaited<ReturnType<typeof saveDeployedTrips>>;
    try {
      deployed = await saveDeployedTrips(ctx.tenantId, parseResult, {
        skipInvoices,
        assignTo: resolvedAssignTo,
        uploadedBy: ctx.userId,
        sourceFilename: filename,
        ...readWith,
      });
    } catch (err) {
      // Put on a run by someone else since the gate above.
      const race = deployRaceRefusal(err);
      if (race) return NextResponse.json(race.body, { status: race.status });
      throw err;
    }
    const { savedTrips, totalStops } = deployed;

    const tripSheetId = savedTrips.length > 0 ? savedTrips[0].id : null;
    // Note: the source file is NOT archived to processed/ here. That happens
    // when the trip sheet is completed (see completeTripSheet), because the
    // processed/ folder is what the backup flow treats as "completed".
    await markFileImported(ctx.tenantId, filename, tripSheetId, "imported");

    return NextResponse.json({
      success: true,
      deployed: true,
      tripSheets: savedTrips.length,
      totalStops,
    });
  }

  return NextResponse.json({
    success: true,
    deployed: false,
    filename,
    preview: parseResult,
    // Sent back with the deploy as templateId.
    template: templateRef(choice),
  });
});

export const DELETE = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const { filenames } = await request.json();
  if (!filenames || !Array.isArray(filenames) || filenames.length === 0) {
    return NextResponse.json(
      { error: "filenames array is required" },
      { status: 400 }
    );
  }

  const result = await deleteTripSheetFiles(ctx.tenantId, filenames);

  return NextResponse.json({
    success: true,
    deleted: result.deleted,
    failed: result.failed,
  });
});
