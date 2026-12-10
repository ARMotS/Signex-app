import { NextRequest, NextResponse } from "next/server";
import { buildCollectionSlipPdf, readCollectionSlip } from "@/lib/collection-slip";
import { readSignedCollectionDocument } from "@/lib/collections";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";

/**
 * GET /api/collections/[id]/slip — the Signex collection slip of a collection
 * entered in Signex (DATA), built now from what is stored and never kept
 * (lib/collection-slip.ts). Pending: what to collect, for the office to print
 * and the driver to read at the door. Recorded and filed: the filed copy
 * itself — once the trip completes the row loses its signature and its run,
 * so a rebuild would no longer match what was signed. Recorded but not filed
 * (or the filed copy unreadable): built from the row.
 *
 * Office, or the DRIVER whose run it is on. Another scope's collection, or
 * another driver's, is 404, never 403. An Excel collection has no Signex
 * slip (its paper is the office's sheet): 404 with a sentence, as the tab
 * that opened it shows the body.
 */
export const GET = withAuth(async (
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  if (ctx.role !== "DRIVER") requireOffice(ctx);
  const { id } = await params;

  const slip = await readCollectionSlip(ctx.tenantId, id, ctx.role === "DRIVER" ? { driverId: ctx.userId } : {});
  if (!slip.ok) {
    return new NextResponse(
      slip.reason === "not_data"
        ? "This collection was booked on a trip sheet — its paper is the office's collection sheet, not a Signex slip."
        : "Collection not found.",
      { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }
    );
  }

  let pdf: Buffer | null = null;
  if (slip.signedFilePath) {
    try {
      pdf = await readSignedCollectionDocument(ctx.tenantId, slip.signedFilePath);
    } catch (err) {
      console.error(`Could not read the filed slip ${slip.signedFilePath}:`, err);
    }
  }
  pdf ??= await buildCollectionSlipPdf(slip.data, slip.signature);
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${slip.filename.replace(/[^\x20-\x7E]|"/g, "")}"`,
      // Always the collection as it stands — never a copy from before a change.
      "Cache-Control": "no-store",
    },
  });
});
