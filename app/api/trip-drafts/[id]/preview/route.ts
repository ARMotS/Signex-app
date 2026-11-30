import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { previewDraft } from "@/lib/trip-draft";

type Ctx = { params: Promise<{ id: string }> };

/** Matching lists the invoice and collections folders — see ../../../trip-sheet/route.ts. */
export const maxDuration = 60;

/**
 * POST /api/trip-drafts/[id]/preview
 * The draft as the trip sheet preview shows an uploaded sheet: the same
 * response shape as POST /api/trip-sheet (`preview`), plus `manual` — the
 * draft, its SX number, and any invoice a manual trip refuses (courier).
 * Nothing is written.
 */
export const POST = withAuth(async (_request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const result = await previewDraft(ctx.tenantId, (await params).id);
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ success: true, deployed: false, preview: result.preview, manual: result.manual });
});
