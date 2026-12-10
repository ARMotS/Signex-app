import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { logAudit } from "@/lib/audit";
import { buildTripSheetWorkbook, loadLayoutTrip } from "@/lib/trip-sheet-export";
import { exportFilename } from "@/lib/trip-sheet-layout";

type Ctx = { params: Promise<{ id: string }> };

export const maxDuration = 30;

/**
 * GET /api/trip-sheet/export/[id]?format=json|xlsx&from=completed
 * A trip as the client's trip sheet (lib/trip-sheet-layout.ts), made on
 * demand and never stored (session 10):
 *   • format=json (default) — the trip for the print page;
 *   • format=xlsx — the Excel export in the client's layout, as a download.
 *
 * `from=completed` names a completed trip (its archive snapshot) instead of
 * a live one. Office only; another scope's trip is 404. The Excel export is
 * audited as an EXPORT, as the CSVs are; printing is viewing, and is not.
 */
export const GET = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const id = (await params).id;
  const search = request.nextUrl.searchParams;
  const completed = search.get("from") === "completed";
  const format = search.get("format") ?? "json";
  if (format !== "json" && format !== "xlsx") {
    return NextResponse.json({ error: "Unknown format." }, { status: 400 });
  }

  const trip = await loadLayoutTrip(ctx.tenantId, { id, completed });
  if (!trip) return NextResponse.json({ error: "Trip sheet not found" }, { status: 404 });

  if (format === "json") {
    return NextResponse.json({ trip }, { headers: { "Cache-Control": "no-store" } });
  }

  const { buffer, rows } = buildTripSheetWorkbook(trip);
  const filename = exportFilename(trip);
  await logAudit({
    action: "EXPORT",
    entity: "trip_sheet",
    entityId: id,
    details: `Trip sheet ${trip.name} exported to Excel (${rows} rows)`,
    metadata: { format: "xlsx", rows, completed },
    tenantId: ctx.tenantId,
  });

  // The name may hold spaces or other characters: the plain filename is an
  // ASCII fallback, filename* the exact one.
  const ascii = filename.replace(/[^\x20-\x7e]+/g, "_").replace(/"/g, "'");
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });
});
