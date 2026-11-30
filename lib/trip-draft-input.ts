/**
 * trip-draft-input.ts
 * The rules for what a draft manual trip may hold, read from a request body.
 *
 * No imports, so the builder (components/admin/trip-builder/) and the route
 * (PUT /api/trip-drafts/[id]) apply the same rules. Shape only: whether an
 * invoice is free, and whether the driver and vehicle are this scope's, is
 * the server's to decide (lib/trip-draft.ts).
 */

export const DRAFT_LIMITS = {
  stops: 200,
  deliveriesPerStop: 50,
  customerName: 200,
  invoiceNo: 100,
  filename: 255,
  nop: 9999,
} as const;

export interface DraftDeliveryInput {
  invoiceNo: string;
  pdfFilename: string;
  nop: number;
}

export interface DraftStopInput {
  customerName: string;
  deliveries: DraftDeliveryInput[];
}

export interface DraftInput {
  /** YYYY-MM-DD. */
  tripDate: string;
  driverId: string | null;
  vehicleId: string | null;
  stops: DraftStopInput[];
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day as YYYY-MM-DD, or null. */
export function readIsoDay(raw: unknown): string | null {
  const m = ISO_DAY.exec(String(raw ?? "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return m[0];
}

/** NOP as the Excel route reads it: a whole number, blank or nonsense = 0. */
export function readNop(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), DRAFT_LIMITS.nop);
}

const optionalId = (raw: unknown): string | null => {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v && v.length <= 64 ? v : null;
};

/**
 * Read a draft from a request body. Customer names are trimmed (a blank one
 * is allowed while building; a deploy needs one), and stops with nothing on
 * them are kept — an empty visit is what the dispatcher adds invoices to.
 */
export function readDraftInput(body: unknown): { ok: true; value: DraftInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;

  const tripDate = readIsoDay(b.tripDate);
  if (!tripDate) return { ok: false, error: "Choose the trip's date." };

  if (!Array.isArray(b.stops)) return { ok: false, error: "The trip's stops are missing." };
  if (b.stops.length > DRAFT_LIMITS.stops) {
    return { ok: false, error: `A trip can have up to ${DRAFT_LIMITS.stops} stops.` };
  }

  const stops: DraftStopInput[] = [];
  const seen = new Set<string>();
  for (const [i, rawStop] of b.stops.entries()) {
    const s = (rawStop ?? {}) as Record<string, unknown>;
    const customerName = String(s.customerName ?? "").trim();
    if (customerName.length > DRAFT_LIMITS.customerName) {
      return { ok: false, error: `Stop ${i + 1}: the customer name is too long.` };
    }
    const rawDeliveries = Array.isArray(s.deliveries) ? s.deliveries : [];
    if (rawDeliveries.length > DRAFT_LIMITS.deliveriesPerStop) {
      return { ok: false, error: `Stop ${i + 1}: up to ${DRAFT_LIMITS.deliveriesPerStop} invoices per stop.` };
    }
    const deliveries: DraftDeliveryInput[] = [];
    for (const rawDelivery of rawDeliveries) {
      const d = (rawDelivery ?? {}) as Record<string, unknown>;
      const invoiceNo = String(d.invoiceNo ?? "").trim();
      const pdfFilename = String(d.pdfFilename ?? "").trim();
      if (!invoiceNo || invoiceNo.length > DRAFT_LIMITS.invoiceNo) {
        return { ok: false, error: `Stop ${i + 1}: an invoice has no number.` };
      }
      if (!pdfFilename || pdfFilename.length > DRAFT_LIMITS.filename || /[\\/]/.test(pdfFilename)) {
        return { ok: false, error: `Stop ${i + 1}: invoice ${invoiceNo} has no PDF.` };
      }
      // By filename here; the server checks by normalized number too.
      const fileKey = pdfFilename.toLowerCase();
      if (seen.has(fileKey)) return { ok: false, error: `Invoice ${invoiceNo} is on this trip twice.` };
      seen.add(fileKey);
      deliveries.push({ invoiceNo, pdfFilename, nop: readNop(d.nop) });
    }
    stops.push({ customerName, deliveries });
  }

  return {
    ok: true,
    value: { tripDate, driverId: optionalId(b.driverId), vehicleId: optionalId(b.vehicleId), stops },
  };
}

/**
 * What still stands between a draft and its preview, in words — the
 * builder's checklist and the preview route's refusal. A manual trip needs a
 * driver, a vehicle chosen on purpose, and at least one invoice; every stop
 * with an invoice needs a customer.
 */
export function draftReadiness(d: DraftInput): string[] {
  const missing: string[] = [];
  if (!d.driverId) missing.push("Choose a driver.");
  if (!d.vehicleId) missing.push("Choose the vehicle.");
  const deliveries = d.stops.reduce((n, s) => n + s.deliveries.length, 0);
  if (deliveries === 0) missing.push("Add at least one invoice.");
  d.stops.forEach((s, i) => {
    if (s.deliveries.length > 0 && !s.customerName) missing.push(`Stop ${i + 1} needs a customer.`);
  });
  return missing;
}
