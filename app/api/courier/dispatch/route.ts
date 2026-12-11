import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { createCourierDispatch } from "@/lib/courier-dispatch";

/** Lists the invoice folder once and checks up to 100 invoices. */
export const maxDuration = 60;

/**
 * POST /api/courier/dispatch — a manual courier dispatch (Courier → New
 * courier dispatch). Office only.
 * Body: { courierCompanyId, lines: [{ invoiceNo, customerName, waybillNo, parcels }] }
 * (rules: lib/courier-dispatch-input.ts).
 *
 * 201 { id, courierSheetNo } — the sheet, AWAITING_COLLECTION, ready for
 * Collect & Sign. 400 INVALID { problems }; 404 COURIER_COMPANY_NOT_FOUND
 * (another scope's too); 409 COURIER_COMPANY_INACTIVE, INVOICE_NOT_AVAILABLE
 * { invoices }, NEEDS_ATTENTION { issues }; 502 FOLDER_UNREADABLE.
 */
export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Send the dispatch as JSON.", code: "INVALID" }, { status: 400 });
  }
  const result = await createCourierDispatch(ctx.tenantId, body, { id: ctx.userId, name: ctx.name ?? null });
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ id: result.id, courierSheetNo: result.courierSheetNo }, { status: 201 });
});
