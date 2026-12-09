import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { bulkCorrectCreditNotes, creditBulkRows } from "@/lib/credit-correction";
import { MAX_BULK_ROWS, readBulkIds } from "@/lib/bulk-edit";

/**
 * Correcting many credit notes at once (the Credits page's bulk edit).
 *
 *   GET ?ids=a,b,c  — those notes' header and totals, as the grid edits them,
 *                     with each one's version. Signed and rejected notes are
 *                     left out: they are records now.
 *   GET ?needsReview=1 — every note needing review (newest 100).
 *   POST { edits: [{ id, version, changes }] } — each row saved or refused on
 *        its own (lib/credit-correction.ts, bulkCorrectCreditNotes); answers
 *        every row as it is now.
 *
 * ADMIN only. Ids from another scope are simply not found — the scoped client
 * never reads them.
 */

export const maxDuration = 60;

export const GET = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const params = request.nextUrl.searchParams;
  const rows =
    params.get("needsReview") === "1"
      ? await creditBulkRows(ctx.tenantId, { needsReview: true })
      : await creditBulkRows(ctx.tenantId, { ids: readBulkIds(params.get("ids")) });
  return NextResponse.json({ rows });
});

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const body = await request.json().catch(() => ({}));
  if (!Array.isArray(body.edits)) return NextResponse.json({ error: "edits must be a list" }, { status: 400 });
  if (body.edits.length > MAX_BULK_ROWS) {
    return NextResponse.json({ error: `At most ${MAX_BULK_ROWS} credit notes at once` }, { status: 400 });
  }
  const results = await bulkCorrectCreditNotes(ctx.tenantId, body.edits, ctx.name);
  return NextResponse.json({ results });
});
