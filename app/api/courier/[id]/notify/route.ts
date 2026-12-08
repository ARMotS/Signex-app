import { NextRequest, NextResponse } from "next/server";
import { getScope, requireOffice } from "@/lib/tenant";
import { withAuth } from "@/lib/api-handler";
import { getCourierSheet } from "@/lib/courier-import";
import { sendCourierConfirmation, type CourierEmailOutcome } from "@/lib/courier-confirm";

type Ctx = { params: Promise<{ id: string }> };

/** Attaching the signed copies reads each one from OneDrive. */
export const maxDuration = 60;

const STATUS: Partial<Record<CourierEmailOutcome, number>> = {
  not_found: 404,
  not_ready: 409,
  in_flight: 409,
  choose_customer: 400,
};

const MESSAGE: Partial<Record<CourierEmailOutcome, string>> = {
  not_found: "Courier trip sheet not found",
  not_ready: "The email goes once the courier has signed and every signed copy is filed.",
  in_flight: "The email is being sent right now.",
  no_email: "There is no email address for this customer — add one to their contact first.",
  choose_customer: "This sheet has several customers — reload the page and resend from the customer's own email.",
};

/**
 * The office's Send / Resend for the customers' emails. ADMIN only.
 * Body: { force?: boolean, customerId?: string } — force re-sends one already
 * sent; customerId sends only that customer's (else every customer's).
 */
export const POST = withAuth(async (request: NextRequest, { params }: Ctx) => {
  const ctx = await getScope();
  requireOffice(ctx);
  const { id } = await params;
  const body = await request.json().catch(() => ({}));

  const result = await sendCourierConfirmation(ctx.tenantId, id, {
    force: body?.force === true,
    userName: ctx.name ?? null,
    customerId: typeof body?.customerId === "string" ? body.customerId : null,
  });
  const status = STATUS[result.outcome] ?? 200;
  if (status === 404) return NextResponse.json({ error: MESSAGE.not_found }, { status });
  return NextResponse.json(
    {
      ...result,
      success: result.outcome === "sent" || result.outcome === "already_sent",
      ...(MESSAGE[result.outcome] ? { error: MESSAGE[result.outcome] } : result.error ? { error: result.error } : {}),
      sheet: await getCourierSheet(ctx.tenantId, id),
    },
    { status }
  );
});
