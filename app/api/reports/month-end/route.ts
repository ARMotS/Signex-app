import { NextRequest, NextResponse } from "next/server";
import { getSessionContext, requireRole } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { logAudits } from "@/lib/audit";
import { parseTzOffset } from "@/lib/day-window";
import { branchesVisibleTo } from "@/lib/branch-overview";
import {
  buildMonthEndWorkbook,
  distinctBranchNames,
  MAX_WORKBOOK_BYTES,
  monthLabel,
  monthWindow,
  parseReportMonth,
  readMonthEnd,
} from "@/lib/month-end-report";

// Several branches, four areas each, read from the database only.
export const maxDuration = 60;

/**
 * GET /api/reports/month-end?month=YYYY-MM&branches=id,id&tzOffset=&tz=&format=json|xlsx
 *
 * One month of invoices, collections, courier sheets and credit notes across
 * the caller's branches (lib/month-end-report.ts). COMPANY_ADMIN: its
 * allocated branches; SUPER_ADMIN: every branch. `branches` narrows that list
 * and is checked against it — a branch outside it is 404, never read.
 * Read-only and database-only: no branch's folders are touched.
 *
 * format=json (default): the per-branch summary for the screen.
 * format=xlsx: the workbook, audited as an EXPORT in each branch's own log.
 *
 * getSessionContext, not getScope: a company admin reports from its home
 * scope, with no branch chosen, as on Usage and My branches.
 */
export const GET = withAuth(async (request: NextRequest) => {
  const ctx = await getSessionContext();
  requireRole(ctx, "COMPANY_ADMIN", "SUPER_ADMIN");
  const params = request.nextUrl.searchParams;

  const month = parseReportMonth(params.get("month"));
  if (!month) return NextResponse.json({ error: "Choose a month (YYYY-MM)." }, { status: 400 });
  const format = params.get("format") ?? "json";
  if (format !== "json" && format !== "xlsx") {
    return NextResponse.json({ error: "Unknown format." }, { status: 400 });
  }

  // Labelled across everything the caller may see, before narrowing: a branch
  // reads the same on screen and in a workbook of it alone.
  const visible = distinctBranchNames(await branchesVisibleTo(ctx));
  const asked = (params.get("branches") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let branches = visible;
  if (asked.length) {
    const byId = new Map(visible.map((b) => [b.tenantId, b]));
    if (asked.some((id) => !byId.has(id))) {
      return NextResponse.json({ error: "Branch not found" }, { status: 404 });
    }
    const wanted = new Set(asked);
    branches = visible.filter((b) => wanted.has(b.tenantId));
  }

  const win = monthWindow(month, parseTzOffset(params.get("tzOffset")), params.get("tz"));
  const generatedAt = new Date();
  const report = await readMonthEnd(branches, win);

  if (format === "json") {
    return NextResponse.json(
      {
        month,
        label: monthLabel(month),
        generatedAt: generatedAt.toISOString(),
        // Every branch the caller may report on (the screen's choices); `branches` is what was read.
        available: visible.map(({ tenantId, name, companyName }) => ({ tenantId, name, companyName })),
        branches: report.map((b) => b.summary),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const { buffer, rows } = buildMonthEndWorkbook(report, {
    month,
    generatedAt,
    offsetAt: win.offsetAt,
    generatedBy: ctx.name ?? null,
  });

  // Before the audit: a workbook that cannot be sent was not exported.
  if (buffer.length > MAX_WORKBOOK_BYTES) {
    return NextResponse.json(
      { error: "The workbook is too big to download in one go. Choose fewer branches and download them in parts." },
      { status: 413 }
    );
  }

  // In each branch's own log: its data left Signex. Row counts only, never amounts.
  // A branch that could not be read sent nothing, and is not counted.
  const read = report.filter((b) => !b.summary.failed);
  // One insert for every branch: this runs at the end of a request that may
  // have used most of its time, on a pool of 5 connections.
  await logAudits(
    read.map((b) => {
      const r = b.rows;
      const counts = {
        invoices: r.invoices.length,
        collections: r.collections.length,
        courier: r.courier.length,
        credits: r.credits.length,
      };
      return {
        action: "EXPORT" as const,
        entity: "month_end_report",
        details: `Month-end report for ${monthLabel(month)} exported (${read.length} branch${read.length === 1 ? "" : "es"})`,
        metadata: { format: "xlsx", month, branches: read.length, rows: counts },
        tenantId: b.summary.tenantId,
      };
    })
  );

  const filename = `signex-month-end-${month}.xlsx`;
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Report-Rows": String(rows),
    },
  });
});
