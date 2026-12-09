/**
 * Editing many records at once (components/admin/BulkEditDialog.tsx): one row
 * per record, one cell per field, every value a string as typed. Used for
 * credit notes the reader got wrong and invoices whose header was misread.
 *
 * The rules are the records' own — a bulk save runs each row through the same
 * code as editing it alone (lib/credit-correction.ts,
 * lib/invoice-correction.ts) — and each row is saved or refused on its own:
 * one row a colleague changed meanwhile never holds the others back, and never
 * gets overwritten. No imports, so it runs in the browser too.
 */

/** Rows one bulk edit may hold — what one request will save. */
export const MAX_BULK_ROWS = 100;

export type BulkValues = Record<string, string>;

export interface BulkRowResult {
  id: string;
  outcome: "saved" | "unchanged" | "changed" | "invalid" | "not_found" | "closed" | "duplicate";
  error?: string;
  /** The field the error is about. */
  field?: string;
  /** The row as it is now (after the save, or what a colleague left), for the grid. */
  values?: BulkValues;
  /** What the next save of this row is conditional on, where the record has one. */
  version?: string;
}

/** The keys whose value differs, ignoring surrounding spaces. */
export function changedKeys(original: BulkValues, current: BulkValues, keys: readonly string[]): string[] {
  return keys.filter((k) => (original[k] ?? "").trim() !== (current[k] ?? "").trim());
}

/** Only the changed keys of a row — what a bulk save sends, so an untouched cell is never rewritten. */
export function changesOf(original: BulkValues, current: BulkValues, keys: readonly string[]): BulkValues {
  return Object.fromEntries(changedKeys(original, current, keys).map((k) => [k, (current[k] ?? "").trim()]));
}

/** Ids from a query string: "a,b,c" → unique, non-empty, at most MAX_BULK_ROWS. */
export function readBulkIds(raw: string | null | undefined): string[] {
  return [...new Set((raw ?? "").split(",").map((s) => s.trim()).filter((s) => s && s.length <= 64))].slice(0, MAX_BULK_ROWS);
}

/** "3 saved · 1 changed by someone else · 1 not saved". */
export function summarizeBulkResults(results: readonly BulkRowResult[]): string {
  const n = (o: BulkRowResult["outcome"][]) => results.filter((r) => o.includes(r.outcome)).length;
  const parts = [
    [n(["saved"]), "saved"],
    [n(["changed"]), "changed by someone else meanwhile"],
    [n(["invalid", "duplicate"]), "not saved"],
    [n(["closed", "not_found"]), "no longer editable"],
  ] as const;
  return parts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`).join(" · ") || "Nothing to save";
}
