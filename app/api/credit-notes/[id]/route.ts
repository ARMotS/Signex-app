import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { reassessCreditNote, rereadCreditNote } from "@/lib/credit-intake";
import { finishSignedCreditNote, rejectCreditNote } from "@/lib/credit-signoff";
import type { CreditIssue } from "@/lib/credit-note";
import { correctCreditNote } from "@/lib/credit-correction";
import { creditNoteVersion } from "@/lib/credit-note-input";

/**
 * One credit note.
 *
 *   GET — the note, its lines, the invoice it credits, and the credit returns
 *         recorded against that invoice (information only: a note is linked
 *         to its invoice, never to a collection). A note waiting to be signed
 *         is checked again first, so the page never shows a stale verdict.
 *   PUT { action: "reread", discardCorrections? } — read the file again.
 *       Details typed in by hand are kept unless discardCorrections.
 *   PUT { action: "correct", details, basedOn } — type in what the reader
 *       could not get off the PDF (lib/credit-correction.ts). 409
 *       NOTE_CHANGED (with the note now) when it was read again or corrected
 *       since the form opened; 409 DUPLICATE_CREDIT_NO for a number another
 *       live note holds.
 *   PUT { action: "reject", reason } / { action: "file" } — see below.
 *
 * ADMIN only. An id from another scope is 404 through the scoped client.
 */

type Ctx = Awaited<ReturnType<typeof getScope>>;

const num = (d: unknown) => (d === null || d === undefined ? null : Number(d));

async function detail(ctx: Ctx, id: string) {
  await reassessCreditNote(ctx.tenantId, id);
  const note = await ctx.db.creditNote.findFirst({
    where: { id },
    include: {
      lines: { orderBy: { lineNo: "asc" } },
      invoice: { select: { id: true, invoiceNo: true, customerName: true, invoiceDate: true, pdfFilename: true, isStub: true } },
    },
  });
  if (!note) return null;

  // The credit returns against the invoice, live or archived (the rows
  // outlive their trip). Shown for information: nothing waits on them.
  const invoiceCollections =
    note.invoiceNoNormalized || note.invoiceId
      ? await ctx.db.collection.findMany({
          where: {
            type: "CREDIT_RETURN",
            OR: [
              ...(note.invoiceNoNormalized ? [{ invoiceNoNormalized: note.invoiceNoNormalized }] : []),
              ...(note.invoiceId ? [{ invoiceId: note.invoiceId }] : []),
            ],
          },
          select: {
            id: true,
            collectionNo: true,
            originalInvoiceNo: true,
            status: true,
            customerName: true,
            collectedAt: true,
            signedFilePath: true,
          },
          orderBy: { createdAt: "asc" },
          take: 50,
        })
      : [];

  return {
    id: note.id,
    creditNo: note.creditNo,
    invoiceNo: note.invoiceNo,
    collectionRef: note.collectionRef,
    creditDate: note.creditDate?.toISOString().slice(0, 10) ?? null,
    accountNo: note.accountNo,
    deliverToName: note.deliverToName,
    billToName: note.billToName,
    subtotal: num(note.subtotal),
    vatAmount: num(note.vatAmount),
    total: num(note.total),
    status: note.status,
    issues: (note.issues as unknown as CreditIssue[] | null) ?? [],
    readSource: note.readSource,
    readAt: note.readAt?.toISOString() ?? null,
    readError: note.readError,
    correctedFields: note.correctedFields,
    correctedBy: note.correctedBy,
    correctedFieldBy:
      note.correctedFieldBy && typeof note.correctedFieldBy === "object" && !Array.isArray(note.correctedFieldBy)
        ? note.correctedFieldBy
        : null,
    correctedAt: note.correctedAt?.toISOString() ?? null,
    /** What a correction or a sign-off sends back as basedOn / version. */
    version: creditNoteVersion(note.readAt, note.correctedAt),
    rejectReason: note.rejectReason,
    sourceFilename: note.sourceFilename,
    sourceFolder: note.sourceFolder,
    fileError: note.fileError,
    uploadedBy: note.uploadedBy,
    receivedAt: note.createdAt.toISOString(),
    signedByName: note.signedByName,
    signedByLogin: note.signedByLogin,
    signedAt: note.signedAt?.toISOString() ?? null,
    acknowledgedIssues: (note.acknowledgedIssues as unknown as CreditIssue[] | null) ?? [],
    acknowledgement: note.acknowledgement,
    signedFilename: note.signedFilename,
    filedAt: note.filedAt?.toISOString() ?? null,
    filingError: note.filingError,
    originalRemoved: note.originalRemoved,
    emailStatus: note.emailStatus,
    emailRecipient: note.emailRecipient,
    emailSentAt: note.emailSentAt?.toISOString() ?? null,
    emailError: note.emailError,
    rejectedBy: note.rejectedBy,
    rejectedAt: note.rejectedAt?.toISOString() ?? null,
    invoice: note.invoice
      ? { ...note.invoice, invoiceDate: note.invoice.invoiceDate?.toISOString().slice(0, 10) ?? null }
      : null,
    lines: note.lines.map((l) => ({
      lineNo: l.lineNo,
      productCode: l.productCode,
      shortName: l.shortName,
      bin: l.bin,
      description: l.description,
      qty: Number(l.qty),
      unitPrice: num(l.unitPrice),
      discountPct: num(l.discountPct),
      nett: num(l.nett),
      match: null, // a page on the previous bundle reads it
    })),
    invoiceCollections: invoiceCollections.map((c) => ({ ...c, collectedAt: c.collectedAt?.toISOString() ?? null })),
    // Pages on the previous bundle read these; nothing is linked any more.
    allocations: [],
    collections: [],
    candidates: [],
  };
}

export const GET = withAuth(async (
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const body = await detail(ctx, id);
  if (!body) return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
  return NextResponse.json({ creditNote: body });
});

export const PUT = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;
  const body = await request.json().catch(() => ({}));

  if (body.action === "reread") {
    const result = await rereadCreditNote(ctx.tenantId, id, ctx.name, { discardCorrections: body.discardCorrections === true });
    if (result.outcome === "not_found") return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
    if (result.outcome === "unread") {
      return NextResponse.json(
        { error: `The PDF could not be read: ${result.error}. The details typed in by hand were kept.`, creditNote: await detail(ctx, id) },
        { status: 502 }
      );
    }
    if (result.outcome === "closed") {
      return NextResponse.json({ error: "This credit note has been dealt with; it is no longer read again." }, { status: 409 });
    }
    if (result.outcome === "error") {
      return NextResponse.json({ error: `The file could not be fetched: ${result.error}` }, { status: 502 });
    }
  } else if (body.action === "correct") {
    const result = await correctCreditNote(ctx.tenantId, id, { details: body.details, basedOn: body.basedOn, confirm: body.confirm === true }, ctx.name);
    switch (result.outcome) {
      case "not_found":
        return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
      case "closed":
        return NextResponse.json({ error: "This credit note has already been signed or rejected." }, { status: 409 });
      case "invalid":
        return NextResponse.json({ error: result.error, field: result.field, line: result.line }, { status: 400 });
      case "changed":
        return NextResponse.json(
          {
            code: "NOTE_CHANGED",
            error: "This credit note was read again or corrected since you opened it. Check what it says now and type your changes again.",
            creditNote: await detail(ctx, id),
          },
          { status: 409 }
        );
      case "duplicate":
        return NextResponse.json(
          {
            code: "DUPLICATE_CREDIT_NO",
            error: `Credit note ${result.creditNo} is already in the queue (${result.heldBy.sourceFilename}). Reject one of them instead.`,
            field: "creditNo",
          },
          { status: 409 }
        );
    }
  } else if (body.action === "reject") {
    const result = await rejectCreditNote(ctx.tenantId, id, body.reason, ctx.name);
    if (result.outcome === "not_found") return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
    if (result.outcome === "invalid") return NextResponse.json({ error: result.error }, { status: 400 });
    if (result.outcome === "closed") {
      return NextResponse.json({ error: "This credit note has already been signed or rejected." }, { status: 409 });
    }
  } else if (body.action === "file") {
    // Retry whatever filing a signed note has left — never re-signs.
    const exists = await ctx.db.creditNote.findFirst({ where: { id }, select: { status: true } });
    if (!exists) return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
    if (exists.status !== "SIGNED") return NextResponse.json({ error: "Only a signed credit note is filed." }, { status: 409 });
    // Filing the signed copy now also sends the customer's email that waited for it.
    await finishSignedCreditNote(ctx.tenantId, id, ctx.name);
  } else {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const updated = await detail(ctx, id);
  if (!updated) return NextResponse.json({ error: "Credit note not found" }, { status: 404 });
  return NextResponse.json({ success: true, creditNote: updated });
});
