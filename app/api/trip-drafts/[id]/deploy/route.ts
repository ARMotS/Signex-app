import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { deployDraft } from "@/lib/trip-draft";

type Ctx = { params: Promise<{ id: string }> };

/** A deploy re-reads both folders and writes the trip — see ../../../trip-sheet/route.ts. */
export const maxDuration = 60;

/**
 * POST /api/trip-drafts/[id]/deploy
 * Body: { skipInvoices?: string[], basedOn: string } — the preview's skip
 * choices and its `manual.version`; a draft changed since is 409 DRAFT_CHANGED.
 * Every Excel deploy gate applies (ALREADY_ON_RUN, MISSING_INVOICES,
 * NOTHING_TO_DEPLOY), plus ON_COURIER_SHEET for a manual trip. On success the
 * trip is live under its SX number and the draft is gone.
 */
export const POST = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json().catch(() => ({}));
  const skipInvoices = new Set<string>(
    Array.isArray(body?.skipInvoices) ? body.skipInvoices.map((s: unknown) => String(s).toUpperCase()) : []
  );

  const basedOn = typeof body?.basedOn === "string" ? body.basedOn : "";

  const result = await deployDraft(ctx.tenantId, (await params).id, { skipInvoices, uploadedBy: ctx.userId, basedOn });
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ success: true, deployed: true, tripSheets: result.tripSheets, totalStops: result.totalStops });
});
