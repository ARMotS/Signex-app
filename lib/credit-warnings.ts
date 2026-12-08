/**
 * The credit note warnings about its invoice — never blocks, never needs a
 * reason (client decision, 2026-12-07). A credit note is linked to an invoice
 * only and can be signed against any invoice; these say what Signex knows
 * about that invoice so the office can decide with its eyes open.
 *
 *   INVOICE_UNKNOWN        the invoice number is not in the registry
 *   INVOICE_NOT_SIGNED     no signed delivery yet, or still on a live run
 *   NO_COLLECTION          nothing collected against the invoice in Signex
 *   COLLECTION_NOT_SIGNED  a collection against it has not been signed
 *
 * Several can apply at once. Whatever applied at the moment of signing is
 * frozen on the note with the rest of its issues (CreditNote.acknowledgedIssues).
 *
 * No imports: the Credits page's sign screen uses this too.
 */

export const CHAIN_WARNING_CODES: ReadonlySet<string> = new Set([
  "INVOICE_UNKNOWN",
  "INVOICE_NOT_SIGNED",
  "NO_COLLECTION",
  "COLLECTION_NOT_SIGNED",
]);

/** True for a chain warning: shown, recorded, never in the way of signing. */
export function isChainWarning(issue: { code: string }): boolean {
  return CHAIN_WARNING_CODES.has(issue.code);
}

/**
 * Did the dispatcher see the invoice warnings that hold now? `shown` is the
 * messages the sign screen listed. They are frozen on the note at signing
 * without a reason being asked, so one that appeared after the screen loaded
 * (the run reallocated, a collection booked) must be shown before it is
 * recorded as acknowledged. Order does not matter; repeats do.
 */
export function sameChainWarnings(shown: readonly string[], now: readonly { code: string; message: string }[]): boolean {
  const a = [...shown].sort();
  const b = now.filter(isChainWarning).map((i) => i.message).sort();
  return a.length === b.length && a.every((m, i) => m === b[i]);
}

/**
 * The issues the dispatcher must give a reason for before signing: the note's
 * own (its figures, a scan, a customer that differs) — never a chain warning.
 */
export function issuesNeedingReason<T extends { code: string }>(issues: readonly T[]): T[] {
  return issues.filter((i) => !isChainWarning(i));
}
