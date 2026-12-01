import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { readCollectable } from "@/lib/draft-collections";

type Ctx = { params: Promise<{ id: string }> };

/** Proof of delivery may look one signed copy up by name over Graph. */
export const maxDuration = 30;

/**
 * GET /api/trip-drafts/[id]/collectable?invoice=<invoice record id>
 * One invoice as the builder books a collection from it: its lines, how many
 * of each are already collected or booked by anything other than this draft
 * (`booked`), what is left (`available`), the lines' read status, and whether
 * Signex holds proof the invoice was delivered. Nothing is read from the PDF
 * here — the review panel reads the lines on demand.
 *
 * Office only. Both ids are looked up in the caller's scope: another scope's
 * draft or invoice is 404.
 */
export const GET = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const draftId = (await params).id;
  const invoiceId = request.nextUrl.searchParams.get("invoice") ?? "";
  if (!invoiceId) return NextResponse.json({ error: "Name the invoice." }, { status: 400 });

  const draft = await ctx.db.tripDraft.findFirst({ where: { id: draftId }, select: { id: true } });
  if (!draft) return NextResponse.json({ error: "Draft trip not found" }, { status: 404 });

  const invoice = await readCollectable(ctx.tenantId, invoiceId, { exceptDraftId: draft.id });
  if (!invoice) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  return NextResponse.json({ invoice });
});
