import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { changeTripVehicle, reorderTripStops } from "@/lib/trip-edit";

/**
 * Edit a live trip (lib/trip-edit.ts), office only:
 *   { action: "reorder", order: [stopId…] } — every stop still to do, in order
 *   { action: "vehicle", vehicleId }
 * A trip or vehicle outside the caller's scope is 404, never 403.
 */
export const PATCH = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  if (body?.action === "reorder") {
    const order = body.order;
    if (!Array.isArray(order) || order.some((s) => typeof s !== "string") || order.length > 500) {
      return NextResponse.json({ error: "order must list the stops", code: "BAD_REQUEST" }, { status: 400 });
    }
    const result = await reorderTripStops(ctx.tenantId, id, order as string[], ctx.name);
    if (!result.ok) return NextResponse.json(result.body, { status: result.status });
    return NextResponse.json({ success: true, changed: result.changed });
  }

  if (body?.action === "vehicle") {
    if (typeof body.vehicleId !== "string" || !body.vehicleId) {
      return NextResponse.json({ error: "Choose a vehicle", code: "BAD_REQUEST" }, { status: 400 });
    }
    const result = await changeTripVehicle(ctx.tenantId, id, body.vehicleId, ctx.name);
    if (!result.ok) return NextResponse.json(result.body, { status: result.status });
    return NextResponse.json({ success: true, changed: result.changed, regNo: result.regNo });
  }

  return NextResponse.json({ error: "Unknown action", code: "BAD_REQUEST" }, { status: 400 });
});
