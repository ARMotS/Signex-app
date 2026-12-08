import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { logAudit } from "@/lib/audit";
import { saveCollectionDocument, sanitizeCollectionFilename } from "@/lib/collections";
import { looksLikePdf, MAX_INVOICE_UPLOAD_BYTES } from "@/lib/invoices";

/**
 * The office's collection sheet for one collection.
 *
 *   POST (multipart: file, overwrite?) — "Attach collection sheet": store the
 *        PDF in Collections/Pending under the collection number, so the
 *        driver can view it at the door. It is not read into lines: the
 *        office checks its sheets by hand.
 *
 * ADMIN only: the sheet is what a driver is sent to bring back. A collection
 * id from another scope is 404 through the scoped client; a closed one
 * (signed, or trip archived) is 409.
 */

async function loadOpen(ctx: Awaited<ReturnType<typeof getScope>>, id: string) {
  const collection = await ctx.db.collection.findFirst({
    where: { id },
    select: {
      id: true,
      collectionNo: true,
      status: true,
      tripSheetId: true,
      sourceFilePath: true,
      collectionSource: true,
    },
  });
  if (!collection) {
    return { error: NextResponse.json({ error: "Collection not found" }, { status: 404 }) };
  }
  if (collection.collectionSource === "DATA") {
    return {
      error: NextResponse.json(
        {
          error: "This collection was entered in Signex — its lines are what the office booked, and it has no sheet to attach or read.",
          code: "DATA_COLLECTION",
        },
        { status: 409 }
      ),
    };
  }
  if (!collection.tripSheetId || collection.status !== "PENDING") {
    return {
      error: NextResponse.json(
        { error: "This collection is closed; its sheet can no longer be changed." },
        { status: 409 }
      ),
    };
  }
  return { collection };
}


export const POST = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const open = await loadOpen(ctx, id);
  if (open.error) return open.error;

  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Choose a PDF to attach" }, { status: 400 });
  }
  if (file.size > MAX_INVOICE_UPLOAD_BYTES) {
    return NextResponse.json({ error: "That file is too large" }, { status: 400 });
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!looksLikePdf(buffer)) {
    return NextResponse.json({ error: "That file is not a PDF (no PDF header found)" }, { status: 400 });
  }

  // Named after the collection number, because sheets are matched to
  // collections by filename — a sheet saved under its scan's name would be
  // stored and still not found.
  const filename = sanitizeCollectionFilename(`${open.collection.collectionNo}.pdf`);
  if (!filename) {
    return NextResponse.json({ error: "Could not derive a filename for this sheet" }, { status: 400 });
  }

  const saved = await saveCollectionDocument(ctx.tenantId, filename, buffer, {
    overwrite: form.get("overwrite") === "true",
  });
  if (!saved.success) {
    // A clash is a question for the office, not a failure: replacing the sheet
    // changes what the driver is sent to collect.
    return NextResponse.json(
      { error: `${filename} is already in the collections folder`, conflict: true, filename },
      { status: 409 }
    );
  }

  await ctx.db.collection.update({
    where: { id },
    data: { sourceFilePath: filename, sourceFileId: saved.fileId ?? null },
  });

  await logAudit({
    action: "UPLOAD",
    entity: "collection",
    entityId: id,
    userName: ctx.name,
    details: `Collection sheet ${filename} attached to ${open.collection.collectionNo}`,
    metadata: { filename },
    tenantId: ctx.tenantId,
  });

  return NextResponse.json({ success: true, filename });
});

