import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { bulkCorrectInvoices, invoiceBulkRows } from "@/lib/invoice-correction";
import { MAX_BULK_ROWS, readBulkIds } from "@/lib/bulk-edit";

/**
 * Correcting many invoices' headers at once (the Invoices tab's bulk edit).
 *
 *   GET ?ids=a,b,c — those registry rows' date, customer, Deliver to and
 *                    Invoice to, and why each is worth a look.
 *   POST { edits: [{ id, original, changes, confirm? }] } — each row through
 *        correctInvoiceHeader (lib/invoice-correction.ts), written only where
 *        every changed field still holds what the grid showed; answers every
 *        row as it is now.
 *
 * ADMIN only. Ids from another scope are simply not found.
 */

export const GET = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const rows = await invoiceBulkRows(ctx.tenantId, readBulkIds(request.nextUrl.searchParams.get("ids")));
  return NextResponse.json({ rows });
});

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const body = await request.json().catch(() => ({}));
  if (!Array.isArray(body.edits)) return NextResponse.json({ error: "edits must be a list" }, { status: 400 });
  if (body.edits.length > MAX_BULK_ROWS) {
    return NextResponse.json({ error: `At most ${MAX_BULK_ROWS} invoices at once` }, { status: 400 });
  }
  const results = await bulkCorrectInvoices(ctx.tenantId, body.edits, ctx.name);
  return NextResponse.json({ results });
});
