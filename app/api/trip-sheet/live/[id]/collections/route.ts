import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { addCollectionToTrip, readAddCollection, readRetypeCollection, retypeTripCollection } from "@/lib/trip-edit";

/**
 * Add a collection to a live trip (session 9b):
 * POST { customerName, collection: { invoiceNo, kind, reason, reasonNote, notes, nop, lines } }
 * — the trip builder's collection, as lib/trip-draft-input.ts reads it.
 *
 * Against an invoice it is checked as a draft's is (lib/trip-edit.ts): the
 * invoice's lines read and right, the quantities within what is left. It
 * joins the customer's stop still to do, else a new stop at the end. Office
 * only; a trip outside the caller's scope is 404.
 */
export const POST = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const input = readAddCollection(await request.json().catch(() => null));
  if (!input.ok) return NextResponse.json({ error: input.error, code: "BAD_REQUEST" }, { status: 400 });

  const result = await addCollectionToTrip(ctx.tenantId, id, input.value, ctx.name);
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ success: true, added: result.added });
});

/**
 * Change what a custom collection entered in Signex is (session 11):
 * PATCH { collectionId, kind, notes? } — kind as the builder names it
 * (CREDIT_RETURN, EQUIPMENT_OR_CRATES, COMPANY_PARCEL, DOCUMENTS,
 * SPECIAL_REQUEST). Pending only; one booked against an invoice stays a
 * credit return, an Excel one keeps the sheet's type (409). The driver is
 * told. Office only; another scope's trip or collection is 404.
 */
export const PATCH = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const input = readRetypeCollection(await request.json().catch(() => null));
  if (!input.ok) return NextResponse.json({ error: input.error, code: "BAD_REQUEST" }, { status: 400 });

  const result = await retypeTripCollection(ctx.tenantId, id, input.value, ctx.name);
  if (!result.ok) return NextResponse.json(result.body, { status: result.status });
  return NextResponse.json({ success: true, changed: result.changed, collectionNo: result.collectionNo });
});
