import { NextRequest, NextResponse } from "next/server";
import type { CollectionStatus, CollectionType, UpliftSubtype } from "@prisma/client";
import {
  readCollectionDocument,
  resolveCollectionSource,
  saveSignedCollection,
  signedCollectionFilename,
  validateCollectionOutcome,
  validateCollectionType,
  isTerminalStatus,
} from "@/lib/collections";
import { buildCollectionSlipPdf, readCollectionSlip, signatureBytesOf } from "@/lib/collection-slip";
import {
  resolveConfirmation,
  type Confirmation,
  type ConfirmInput,
} from "@/lib/collection-confirm";
import { SHEET_SOURCE_RECEIPT, buildCollectionReceiptPdf, readReceiptItems } from "@/lib/collection-receipt";
import { logAudit } from "@/lib/audit";
import { readCollectionDeclaration, readInvoiceNoPattern } from "@/lib/config";
import { normalizedInvoiceNoOrNull } from "@/lib/invoice-number";
import { RECEIPT_STATUSES, sendCollectionReceiptEmail } from "@/lib/collection-notify";
import { getScope, requireOffice } from "@/lib/tenant";
import { normalizeRemovalReason, removeCollectionFromTrip } from "@/lib/stop-removal";
import { withAuth } from "@/lib/api-handler";

/**
 * Recording an outcome downloads the source document from OneDrive, stamps it
 * and uploads the result back — the same chain of real work that signing an
 * invoice does, and far longer than the platform's default budget. A timeout
 * here would leave a collection the customer has signed for with no document
 * on file.
 */
export const maxDuration = 60;

const VALID_TYPES: CollectionType[] = ["CREDIT_RETURN", "NON_CREDIT_UPLIFT"];
const VALID_SUBTYPES: UpliftSubtype[] = [
  "COMPANY_PARCEL",
  "EQUIPMENT_OR_CRATES",
  "DOCUMENTS",
  "SPECIAL_REQUEST",
];

/**
 * A collection id from another ADMIN's scope is "not found" — 404, never a 403
 * that would confirm it exists. Drivers are narrowed further to the trip sheets
 * assigned to them.
 */
async function loadCollection(
  ctx: Awaited<ReturnType<typeof getScope>>,
  id: string
) {
  const collection = await ctx.db.collection.findFirst({
    where: { id },
    include: {
      stop: { select: { id: true, customerName: true, stopNumber: true, invoiceNumber: true } },
      tripSheet: { select: { driverId: true, regNo: true } },
      // What the office's sheet lists — shown to the driver read-only. The
      // sheet carries no prices, and nothing priced is selected here.
      lines: {
        orderBy: { lineNo: "asc" },
        select: {
          lineNo: true,
          itemCode: true,
          shortName: true,
          description: true,
          qtyListed: true,
          type: true,
          isExtra: true,
        },
      },
    },
  });

  if (!collection) return null;

  if (ctx.role === "DRIVER") {
    // An archived collection (its trip completed) has no trip left, so it is
    // no driver's any more — as before collections were kept, when it was gone.
    const driver = await ctx.db.driver.findFirst({ where: { id: ctx.userId } });
    if (!driver || !collection.tripSheet || collection.tripSheet.driverId !== driver.id) return null;
  }

  return collection;
}

export const GET = withAuth(async (
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  const { id } = await params;

  const collection = await loadCollection(ctx, id);
  if (!collection) {
    return NextResponse.json({ error: "Collection not found" }, { status: 404 });
  }

  // A document the office added after the sheet was imported is picked up
  // here, so the driver at the door sees it. Outstanding work only — a closed
  // collection's paperwork is already on its signed copy.
  if (collection.status === "PENDING" && !collection.sourceFilePath) {
    collection.sourceFilePath = await resolveCollectionSource(ctx.tenantId, collection);
  }

  // The signature is a full-size PNG data URL. It is not sent to a list screen
  // and it is not sent here either — nothing renders it, and it is already
  // baked into the stamped PDF.
  const { signature, ...rest } = collection;
  return NextResponse.json({ collection: { ...rest, hasSignature: !!signature } });
});

/**
 * Record what happened at the customer.
 *
 * The signature is durable before anything else is attempted, in the same order
 * the invoice flow uses: the row is what the office and the archive read, and a
 * failed OneDrive upload must not cost a signature the customer has already
 * given. A document that could not be written leaves signedFilePath null, which
 * the dispatcher sees as an exception to chase rather than as a lost collection.
 */
export const PUT = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  const { id } = await params;

  const collection = await loadCollection(ctx, id);
  if (!collection) {
    return NextResponse.json({ error: "Collection not found" }, { status: 404 });
  }

  // Mirrors the invoice sign page, which refuses a stop that is already SIGNED.
  // An office correction is an ADMIN action, on purpose: re-recording rewrites
  // the document a customer has already signed for.
  if (ctx.role === "DRIVER" && isTerminalStatus(collection.status)) {
    return NextResponse.json(
      { error: "This collection has already been completed. Ask the office to change it." },
      { status: 409 }
    );
  }

  // Its trip is closed and archived. Re-recording would rewrite a signed
  // document the archive and any credit note already rely on.
  if (!collection.tripSheet) {
    return NextResponse.json(
      { error: "This collection's trip sheet has been completed and archived; its outcome can no longer be changed." },
      { status: 409 }
    );
  }
  const tripDriverId = collection.tripSheet.driverId;

  const body = await request.json();
  const { signedByName, signatureImage } = body as {
    signedByName?: string;
    signatureImage?: string;
  };

  // A collection from an Excel trip sheet: view the sheet, sign, receipt.
  if (collection.collectionSource === "PDF") {
    return recordSheetCollection(ctx, collection, { signedByName, signatureImage });
  }

  // A collection entered in Signex (the trip builder) — confirmed against
  // its own lines, as before. Two shapes. With `mode`, the driver confirmed against the office's sheet
  // (confirm-by-exception) and the outcome is derived from the lines. Without
  // it, the outcome is given directly — a collection whose sheet was never
  // read, and any phone still running the previous version of the screen.
  const listedLines = collection.lines.filter((l) => !l.isExtra);
  let status: CollectionStatus;
  let exceptionReason: string | null;
  let collectedQty: number | null;
  let confirmation: Extract<Confirmation, { ok: true }> | null = null;

  if (body.mode !== undefined) {
    if (listedLines.length === 0) {
      return NextResponse.json(
        { error: "This collection has no sheet lines to confirm against — record the outcome directly." },
        { status: 400 }
      );
    }
    const resolved = resolveConfirmation(listedLines, body as ConfirmInput);
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: 400 });
    }
    confirmation = resolved;
    status = resolved.status;
    exceptionReason = resolved.exceptionReason;
    collectedQty = resolved.collectedItems;
  } else {
    status = body.status as CollectionStatus;
    exceptionReason = typeof body.exceptionReason === "string" ? body.exceptionReason.trim() || null : null;
    collectedQty = body.collectedQty ?? null;
  }

  const validation = validateCollectionOutcome({
    status,
    exceptionReason,
    // Line counts are checked line by line above; the box count is not an
    // item count, so it is only compared on the direct path.
    collectedQty: confirmation ? null : collectedQty,
    expectedQty: confirmation ? null : collection.expectedQty,
    signedByName,
    signatureImage,
  });
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const driver =
    ctx.role === "DRIVER"
      ? await ctx.db.driver.findFirst({ where: { id: ctx.userId } })
      : await ctx.db.driver.findFirst({
          where: { id: tripDriverId },
        });

  const collectedAt = new Date();

  // 1. The record first, lines and all, in one transaction. Everything below
  //    can fail without costing a signature. Conditional on the trip it was
  //    loaded on (and, for a driver, on it still being PENDING), as the Excel
  //    path is: the office removing it meanwhile, or a second submit, is a
  //    clean 409 rather than a server error or a second filing.
  const lineType = listedLines[0]?.type ?? "CREDIT_RETURN";
  const recorded = await ctx.db.$transaction(async (tx) => {
    const res = await tx.collection.updateMany({
      where: {
        id,
        tripSheetId: collection.tripSheetId,
        ...(ctx.role === "DRIVER" ? { status: "PENDING" as const } : {}),
      },
      data: {
        status,
        exceptionReason,
        collectedQty,
        signedByName: signedByName?.trim() || null,
        signature: signatureImage || null,
        collectedAt,
        driverId: driver?.id ?? null,
        hasVariance: confirmation?.hasVariance ?? false,
        failReason: confirmation?.failReason ?? null,
      },
    });
    if (res.count === 0) return res;
    if (confirmation) {
      for (const u of confirmation.lineUpdates) {
        await tx.collectionLine.updateMany({
          where: { collectionId: id, lineNo: u.lineNo, isExtra: false },
          data: { qtyCollected: u.qtyCollected, diffReason: u.diffReason, diffNote: u.diffNote },
        });
      }
      // An office re-record replaces the extras rather than adding to them.
      await tx.collectionLine.deleteMany({ where: { collectionId: id, isExtra: true } });
      const lastLineNo = Math.max(...listedLines.map((l) => l.lineNo));
      if (confirmation.extras.length > 0) {
        await tx.collectionLine.createMany({
          data: confirmation.extras.map((e, i) => ({
            collectionId: id,
            lineNo: lastLineNo + i + 1,
            description: e.description,
            qtyListed: 0,
            qtyCollected: e.qty,
            isExtra: true,
            type: lineType,
          })),
        });
      }
    } else {
      // The direct path gives a box count, not line counts. Counts an earlier
      // line-by-line record left would otherwise print beside it on the slip.
      await tx.collectionLine.updateMany({
        where: { collectionId: id, isExtra: false },
        data: { qtyCollected: null, diffReason: null, diffNote: null },
      });
      await tx.collectionLine.deleteMany({ where: { collectionId: id, isExtra: true } });
    }
    return res;
  });
  if (recorded.count === 0) {
    return NextResponse.json(
      { error: "This collection has already been completed, or is no longer on this run." },
      { status: 409 }
    );
  }

  // 2. The signed Signex collection slip (lib/collection-slip.ts), built from
  //    what was just recorded — the same document the slip route builds on
  //    demand. A NOT_AVAILABLE or REFUSED collection still files one: "we went
  //    and it was not there" is a result accounts needs on paper too. A
  //    builder collection has no office sheet, so nothing is appended to it.
  let signedFilePath: string | null = null;
  let documentError: string | null = null;

  try {
    const slip = await readCollectionSlip(ctx.tenantId, id);
    if (!slip.ok) throw new Error(`Could not read collection ${id} for its slip (${slip.reason})`);

    const outputName = signedCollectionFilename(null, collection.collectionNo, status);
    if (!outputName) throw new Error("Could not derive a filename for the slip");

    const pdf = await buildCollectionSlipPdf(slip.data, signatureBytesOf(signatureImage));
    const saved = await saveSignedCollection(ctx.tenantId, outputName, pdf);

    // The FILENAME, not saved.filePath: it is the key both the OneDrive reader
    // and the local reader address a file by. saved.filePath is a display
    // location that would not survive the folder being reconfigured.
    signedFilePath = outputName;

    await ctx.db.collection.update({
      where: { id },
      data: {
        signedFilePath: outputName,
        signedFileId: saved.fileId ?? null,
        signedIncludesSource: false,
      },
    });
  } catch (err) {
    console.error(`Failed to write the signed slip for collection ${id}:`, err);
    documentError =
      "The collection is recorded, but its signed slip could not be written to the collections folder.";
  }

  await logAudit({
    action: "SIGN",
    entity: "collection",
    entityId: id,
    userName: driver?.name || ctx.name,
    details: `Collection ${collection.collectionNo} → ${status}${
      exceptionReason ? ` (${exceptionReason})` : ""
    }${documentError ? " — document NOT written" : ""}`,
    tenantId: ctx.tenantId,
  });

  // 3. The customer's copy, sent as part of Confirm so the driver sees whether
  //    it went. Inside this request, not deferred: the office wanted the email
  //    tied to the driver's confirmation, with the dispatcher's Send as the
  //    fallback only when it fails. It still cannot fail what is recorded —
  //    sendCollectionReceiptEmail never throws, the record and document are
  //    already written, and the transport's timeouts are bounded in lib/email.ts
  //    so a dead network costs the driver seconds, not minutes.
  const email = RECEIPT_STATUSES.includes(status)
    ? await sendCollectionReceiptEmail(ctx.tenantId, id)
    : null;

  return NextResponse.json({
    success: true,
    status,
    signedFilePath,
    // Surfaced rather than swallowed: the driver has finished, but the office
    // has a document to produce by hand.
    documentError,
    email: email && {
      outcome: email.outcome,
      recipient: email.recipient ?? null,
      error: email.error ?? null,
    },
  });
});

type LoadedCollection = NonNullable<Awaited<ReturnType<typeof loadCollection>>>;

/**
 * Record a collection booked on an Excel trip sheet: the customer signs and a
 * Collection Receipt is filed. No outcome choices, no line counts, nothing to
 * approve — the client checks the office's sheet by hand. A phone still on the
 * previous screen may send its old payload (a mode, line counts, a quantity):
 * with a signature it is recorded the same way, the counts ignored. Without
 * one it was a failed collection, which the phone no longer records — the
 * office takes it off the run (Remove…).
 *
 * Same order as everywhere a customer signs: the record first, then the
 * document, then the email — and neither of the last two can undo the first.
 */
async function recordSheetCollection(
  ctx: Awaited<ReturnType<typeof getScope>>,
  collection: LoadedCollection,
  input: { signedByName?: string; signatureImage?: string }
) {
  const id = collection.id;
  const signerName = typeof input.signedByName === "string" ? input.signedByName.trim() : "";
  if (!input.signatureImage || !signerName) {
    return NextResponse.json(
      {
        error:
          "The customer's name and signature are needed. If nothing can be collected, ask the office to take this collection off your run.",
      },
      { status: 400 }
    );
  }
  const validation = validateCollectionOutcome({
    status: "COLLECTED",
    exceptionReason: null,
    collectedQty: null,
    expectedQty: null,
    signedByName: signerName,
    signatureImage: input.signatureImage,
  });
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const driver = await ctx.db.driver.findFirst({
    where: { id: ctx.role === "DRIVER" ? ctx.userId : collection.tripSheet!.driverId },
  });
  const collectedAt = new Date();

  // 1. The record. Conditional on the trip and status it was loaded with, so
  //    a second submit, or the office removing it meanwhile, cannot record it
  //    twice or bring it back.
  //    Whatever an earlier record or a sheet read before 2026-12-07 left on
  //    it goes in the same transaction: lines read off the sheet (they would
  //    show "0 of N items" beside a signed receipt), a variance, a fail
  //    reason. `sheetSource: RECEIPT` says the receipt is Signex's record and
  //    the office's sheet is not needed for it (deleteCollectionDocument).
  const recorded = await ctx.db.$transaction(async (tx) => {
    const res = await tx.collection.updateMany({
      where: {
        id,
        tripSheetId: collection.tripSheetId,
        ...(ctx.role === "DRIVER" ? { status: "PENDING" as const } : {}),
      },
      data: {
        status: "COLLECTED",
        exceptionReason: null,
        collectedQty: null,
        signedByName: signerName,
        signature: input.signatureImage,
        collectedAt,
        driverId: driver?.id ?? null,
        hasVariance: false,
        failReason: null,
        sheetSource: SHEET_SOURCE_RECEIPT,
      },
    });
    if (res.count > 0) await tx.collectionLine.deleteMany({ where: { collectionId: id } });
    return res;
  });
  if (recorded.count === 0) {
    return NextResponse.json(
      { error: "This collection has already been completed, or is no longer on this run." },
      { status: 409 }
    );
  }

  // 2. The receipt — the only document Signex keeps for it. The sheet is read
  //    for its items now, never stored; a sheet that is missing or unreadable
  //    prints "Items as per collection sheet …" instead.
  let signedFilePath: string | null = null;
  let documentError: string | null = null;
  try {
    const sourceName = await resolveCollectionSource(ctx.tenantId, collection).catch(() => null);
    const sourcePdf = sourceName ? await readCollectionDocument(ctx.tenantId, sourceName).catch(() => null) : null;
    const items = await readReceiptItems(sourcePdf);

    const outputName = signedCollectionFilename(sourceName, collection.collectionNo, "COLLECTED");
    if (!outputName) throw new Error("Could not derive a filename for the receipt");

    const pdf = await buildCollectionReceiptPdf(
      {
        collectionNo: collection.collectionNo,
        type: collection.type,
        upliftSubtype: collection.upliftSubtype,
        customerName: collection.stop?.customerName ?? collection.customerName ?? "Unknown",
        creditsInvoiceNo: collection.originalInvoiceNo,
        stopInvoiceNos: collection.stop?.invoiceNumber ? [collection.stop.invoiceNumber] : [],
        notes: collection.notes,
        driverName: driver?.name ?? null,
        regNo: collection.tripSheet?.regNo ?? null,
        signedByName: signerName,
        collectedAt,
        items,
        declaration: await readCollectionDeclaration(ctx.tenantId),
      },
      Uint8Array.from(Buffer.from(input.signatureImage.replace(/^data:image\/png;base64,/, ""), "base64"))
    );
    const saved = await saveSignedCollection(ctx.tenantId, outputName, pdf);
    signedFilePath = outputName;
    await ctx.db.collection.update({
      where: { id },
      data: {
        signedFilePath: outputName,
        signedFileId: saved.fileId ?? null,
        // The office's pages are not in the receipt, so the original in
        // Pending/ is never cleared out on completion: it is the office's.
        signedIncludesSource: false,
      },
    });
  } catch (err) {
    console.error(`Failed to write the receipt for collection ${id}:`, err);
    documentError = "The collection is recorded, but its receipt could not be written to the collections folder.";
  }

  await logAudit({
    action: "SIGN",
    entity: "collection",
    entityId: id,
    userName: driver?.name || ctx.name,
    details: `Collection ${collection.collectionNo} → COLLECTED${documentError ? " — receipt NOT written" : ""}`,
    tenantId: ctx.tenantId,
  });

  // 3. The customer's copy, inside this request as before (see the DATA path).
  const email = await sendCollectionReceiptEmail(ctx.tenantId, id);

  return NextResponse.json({
    success: true,
    status: "COLLECTED",
    signedFilePath,
    documentError,
    email: { outcome: email.outcome, recipient: email.recipient ?? null, error: email.error ?? null },
  });
}

/**
 * Office corrections: the type a sheet guessed wrong, the invoice a credit
 * actually goes back against, the quantity the depot expected.
 *
 * ADMIN only. These are the fields accounts reconciles on, and a driver
 * standing at a door is not the person who should be changing them.
 */
export const PATCH = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const collection = await loadCollection(ctx, id);
  if (!collection) {
    return NextResponse.json({ error: "Collection not found" }, { status: 404 });
  }

  const body = await request.json();
  const type: CollectionType = body.type ?? collection.type;
  const upliftSubtype: UpliftSubtype | null =
    body.upliftSubtype !== undefined ? body.upliftSubtype : collection.upliftSubtype;
  const notes: string | null =
    body.notes !== undefined ? String(body.notes).trim() || null : collection.notes;

  if (!VALID_TYPES.includes(type)) {
    return NextResponse.json(
      { error: `Invalid type. Use: ${VALID_TYPES.join(", ")}` },
      { status: 400 }
    );
  }
  if (upliftSubtype && !VALID_SUBTYPES.includes(upliftSubtype)) {
    return NextResponse.json(
      { error: `Invalid uplift subtype. Use: ${VALID_SUBTYPES.join(", ")}` },
      { status: 400 }
    );
  }

  const typing = validateCollectionType(type, upliftSubtype, notes);
  if (!typing.ok) {
    return NextResponse.json({ error: typing.error }, { status: 400 });
  }

  const originalInvoiceNo =
    body.originalInvoiceNo !== undefined
      ? String(body.originalInvoiceNo ?? "").trim() || null
      : undefined;

  const updated = await ctx.db.collection.update({
    where: { id },
    data: {
      type,
      // A credit return has no subtype; clearing it keeps the row honest after
      // an uplift is re-typed.
      upliftSubtype: type === "NON_CREDIT_UPLIFT" ? upliftSubtype : null,
      notes,
      ...(originalInvoiceNo !== undefined && {
        originalInvoiceNo,
        invoiceNoNormalized: normalizedInvoiceNoOrNull(
          originalInvoiceNo,
          await readInvoiceNoPattern(ctx.tenantId)
        ),
      }),
      ...(body.expectedQty !== undefined && {
        expectedQty:
          body.expectedQty === null || body.expectedQty === ""
            ? null
            : Number(body.expectedQty),
      }),
    },
  });

  await logAudit({
    action: "STATUS_CHANGE",
    entity: "collection",
    entityId: id,
    userName: ctx.name,
    details: `Collection ${collection.collectionNo} edited (${type}${
      updated.upliftSubtype ? `/${updated.upliftSubtype}` : ""
    })`,
    tenantId: ctx.tenantId,
  });

  const { signature, ...rest } = updated;
  return NextResponse.json({
    success: true,
    collection: { ...rest, hasSignature: !!signature },
  });
});

/**
 * Take a collection off the run before the driver gets to it — the customer
 * rang to say not to collect. ADMIN only, reason required, kept as a
 * RemovedCollection record. A collection from another scope is 404; one the
 * driver has already recorded, or whose trip is archived, is 409.
 */
export const DELETE = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const body = await request.json().catch(() => ({}));
  const reason = normalizeRemovalReason(body?.reason);
  if (!reason) {
    return NextResponse.json({ error: "A reason is required to remove a collection" }, { status: 400 });
  }

  const result = await removeCollectionFromTrip(ctx.tenantId, id, { reason, removedBy: ctx.name });
  switch (result.outcome) {
    case "not_found":
      return NextResponse.json({ error: "Collection not found" }, { status: 404 });
    case "done":
      return NextResponse.json(
        { error: "The driver has already recorded this collection — it can no longer be removed." },
        { status: 409 }
      );
    case "closed":
      return NextResponse.json(
        { error: "This collection's trip sheet has been completed and archived." },
        { status: 409 }
      );
    case "removed":
      return NextResponse.json({ success: true, ...result });
  }
});
