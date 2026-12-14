import { NextRequest, NextResponse } from "next/server";
import type { CreditNoteStatus, Prisma } from "@prisma/client";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { logAudit } from "@/lib/audit";
import { looksLikePdf, MAX_INVOICE_UPLOAD_BYTES, sanitizeInvoiceFilename } from "@/lib/invoices";
import { uploadCreditNote } from "@/lib/credit-intake";
import { scheduleCreditsWork } from "@/lib/credit-signoff";
import type { CreditIssue } from "@/lib/credit-note";
import { isChainWarning } from "@/lib/credit-warnings";
import { readInvoiceNoPattern } from "@/lib/config";
import { normalizeInvoiceNo } from "@/lib/invoice-number";
import { parseTzOffset } from "@/lib/day-window";
import { applyFilter, dateWindowOf, facetsOf, pageOf, parseFilterState, parsePageSize, toCsv, type FilterAccessors } from "@/lib/record-filter";
import { missingInvoiceSummary } from "@/lib/credit-missing-invoices";
import { groupMissingInvoices, INVOICE_MISSING } from "@/lib/missing-invoices";

/**
 * The Credits page.
 *
 *   GET  ?status=&q=  — this scope's credit notes, newest first, with the
 *        credits folder's state. Opening (and polling) the page also looks at
 *        the folder, after the response and throttled per scope.
 *        ?view=page — the filter bar's shape (lib/record-filter.ts): one
 *        25-row page of the filtered notes, facets, `format=csv` for all.
 *        `status=INVOICE_MISSING` (a tag, not a status) keeps the notes whose
 *        invoice Signex has no record of, and adds `missingInvoiceList`: one
 *        entry per such invoice (`format=csv&group=invoice` for all of them).
 *   POST (multipart: file) — "Upload credit note": stored in Originals/ and
 *        read, exactly as if the accounting software had written it.
 *
 * ADMIN only. Every read goes through the scoped client — like the dashboard,
 * this aggregates the whole scope on every poll, so a scoping bug here would
 * be a standing side channel (covered in tests/isolation.test.ts).
 */

const STATUSES: CreditNoteStatus[] = ["RECEIVED", "NEEDS_REVIEW", "SIGNED", "REJECTED"];

/**
 * Exactly what toRow reads. Not the whole row: a list of up to 2000 has no use
 * for the drawn `signature` (a PNG data URL until the note is filed) or the
 * other sign-off and read detail, which the note's own page loads.
 */
const LIST_SELECT = {
  id: true,
  creditNo: true,
  invoiceNo: true,
  invoiceNoNormalized: true,
  collectionRef: true,
  creditDate: true,
  deliverToName: true,
  billToName: true,
  accountNo: true,
  total: true,
  status: true,
  issues: true,
  sourceFilename: true,
  sourceFolder: true,
  fileError: true,
  readSource: true,
  uploadedBy: true,
  signedByName: true,
  signedAt: true,
  filingError: true,
  emailStatus: true,
  emailError: true,
  createdAt: true,
} satisfies Prisma.CreditNoteSelect;

type ListedNote = Prisma.CreditNoteGetPayload<{ select: typeof LIST_SELECT }>;

/**
 * `missing`: the normalized invoice numbers Signex has no record of
 * (lib/credit-missing-invoices.ts) — absent on the legacy list, which never
 * flags a row.
 */
function toRow(n: ListedNote, missing?: Set<string>) {
  const issues = (n.issues as unknown as CreditIssue[] | null) ?? [];
  return {
    id: n.id,
    creditNo: n.creditNo,
    invoiceNo: n.invoiceNo,
    invoiceNoNormalized: n.invoiceNoNormalized,
    // Credited in the accounting software, never brought into Signex. A
    // rejected note credits nothing, so it never counts.
    invoiceMissing: n.status !== "REJECTED" && !!n.invoiceNoNormalized && !!missing?.has(n.invoiceNoNormalized),
    collectionRef: n.collectionRef,
    creditDate: n.creditDate?.toISOString().slice(0, 10) ?? null,
    customerName: n.deliverToName ?? n.billToName,
    accountNo: n.accountNo,
    total: n.total === null ? null : Number(n.total),
    status: n.status,
    reviewCount: issues.filter((i) => i.level === "review").length,
    warningCount: issues.filter((i) => i.level === "warning").length,
    // What Signex knows about the invoice — shown on the row, never blocking.
    chainWarnings: issues.filter(isChainWarning).map((i) => ({ code: i.code, message: i.message })),
    // A page on the previous bundle reads these; a note links to no collection.
    collectionNos: [] as string[],
    sourceFilename: n.sourceFilename,
    sourceFolder: n.sourceFolder,
    fileError: n.fileError,
    readSource: n.readSource,
    uploadedBy: n.uploadedBy,
    signedByName: n.signedByName,
    signedAt: n.signedAt?.toISOString() ?? null,
    filingError: n.filingError,
    emailStatus: n.emailStatus,
    emailError: n.emailError,
    receivedAt: n.createdAt.toISOString(),
  };
}

type Row = ReturnType<typeof toRow>;

/** Notes read per list request; a date range reaches past it. */
const NOTE_READ_CAP = 2000;

const CSV_HEADERS = ["Credit No", "Credit date", "Invoice No", "Customer", "Account", "Total", "Status", "Review issues", "Warnings", "Invoice warnings", "Signed by", "Signed at", "File", "Invoice in Signex"];
const MISSING_CSV_HEADERS = ["Invoice No", "Customer", "Credit notes", "Credit note count", "First credited", "Last credited"];

/** Missing invoices shown on the page; the CSV carries every one. */
const MISSING_LIST_CAP = 100;

export const GET = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const { searchParams } = new URL(request.url);

  if (searchParams.get("view") === "page") {
    const state = parseFilterState(searchParams);
    // A date range narrows the read itself (the list dates a note by its
    // credit date, else when it arrived), so it reaches notes older than the
    // newest 2000. applyFilter still decides each row exactly.
    const { since, until } = dateWindowOf(state);
    const window = since || until ? { ...(since && { gte: since }), ...(until && { lt: until }) } : null;
    const [notes, pattern, grouped, account, missing] = await Promise.all([
      ctx.db.creditNote.findMany({
        ...(window && { where: { OR: [{ creditDate: window }, { creditDate: null, createdAt: window }] } }),
        orderBy: [{ creditDate: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
        take: NOTE_READ_CAP,
        select: LIST_SELECT,
      }),
      readInvoiceNoPattern(ctx.tenantId),
      ctx.db.creditNote.groupBy({ by: ["status"], _count: { _all: true } }),
      ctx.db.cloudAccount.findFirst({
        where: { provider: "onedrive" },
        select: { creditsFolderPath: true, creditsCheckedAt: true, creditsError: true },
      }),
      missingInvoiceSummary(ctx.tenantId),
    ]);
    if (account?.creditsFolderPath) scheduleCreditsWork(ctx.tenantId);

    const all = notes.map((n) => toRow(n, missing.keys));
    const acc: FilterAccessors<Row> = {
      search: (r) => [
        r.creditNo,
        r.invoiceNo,
        r.invoiceNo ? normalizeInvoiceNo(r.invoiceNo, pattern) : null,
        r.collectionRef,
        r.customerName,
        r.accountNo,
        r.sourceFilename,
      ],
      date: (r) => r.creditDate ?? r.receivedAt,
      status: (r) => r.status,
      tags: (r) => (r.invoiceMissing ? [INVOICE_MISSING] : []),
      customer: (r) => r.customerName,
      flag: (r) => r.reviewCount + r.warningCount > 0,
      number: (r) => r.creditNo ?? "",
    };
    const rows = applyFilter(all, state, acc, new Date(), parseTzOffset(searchParams.get("tzOffset")));
    const showMissing = state.status.includes(INVOICE_MISSING);
    const missingList = showMissing ? groupMissingInvoices(rows.filter((r) => r.invoiceMissing)) : [];

    if (searchParams.get("format") === "csv" && searchParams.get("group") === "invoice") {
      // One line per invoice the branch has to find and bring in.
      const list = groupMissingInvoices(rows.filter((r) => r.invoiceMissing));
      await logAudit({
        action: "EXPORT",
        entity: "credit_notes",
        details: `Missing invoices CSV exported (${list.length} rows)`,
        metadata: { format: "csv", rows: list.length, list: "missing_invoices" },
        tenantId: ctx.tenantId,
      });
      const csv = toCsv(
        MISSING_CSV_HEADERS,
        list.map((m) => [
          m.invoiceNo, m.customerName,
          m.notes.map((n) => n.creditNo).filter(Boolean).join(" "), m.notes.length,
          m.firstCredited, m.lastCredited,
        ])
      );
      return new NextResponse(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="signex-missing-invoices-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    }

    if (searchParams.get("format") === "csv") {
      await logAudit({
        action: "EXPORT",
        entity: "credit_notes",
        details: `Credit notes CSV exported (${rows.length} rows)`,
        metadata: { format: "csv", rows: rows.length },
        tenantId: ctx.tenantId,
      });
      const csv = toCsv(
        CSV_HEADERS,
        rows.map((r) => [
          r.creditNo, r.creditDate, r.invoiceNo, r.customerName, r.accountNo,
          r.total === null ? "" : r.total.toFixed(2), r.status, r.reviewCount, r.warningCount,
          r.chainWarnings.map((w) => w.message).join(" | "), r.signedByName, r.signedAt, r.sourceFilename,
          r.invoiceMissing ? "No" : r.invoiceNoNormalized && r.status !== "REJECTED" ? "Yes" : "",
        ])
      );
      return new NextResponse(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="signex-credit-notes-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    }

    const page = pageOf(rows, searchParams.get("after"), parsePageSize(searchParams.get("size")));
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<CreditNoteStatus, number>;
    for (const g of grouped) counts[g.status] = g._count._all;
    return NextResponse.json({
      folder: {
        connected: !!account,
        path: account?.creditsFolderPath ?? null,
        checkedAt: account?.creditsCheckedAt?.toISOString() ?? null,
        error: account?.creditsError ?? null,
      },
      counts,
      creditNotes: page.items,
      total: page.total,
      next: page.next,
      capped: notes.length >= NOTE_READ_CAP,
      facets: facetsOf(all, acc),
      // The tab's count: the whole scope, whatever the filters (as `counts`).
      missingInvoices: { notes: missing.notes, invoices: missing.keys.size },
      ...(showMissing && {
        missingInvoiceList: missingList.slice(0, MISSING_LIST_CAP),
        missingInvoiceTotal: missingList.length,
        // Notes behind those invoices, and invoices credited more than once
        // (often one note brought in twice under different file names).
        missingInvoiceNoteTotal: missingList.reduce((n, m) => n + m.notes.length, 0),
        missingInvoiceMultiple: missingList.filter((m) => m.notes.length > 1).length,
      }),
    });
  }

  const status = searchParams.get("status");
  const q = (searchParams.get("q") ?? "").trim().slice(0, 60);

  const where: Prisma.CreditNoteWhereInput = {
    ...(status && STATUSES.includes(status as CreditNoteStatus) ? { status: status as CreditNoteStatus } : {}),
    ...(q
      ? {
          OR: [
            { creditNo: { contains: q, mode: "insensitive" } },
            { invoiceNo: { contains: q, mode: "insensitive" } },
            { collectionRef: { contains: q, mode: "insensitive" } },
            { deliverToName: { contains: q, mode: "insensitive" } },
            { billToName: { contains: q, mode: "insensitive" } },
            { accountNo: { contains: q, mode: "insensitive" } },
            { sourceFilename: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [notes, grouped, account] = await Promise.all([
    ctx.db.creditNote.findMany({
      where,
      orderBy: [{ creditDate: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      take: 200,
      select: LIST_SELECT,
    }),
    ctx.db.creditNote.groupBy({ by: ["status"], _count: { _all: true } }),
    ctx.db.cloudAccount.findFirst({
      where: { provider: "onedrive" },
      select: { creditsFolderPath: true, creditsCheckedAt: true, creditsError: true },
    }),
  ]);

  if (account?.creditsFolderPath) scheduleCreditsWork(ctx.tenantId);

  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<CreditNoteStatus, number>;
  for (const g of grouped) counts[g.status] = g._count._all;

  return NextResponse.json({
    folder: {
      connected: !!account,
      path: account?.creditsFolderPath ?? null,
      checkedAt: account?.creditsCheckedAt?.toISOString() ?? null,
      error: account?.creditsError ?? null,
    },
    counts,
    creditNotes: notes.map((n) => toRow(n)),
  });
});

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);

  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Choose a PDF to upload" }, { status: 400 });
  }
  if (file.size > MAX_INVOICE_UPLOAD_BYTES) {
    return NextResponse.json({ error: "That file is too large" }, { status: 400 });
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!looksLikePdf(buffer)) {
    return NextResponse.json({ error: "That file is not a PDF (no PDF header found)" }, { status: 400 });
  }
  // Kept under its own name: the accounting software's name (CR-407712-C007H014)
  // is what the office will look for in the folder.
  const filename = sanitizeInvoiceFilename(file.name);
  if (!filename) {
    return NextResponse.json({ error: "That filename cannot be used" }, { status: 400 });
  }

  const result = await uploadCreditNote(ctx.tenantId, filename, buffer, ctx.name);
  switch (result.outcome) {
    case "not_configured":
      return NextResponse.json(
        { error: "Choose a credits folder in Settings → OneDrive first." },
        { status: 409 }
      );
    case "conflict":
      return NextResponse.json(
        { error: `${result.filename} is already in the credits folder.`, conflict: true },
        { status: 409 }
      );
    case "closed":
      return NextResponse.json({ error: "That credit note has already been dealt with." }, { status: 409 });
    default:
      return NextResponse.json({ success: true, ...result });
  }
});
