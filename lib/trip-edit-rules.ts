/**
 * trip-edit-rules.ts
 * The rules for editing a trip after it went out, shared by the server
 * (lib/trip-edit.ts) and the screens (the office's trip card and the
 * driver's run). No imports, so the browser runs the same code.
 *
 *   • A stop that is done is LOCKED: a signed delivery, or a collection-only
 *     stop whose every collection has an outcome. It keeps its number; the
 *     office reorders only what is still to do, into the numbers left over.
 *   • A delivery added to a live run goes after the last unlocked stop for
 *     the same customer, else at the end — as the trip builder places a pick.
 *   • A collection added to a live run (session 9b) joins the last unlocked
 *     stop for its customer, else becomes a collection-only stop at the end.
 *     It is numbered {sheet}-C{n} past every number that sheet ever issued.
 *   • Every office edit leaves a short note on the trip (`officeEdits`) that
 *     the driver's run shows until they tap OK.
 */

export interface OfficeEdit {
  /** ISO time of the edit. */
  at: string;
  text: string;
}

/** How many notes a trip keeps; the oldest go first. */
export const OFFICE_EDITS_KEPT = 20;
/** Most invoices added to a live run in one go. */
export const ADD_DELIVERIES_MAX = 50;
export const EDIT_CUSTOMER_MAX = 120;
export const EDIT_NOP_MAX = 9999;

/** The stored notes, whatever the column holds (null on a trip never edited). */
export function readOfficeEdits(raw: unknown): OfficeEdit[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    if (!e || typeof e !== "object") return [];
    const { at, text } = e as Record<string, unknown>;
    if (typeof at !== "string" || typeof text !== "string" || !text) return [];
    if (Number.isNaN(Date.parse(at))) return [];
    return [{ at, text }];
  });
}

export function appendOfficeEdit(list: readonly OfficeEdit[], entry: OfficeEdit): OfficeEdit[] {
  return [...list, entry].slice(-OFFICE_EDITS_KEPT);
}

/**
 * The notes a driver has not tapped OK on: newer than `seenAt` (the newest
 * note's time when they last did). Nothing seen yet means every note.
 */
export function unseenOfficeEdits(list: readonly OfficeEdit[], seenAt: string | null): OfficeEdit[] {
  const seen = seenAt ? Date.parse(seenAt) : NaN;
  if (Number.isNaN(seen)) return [...list];
  return list.filter((e) => Date.parse(e.at) > seen);
}

export interface EditStop {
  id: string;
  stopNumber: number;
  invoiceNumber: string;
  status: string;
  collections?: { status: string }[] | null;
}

/** Done, and so fixed in place: signed, or every collection on a collection-only stop has an outcome. */
export function isStopLocked(stop: EditStop): boolean {
  if (stop.status === "SIGNED") return true;
  if (stop.invoiceNumber) return false;
  const collections = stop.collections ?? [];
  return collections.length > 0 && collections.every((c) => c.status !== "PENDING");
}

/**
 * Stop numbers for a new order of the unlocked stops. Locked stops keep
 * theirs; the unlocked ones, in `order`, take the lowest numbers no locked
 * stop holds. Gaps left by stops taken off the run close up.
 *
 * `order` must name every unlocked stop exactly once (and no locked one) —
 * null otherwise, so a stale screen cannot drop or duplicate a stop.
 */
export function planStopNumbers(stops: readonly EditStop[], order: readonly string[]): Map<string, number> | null {
  const unlocked = new Set(stops.filter((s) => !isStopLocked(s)).map((s) => s.id));
  if (order.length !== unlocked.size || new Set(order).size !== order.length) return null;
  if (order.some((id) => !unlocked.has(id))) return null;

  const taken = new Set(stops.filter(isStopLocked).map((s) => s.stopNumber));
  const numbers = new Map<string, number>();
  for (const s of stops) if (isStopLocked(s)) numbers.set(s.id, s.stopNumber);
  let next = 1;
  for (const id of order) {
    while (taken.has(next)) next++;
    numbers.set(id, next);
    taken.add(next);
  }
  return numbers;
}

/**
 * The unlocked order with new stops placed: each after the last unlocked stop
 * (already placed or new) whose customer has the same key, else at the end.
 * `keyOf` is the customer comparison (companyKey on the server); a blank key
 * never groups. New stops are referred to by their `ref`.
 */
export function placeNewStops<T extends { ref: string; customerName: string }>(
  unlocked: readonly { id: string; customerName: string }[],
  added: readonly T[],
  keyOf: (name: string) => string
): string[] {
  const order = unlocked.map((s) => ({ id: s.id, key: keyOf(s.customerName) }));
  for (const a of added) {
    const key = keyOf(a.customerName);
    let at = -1;
    if (key) for (let i = order.length - 1; i >= 0; i--) if (order[i].key === key) { at = i; break; }
    const entry = { id: a.ref, key };
    if (at < 0) order.push(entry);
    else order.splice(at + 1, 0, entry);
  }
  return order.map((o) => o.id);
}

export function tidyEditText(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

export interface AddDeliveryInput {
  invoiceNo: string;
  customerName: string;
  nop: number;
}

/**
 * The invoices to add to a live run, as the screen sends them. Each needs a
 * customer: it is who the delivery is made out to and whose contact gets the
 * confirmation email (the picker fills it from the invoice; the office
 * types it when the invoice has none). NOP as the sheet reads it: blank or
 * not a number is 0.
 */
export function readAddDeliveries(
  body: unknown
): { ok: true; items: AddDeliveryInput[] } | { ok: false; error: string } {
  const raw = (body as { invoices?: unknown } | null)?.invoices;
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: "Choose at least one invoice." };
  if (raw.length > ADD_DELIVERIES_MAX) return { ok: false, error: `Add at most ${ADD_DELIVERIES_MAX} invoices at a time.` };
  const items: AddDeliveryInput[] = [];
  for (const r of raw) {
    const o = (r ?? {}) as Record<string, unknown>;
    const invoiceNo = tidyEditText(o.invoiceNo, 60);
    const customerName = tidyEditText(o.customerName, EDIT_CUSTOMER_MAX);
    if (!invoiceNo) return { ok: false, error: "An invoice has no number." };
    if (!customerName) return { ok: false, error: `Give ${invoiceNo} a customer.` };
    const n = typeof o.nop === "number" ? o.nop : Number(o.nop);
    const nop = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), EDIT_NOP_MAX) : 0;
    items.push({ invoiceNo, customerName, nop });
  }
  return { ok: true, items };
}

// ─── Collections added to a live run (session 9b) ────────────────────────

/**
 * What a collection added after deploy is numbered from: the trip's sheet
 * number — the SX number of a manual trip, the file name (no extension) of a
 * Trip program sheet. Runs that share it (several drivers on one sheet, a
 * reallocation) share one series.
 */
export function collectionNumberBase(sourceFilename: string): string {
  const base = sourceFilename.trim().replace(/\.(xlsx|xlsm|xls|csv)$/i, "");
  return base || "TRIP";
}

/**
 * The next number in a sheet's series: {base}-C{n}, n one past the highest
 * among `existing` (every number the series has issued — live, archived,
 * removed, still on a draft). Never reused. The letter after the digits is
 * what keeps it from ever reading as an office collection number.
 */
export function nextCollectionNumber(base: string, existing: readonly string[]): string {
  const prefix = `${base}-C`.toUpperCase();
  let max = 0;
  for (const no of existing) {
    const upper = no.trim().toUpperCase();
    if (!upper.startsWith(prefix)) continue;
    const rest = upper.slice(prefix.length);
    if (!/^\d{1,9}$/.test(rest)) continue;
    max = Math.max(max, Number(rest));
  }
  return `${base}-C${max + 1}`;
}

/**
 * The stop a collection added to a live run joins: the last unlocked stop
 * (by number) whose customer has the same key — the driver is still to call
 * there. Null means a new collection-only stop. A blank key never joins.
 */
export function stopForCollection<S extends EditStop & { customerName: string }>(
  stops: readonly S[],
  customerName: string,
  keyOf: (name: string) => string
): S | null {
  const key = keyOf(customerName);
  if (!key) return null;
  const same = stops.filter((s) => !isStopLocked(s) && keyOf(s.customerName) === key);
  return same.sort((a, b) => b.stopNumber - a.stopNumber)[0] ?? null;
}
