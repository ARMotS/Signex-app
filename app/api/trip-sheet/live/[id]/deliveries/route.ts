import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { addDeliveriesToTrip } from "@/lib/trip-edit";
import { readAddDeliveries } from "@/lib/trip-edit-rules";

/** The add re-lists the invoice folder to match each PDF, as a deploy does. */
export const maxDuration = 60;

/**
 * Add invoices to a live trip: POST { invoices: [{ invoiceNo, customerName, nop }] }.
 * The deploy's checks apply (lib/trip-edit.ts): only an AVAILABLE invoice,
 * with its PDF on file, never one already out on a run. Office only; a trip
 * outside the caller's scope is 404.
 */
export const POST = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const input = readAddDeliveries(await request.json().catch(() => null));
  if (!input.ok) return NextResponse.json({ error: input.error, code: "BAD_REQUEST" }, { status: 400 });

  const result = await addDeliveriesToTrip(ctx.tenantId, id, input.items, ctx.name);
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ success: true, added: result.added });
});
