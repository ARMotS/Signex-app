import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { readCollectable } from "@/lib/draft-collections";

type Ctx = { params: Promise<{ id: string }> };

/** Proof of delivery may look one signed copy up by name over Graph. */
export const maxDuration = 30;

/**
 * GET /api/trip-sheet/live/[id]/collectable?invoice=<invoice record id>
 * One invoice as a collection added to this live trip books from it — the
 * builder's view (GET /api/trip-drafts/[id]/collectable): its lines, what is
 * already collected or booked (every collection and draft counts: a live
 * trip has no draft of its own), what is left, and proof of delivery.
 *
 * Office only. Both ids are looked up in the caller's scope: another scope's
 * trip or invoice is 404.
 */
export const GET = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const tripId = (await params).id;
  const invoiceId = request.nextUrl.searchParams.get("invoice") ?? "";
  if (!invoiceId) return NextResponse.json({ error: "Name the invoice." }, { status: 400 });

  const trip = await ctx.db.tripSheet.findFirst({ where: { id: tripId }, select: { id: true } });
  if (!trip) return NextResponse.json({ error: "Trip sheet not found" }, { status: 404 });

  const invoice = await readCollectable(ctx.tenantId, invoiceId, {});
  if (!invoice) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  return NextResponse.json({ invoice });
});
