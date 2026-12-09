import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { INVOICE_HEADER_FIELDS, correctInvoiceHeader } from "@/lib/invoice-correction";
import { CHAIN_STATUS_LABEL, loadInvoiceChain } from "@/lib/invoice-chain";

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/**
 * The invoice chain: the invoice, its delivery, the collections credited
 * against it and the credit notes that paid for them, with a per-item
 * balance (lib/invoice-chain.ts). ADMIN only; another scope's id is 404.
 * Nothing priced beyond the credit notes' own totals, which only the office sees.
 */
export const GET = withAuth(async (
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const chain = await loadInvoiceChain(ctx.tenantId, id);
  if (!chain) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  const { invoice } = chain;

  return NextResponse.json({
    invoice: {
      id: invoice.id,
      invoiceNo: invoice.invoiceNo,
      invoiceDate: day(invoice.invoiceDate),
      customerName: invoice.customerName ?? invoice.deliverToName ?? invoice.billToName,
      pdfFilename: invoice.pdfFilename,
      isStub: invoice.isStub,
    },
    status: chain.status,
    statusLabel: CHAIN_STATUS_LABEL[chain.status],
    deliveries: [
      ...chain.deliveries.live.map((s) => ({
        live: true,
        driverName: s.tripSheet?.driver?.name ?? null,
        tripDate: iso(s.tripSheet?.date),
        sourceFilename: s.tripSheet?.sourceFilename ?? null,
        stopNumber: s.stopNumber,
        signed: s.status === "SIGNED",
        signedAt: iso(s.signedAt),
        signedByName: s.signedByName,
        invoiceFile: s.invoiceFile,
      })),
      ...chain.deliveries.archived.map((s) => ({
        live: false,
        driverName: s.driverName,
        tripDate: iso(s.tripDate),
        sourceFilename: s.sourceFilename,
        stopNumber: s.stopNumber,
        signed: !!s.signedAt,
        signedAt: iso(s.signedAt),
        signedByName: s.signedByName,
        invoiceFile: invoice.pdfFilename,
      })),
    ],
    collections: chain.collections.map((c) => ({
      id: c.id,
      collectionNo: c.collectionNo,
      type: c.type,
      originalInvoiceNo: c.originalInvoiceNo,
      status: c.status,
      collectedAt: iso(c.collectedAt),
      expectedQty: c.expectedQty,
      collectedQty: c.collectedQty,
      hasVariance: c.hasVariance,
      exceptionReason: c.exceptionReason,
      live: !!c.tripSheetId,
      signedFilePath: c.signedFilePath,
      sourceFilePath: c.sourceFilePath,
      signedIncludesSource: c.signedIncludesSource,
      itemsListed: c.lines.filter((l) => !l.isExtra).reduce((n, l) => n + l.qtyListed, 0),
      itemsCollected: c.lines.reduce((n, l) => n + (l.qtyCollected ?? 0), 0),
      hasLines: c.lines.length > 0,
    })),
    creditNotes: chain.creditNotes.map((n) => ({
      id: n.id,
      creditNo: n.creditNo,
      creditDate: day(n.creditDate),
      total: n.total === null ? null : Number(n.total),
      status: n.status,
      signedAt: iso(n.signedAt),
      signedByName: n.signedByName,
      signedFilename: n.signedFilename,
      // Pages on the previous bundle read these; a note is linked to its
      // invoice only now.
      collectionIds: [],
      allocations: [],
    })),
    balance: [],
  });
});

/**
 * Correct an invoice's date, customer, Deliver to or Invoice to by hand — for a scan nobody could
 * read, or a PDF whose header was read wrong (lib/invoice-correction.ts, shared
 * with the Invoices tab's bulk edit).
 *
 * ADMIN only, and addressed by the registry row's id (the Invoices page has it
 * as `recordId`); an id from another scope is 404 through the scoped client.
 * A corrected date, Deliver to or Invoice to (the fields read off the PDF)
 * marks the header MANUAL — sent unchanged too, since the person confirmed
 * it — so a background read finishing later never overwrites what a person
 * decided. The customer is the trip sheet's, so a
 * later sheet naming it differently still wins, as before.
 */
export const PATCH = withAuth(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;

  const body = await request.json().catch(() => ({}));
  const values = Object.fromEntries(
    INVOICE_HEADER_FIELDS.filter((k) => body?.[k] !== undefined).map((k) => [k, body[k]])
  );
  if (Object.keys(values).length === 0) {
    return NextResponse.json({ error: "Nothing to change" }, { status: 400 });
  }

  const result = await correctInvoiceHeader(ctx.tenantId, id, { values }, ctx.name, { confirmRead: true });
  if (result.outcome === "not_found") return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  if (result.outcome === "invalid") return NextResponse.json({ error: result.error }, { status: 400 });
  if (result.outcome === "changed") {
    // The PDF's header was read while the form was open: nothing written.
    return NextResponse.json(
      {
        error: "The invoice's header was read from the PDF while you were editing — nothing was saved. Check what it says now, then save again.",
        code: "HEADER_CHANGED",
      },
      { status: 409 }
    );
  }
  const updated = result.invoice;

  return NextResponse.json({
    success: true,
    invoiceDate: updated.invoiceDate?.toISOString().slice(0, 10) ?? null,
    customerName: updated.customerName,
    deliverToName: updated.deliverToName,
    billToName: updated.billToName,
    headerSource: updated.headerSource,
  });
});
