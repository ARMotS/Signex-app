import { NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { countDrafts, createDraft, listDrafts } from "@/lib/trip-draft";

/**
 * Draft manual trips (Trip Sheets → Build trip). See lib/trip-draft.ts.
 * Office only, scoped: another scope's drafts are never listed.
 */

/**
 * GET /api/trip-drafts — this scope's drafts, most recently changed first
 * (the newest 200), with `total`, so a list cut short says so: every draft
 * holds its invoices, listed or not.
 */
export const GET = withAuth(async () => {
  const ctx = await getScope();
  requireOffice(ctx);
  const [drafts, total] = await Promise.all([listDrafts(ctx.tenantId), countDrafts(ctx.tenantId)]);
  return NextResponse.json({ drafts, total });
});

/** POST /api/trip-drafts — start a new, empty draft; its SX number is issued now. */
export const POST = withAuth(async () => {
  const ctx = await getScope();
  requireOffice(ctx);
  const draft = await createDraft(ctx.tenantId, ctx.name);
  return NextResponse.json({ draft }, { status: 201 });
});
