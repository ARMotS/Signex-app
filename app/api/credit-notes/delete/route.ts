import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { MAX_DELETE, deleteCreditNotes, deleteReason } from "@/lib/credit-delete";

/**
 * Delete credit notes and their PDFs (lib/credit-delete.ts).
 *
 *   POST { ids, reason?, confirmSigned? } — each note deleted or refused on
 *        its own: deleted · not_found · needs_confirm (signed, and
 *        confirmSigned not given) · busy (signed moments ago, still being
 *        filed) · failed (a PDF could not be deleted; nothing was).
 *
 * At most MAX_DELETE ids per request — the page sends batches. ADMIN only;
 * ids from another scope are not_found, like any id that does not exist.
 */

export const maxDuration = 60;

export const POST = withAuth(async (request: NextRequest) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const body = await request.json().catch(() => ({}));
  const ids: unknown = body.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)) {
    return NextResponse.json({ error: "ids must be a list of credit note ids" }, { status: 400 });
  }
  if (ids.length > MAX_DELETE) {
    return NextResponse.json({ error: `At most ${MAX_DELETE} credit notes at once` }, { status: 400 });
  }

  const results = await deleteCreditNotes(ctx.tenantId, ids as string[], {
    by: ctx.name,
    reason: deleteReason(body.reason),
    confirmSigned: body.confirmSigned === true,
  });
  return NextResponse.json({ results });
});
