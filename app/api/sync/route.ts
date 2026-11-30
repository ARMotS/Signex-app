import { NextRequest, NextResponse } from "next/server";
import { getSessionContext } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { buildInvoicesTopic, buildSyncCursor } from "@/lib/sync-cursor";
import { navBadges } from "@/lib/nav-badges";
import { scheduleAutomaticInvoiceLook } from "@/lib/invoice-folder-autosync";

/**
 * GET /api/sync — the change feed.
 *
 * Returns an opaque cursor describing the current state of the caller's data.
 * Clients poll this and refetch the real payload only when the cursor moves,
 * which keeps an idle tab costing one small indexed query instead of a full
 * trip-sheet-with-stops fetch.
 *
 * What each role sees is deliberately different:
 *   - a DRIVER's cursor covers only their own trip sheets and stops, so another
 *     driver signing does not wake their device;
 *   - an ADMIN's cursor covers the whole scope, because the dashboard is
 *     watching every driver's progress.
 *
 * The cursor is opaque on purpose. Clients must compare it for equality and
 * nothing else — its shape is free to change without a client release.
 */

/** Polled continuously; a cached response would defeat the entire mechanism. */
export const dynamic = "force-dynamic";

/**
 * The poll itself answers in milliseconds; this is for the invoice folder look
 * an office poll schedules after its response (lib/invoice-folder-autosync.ts).
 * The poll's OWN work has a much shorter limit (POLL_BUDGET_MS), so this never
 * lets a stalled database hold every open tab's poll for a minute.
 */
export const maxDuration = 60;

/**
 * How long the poll's own work may take before it answers 503. Its queries
 * are small indexed aggregates; past this the database is in trouble, and the
 * tab backs off (useLiveSync) rather than wait. The pool already bounds
 * getting a connection (5 s); this bounds a query that stalls once it has one.
 */
const POLL_BUDGET_MS = 10_000;

export const GET = withAuth(async (request: NextRequest) => {
  const work = answer(request);
  // Settled here: once the timer has answered, a late failure is no one's.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<NextResponse>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          NextResponse.json(
            { error: "The server is slow to answer — trying again shortly.", code: "SYNC_SLOW" },
            { status: 503, headers: { "Cache-Control": "no-store, must-revalidate", "Retry-After": "15" } }
          )
        ),
      POLL_BUDGET_MS
    );
  });
  try {
    // A rejection from the work (a revoked session, …) passes through as before.
    return await Promise.race([work, slow]);
  } finally {
    clearTimeout(timer);
  }
});

async function answer(request: NextRequest): Promise<NextResponse> {
  // The session context, not getScope(): this route needs only the scope id
  // (the cursor helpers take it first), and one session check per poll.
  // A COMPANY_ADMIN with no branch chosen — the one case getScope() refuses —
  // has no data to watch, but the poll still carries its session check, so it
  // gets a fixed cursor rather than a 403 the layout would read as an auth
  // problem.
  const ctx = await getSessionContext();
  if (ctx.role === "COMPANY_ADMIN" && !ctx.isViewingOtherScope) {
    return NextResponse.json(
      { cursor: "no-branch", attention: 0, badges: { tripSheets: 0, courier: 0, collections: 0, credits: 0 } },
      { headers: { "Cache-Control": "no-store, must-revalidate" } }
    );
  }
  const isDriver = ctx.role === "DRIVER";
  // Topics are the office's, and only those named (useLiveSync's `topic`).
  // `watch` picks what to stamp, never which scope: that is the session's.
  const watch = new Set((request.nextUrl.searchParams.get("watch") ?? "").split(",").slice(0, 5));
  const watchInvoices = !isDriver && watch.has("invoices");

  // While anyone in the office has Signex open, the invoice folder is looked
  // at every couple of minutes, after this response, so lists and reports
  // keep up with PDFs that arrive in OneDrive (throttled in memory, then
  // claimed per scope; usually nothing at all).
  if (!isDriver) scheduleAutomaticInvoiceLook(ctx.tenantId);

  const [cursor, badges, invoices] = await Promise.all([
    buildSyncCursor(ctx.tenantId, {
      // For a driver session the session id IS the driver row id, so this needs
      // no extra lookup. Scoping to it is what stops one driver's activity from
      // waking every other device in the fleet.
      driverId: isDriver ? ctx.userId : undefined,
    }),
    // The office's nav badges ride on this poll instead of timers of their
    // own (lib/nav-badges.ts). Every other role here is office: a company
    // admin with no branch chosen has already been answered above.
    isDriver ? null : navBadges(ctx.tenantId),
    // A topic is an extra: its failure drops `topics` from this answer, never
    // the poll itself — that carries the session check and the badges.
    watchInvoices
      ? buildInvoicesTopic(ctx.tenantId).catch((err) => {
          console.error(`Invoices topic failed for scope ${ctx.tenantId}:`, err);
          return null;
        })
      : null,
  ]);

  // `attention` is the Courier badge for tabs still on the previous bundle.
  const body = badges ? { ...cursor, attention: badges.courier, badges } : cursor;
  return NextResponse.json(invoices ? { ...body, topics: { invoices } } : body, {
    headers: {
      "Cache-Control": "no-store, must-revalidate",
    },
  });
}
