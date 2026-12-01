import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { deleteDraft, getDraft, saveDraft } from "@/lib/trip-draft";
import { readDraftInput } from "@/lib/trip-draft-input";

type Ctx = { params: Promise<{ id: string }> };

/** Loading a draft looks up proof of delivery (by name, over Graph when the index is not ready). */
export const maxDuration = 30;

// Every lookup is scoped: another scope's draft is not found (404), the same
// answer as an id that exists nowhere.

/** GET /api/trip-drafts/[id] — the draft, each invoice with where else it is held. */
export const GET = withAuth(async (_request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const draft = await getDraft(ctx.tenantId, (await params).id);
  if (!draft) return NextResponse.json({ error: "Draft trip not found" }, { status: 404 });
  return NextResponse.json({ draft });
});

/**
 * PUT /api/trip-drafts/[id]
 * Body: { tripDate, driverId, vehicleId, stops: [{ customerName, deliveries:
 * [{ invoiceNo, pdfFilename, nop }], collections: [{ collectionNo, invoiceNo,
 * kind, reason, reasonNote, notes, nop, lines }] }], basedOn } — the whole
 * draft, replacing what is stored, conditional on `basedOn` (the updatedAt it
 * was loaded at). New collections are numbered by the server.
 */
export const PUT = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Send the draft as JSON." }, { status: 400 });
  }
  const input = readDraftInput(body);
  if (!input.ok) return NextResponse.json({ error: input.error, code: "INVALID" }, { status: 400 });

  const result = await saveDraft(ctx.tenantId, (await params).id, input.value, {
    basedOn: String(body.basedOn ?? ""),
    userName: ctx.name,
  });
  if (!result.ok) {
    const { code, error, draft, invoices } = result;
    return NextResponse.json({ code, error, draft, invoices }, { status: result.status });
  }
  return NextResponse.json({ draft: result.draft });
});

/** DELETE /api/trip-drafts/[id] — throw the draft away, releasing its invoices. */
export const DELETE = withAuth(async (_request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const result = await deleteDraft(ctx.tenantId, (await params).id, ctx.name);
  if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
  return NextResponse.json({ success: true });
});
