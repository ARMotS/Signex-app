"use client";

import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { changedKeys, changesOf, summarizeBulkResults, type BulkRowResult, type BulkValues } from "@/lib/bulk-edit";

/**
 * Edit many records at once: one row per record, one cell per field. For
 * credit notes and invoices the reader got wrong, where each record needs its
 * own values typed in from its own PDF.
 *
 *   • A cell that was blank when the grid opened is outlined amber — likely
 *     what was not read. A cell you changed is tinted.
 *   • "Fill every row" puts one value into a whole column (by default only
 *     into cells still empty), for the value many records share.
 *   • Save sends only the cells that changed. Each row is saved or refused on
 *     its own (lib/bulk-edit.ts): a refused row stays in the grid with why,
 *     and a row someone else changed meanwhile is reset to what it is now.
 *   • `confirmLabel` adds a tick per row ("Right as shown") for a record
 *     whose values are correct as they stand: it is sent with `confirm` even
 *     with nothing changed, so the server can mark it as checked.
 *
 * Portalled to <body>: a transformed ancestor (animate-fade-in) would pin it
 * inside its card.
 */

export interface BulkColumn {
  key: string;
  label: string;
  type?: "text" | "date" | "amount";
  placeholder?: string;
  maxLength?: number;
  /** Tailwind width for the column, e.g. "w-40". */
  width?: string;
  mono?: boolean;
}

export interface BulkRow {
  id: string;
  /** What the record is, as the office knows it (a chip, a number). */
  label: ReactNode;
  /** Under the label: the file name, say. */
  sublabel?: string;
  /** Why the row is here: what the reader said was wrong. */
  note?: string;
  /** Open the record's PDF beside the grid, to copy from it. */
  href?: string;
  values: BulkValues;
  version?: string;
}

export interface BulkEdit {
  id: string;
  version?: string;
  /** Only the cells that changed. */
  changes: BulkValues;
  /** The row as the grid opened on it (or last saved), for a conditional save. */
  original: BulkValues;
  /** Ticked "right as shown" (only with `confirmLabel`). */
  confirm?: boolean;
}

interface RowState {
  row: BulkRow;
  original: BulkValues;
  current: BulkValues;
  version?: string;
  result?: BulkRowResult;
  confirm?: boolean;
}

export default function BulkEditDialog({
  title,
  description,
  columns,
  rows,
  validate,
  onSave,
  onClose,
  confirmLabel,
}: {
  title: string;
  description?: ReactNode;
  columns: BulkColumn[];
  rows: BulkRow[];
  /** The row's first problem as typed, or null — the same rules the server runs. */
  validate?: (values: BulkValues) => { error: string; field?: string } | null;
  onSave: (edits: BulkEdit[]) => Promise<BulkRowResult[]>;
  /** `saved`: anything was saved — the page behind should load again. */
  onClose: (saved: boolean) => void;
  /** A per-row tick to confirm values that are right as they stand, e.g. "Right as shown". */
  confirmLabel?: string;
}) {
  const keys = columns.map((c) => c.key);
  const [state, setState] = useState<RowState[]>(() =>
    rows.map((row) => ({ row, original: { ...row.values }, current: { ...row.values }, version: row.version }))
  );
  const [fill, setFill] = useState<BulkValues>({});
  const [emptyOnly, setEmptyOnly] = useState(true);
  const [saving, setSaving] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAny, setSavedAny] = useState(false);

  const locked = (s: RowState) => s.result?.outcome === "closed" || s.result?.outcome === "not_found";
  const dirty = state.filter((s) => !locked(s) && (changedKeys(s.original, s.current, keys).length > 0 || s.confirm));
  const problems = new Map(
    dirty.map((s) => [s.row.id, validate?.(s.current) ?? null] as const).filter(([, p]) => p !== null)
  );

  const setCell = (id: string, key: string, value: string) =>
    setState((prev) =>
      prev.map((s) =>
        s.row.id === id
          ? { ...s, current: { ...s.current, [key]: value }, result: s.result?.outcome === "saved" ? undefined : s.result }
          : s
      )
    );

  const fillColumn = (key: string) => {
    const value = fill[key] ?? "";
    setState((prev) =>
      prev.map((s) =>
        locked(s) || (emptyOnly && (s.current[key] ?? "").trim()) ? s : { ...s, current: { ...s.current, [key]: value } }
      )
    );
  };

  const save = async () => {
    if (dirty.length === 0 || problems.size > 0) return;
    setSaving(true);
    setError(null);
    setSummary(null);
    try {
      const results = await onSave(
        dirty.map((s) => ({
          id: s.row.id,
          version: s.version,
          original: s.original,
          changes: changesOf(s.original, s.current, keys),
          ...(s.confirm ? { confirm: true } : {}),
        }))
      );
      const byId = new Map(results.map((r) => [r.id, r]));
      setState((prev) =>
        prev.map((s) => {
          const r = byId.get(s.row.id);
          if (!r) return s;
          if ((r.outcome === "saved" || r.outcome === "unchanged" || r.outcome === "changed") && r.values) {
            // Saved: what it is now. Changed meanwhile: reset to what the
            // colleague left — never typed over unseen.
            return { ...s, original: { ...r.values }, current: { ...r.values }, version: r.version ?? s.version, result: r, confirm: false };
          }
          return { ...s, result: r };
        })
      );
      if (results.some((r) => r.outcome === "saved")) setSavedAny(true);
      setSummary(summarizeBulkResults(results));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The changes could not be saved");
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (saving) return;
    if (dirty.length > 0 && !window.confirm("Close without saving your changes?")) return;
    onClose(savedAny);
  };

  const cellClass = (s: RowState, c: BulkColumn) => {
    const changed = (s.original[c.key] ?? "").trim() !== (s.current[c.key] ?? "").trim();
    const wrong =
      s.result?.field === c.key && (s.result.outcome === "invalid" || s.result.outcome === "duplicate")
        ? true
        : problems.get(s.row.id)?.field === c.key;
    const blank = !(s.original[c.key] ?? "").trim() && !(s.current[c.key] ?? "").trim();
    return [
      "w-full px-2 py-1.5 text-sm border rounded focus:outline-none focus:border-ink-green disabled:opacity-50",
      c.mono || c.type === "amount" ? "font-mono" : "",
      c.type === "amount" ? "text-right" : "",
      wrong ? "border-ink-red" : blank ? "border-ink-amber" : "border-ink-border",
      changed ? "bg-ink-green-dim/40" : "bg-ink-surface",
    ].join(" ");
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center bg-black/50 animate-fade-in" onClick={close}>
      <div
        className="bg-white sm:rounded-lg shadow-xl w-full max-w-[min(96vw,1400px)] sm:max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={title}
      >
        <div className="px-4 sm:px-6 py-4 border-b border-ink-border flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <h2 className="font-mono text-sm font-medium text-ink-black">{title}</h2>
            {description && <div className="text-xs text-ink-muted mt-1">{description}</div>}
          </div>
          <button onClick={close} className="act act-icon" aria-label="Close" disabled={saving}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-auto">
          <table className="w-full text-sm border-separate border-spacing-0">
            <thead className="sticky top-0 z-10 bg-white">
              <tr className="text-left text-[11px] font-mono text-ink-muted uppercase tracking-wide">
                <th className="px-3 py-2 border-b border-ink-border min-w-[13rem] sticky left-0 bg-white">Record</th>
                {columns.map((c) => (
                  <th key={c.key} className={`px-2 py-2 border-b border-ink-border ${c.width ?? "min-w-[10rem]"} ${c.type === "amount" ? "text-right" : ""}`}>
                    {c.label}
                  </th>
                ))}
              </tr>
              {/* One value into a whole column. */}
              <tr className="bg-ink-surface/60">
                <td className="px-3 py-2 border-b border-ink-border sticky left-0 bg-ink-surface align-top">
                  <p className="text-[11px] font-mono text-ink-muted uppercase tracking-wide">Fill every row</p>
                  <label className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-muted cursor-pointer">
                    <input type="checkbox" checked={emptyOnly} onChange={(e) => setEmptyOnly(e.target.checked)} className="accent-[#00C07F]" />
                    only cells still empty
                  </label>
                </td>
                {columns.map((c) => (
                  <td key={c.key} className="px-2 py-2 border-b border-ink-border align-top">
                    <div className="flex items-center gap-1">
                      <input
                        type={c.type === "date" ? "date" : "text"}
                        inputMode={c.type === "amount" ? "decimal" : undefined}
                        value={fill[c.key] ?? ""}
                        onChange={(e) => setFill((f) => ({ ...f, [c.key]: e.target.value }))}
                        maxLength={c.maxLength}
                        placeholder="All rows"
                        className="w-full px-2 py-1 text-xs bg-white border border-ink-border rounded focus:outline-none focus:border-ink-green"
                        aria-label={`Value for every row: ${c.label}`}
                      />
                      <button
                        onClick={() => fillColumn(c.key)}
                        disabled={saving}
                        className="act shrink-0"
                        title={emptyOnly ? `Put this in every empty ${c.label} cell` : `Put this in every ${c.label} cell`}
                      >
                        Fill
                      </button>
                    </div>
                  </td>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.map((s) => {
                const problem = problems.get(s.row.id);
                const r = s.result;
                const message =
                  problem?.error ??
                  (r && r.outcome !== "saved" && r.outcome !== "unchanged" ? r.error ?? summarizeBulkResults([r]) : null);
                return (
                  <tr key={s.row.id} className={`align-top ${locked(s) ? "opacity-60" : ""}`}>
                    <td className="px-3 py-2 border-b border-ink-border sticky left-0 bg-white">
                      <div className="flex items-center gap-2">
                        {s.row.label}
                        {r?.outcome === "saved" && <span className="text-ink-green text-xs font-mono" title="Saved">✓ saved</span>}
                      </div>
                      {s.row.sublabel && <p className="text-[11px] font-mono text-ink-muted truncate max-w-[16rem]">{s.row.sublabel}</p>}
                      {s.row.note && <p className="text-[11px] text-[color:var(--tone-amber-fg)] max-w-[16rem]">{s.row.note}</p>}
                      {message && <p className="text-[11px] font-mono text-ink-red max-w-[16rem]">{message}</p>}
                      {confirmLabel && !locked(s) && r?.outcome !== "saved" && (
                        <label className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-muted cursor-pointer">
                          <input
                            type="checkbox"
                            checked={!!s.confirm}
                            disabled={saving}
                            onChange={(e) =>
                              setState((prev) => prev.map((x) => (x.row.id === s.row.id ? { ...x, confirm: e.target.checked } : x)))
                            }
                            className="accent-[#00C07F]"
                          />
                          {confirmLabel}
                        </label>
                      )}
                      {s.row.href && (
                        <a href={s.row.href} target="_blank" rel="noreferrer" className="text-[11px] font-mono text-ink-muted underline hover:text-ink-black">
                          Open PDF
                        </a>
                      )}
                    </td>
                    {columns.map((c) => (
                      <td key={c.key} className="px-2 py-2 border-b border-ink-border">
                        <input
                          type={c.type === "date" ? "date" : "text"}
                          inputMode={c.type === "amount" ? "decimal" : undefined}
                          value={s.current[c.key] ?? ""}
                          onChange={(e) => setCell(s.row.id, c.key, e.target.value)}
                          maxLength={c.maxLength}
                          placeholder={c.placeholder}
                          disabled={saving || locked(s)}
                          className={cellClass(s, c)}
                          aria-label={`${c.label} — ${s.row.sublabel ?? s.row.id}`}
                        />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="px-4 sm:px-6 py-3 border-t border-ink-border flex flex-wrap items-center gap-3">
          <p className="text-xs font-mono text-ink-muted flex-1 min-w-[12rem]">
            {error ? (
              <span className="text-ink-red">{error}</span>
            ) : summary ? (
              <span className="text-ink-black">{summary}</span>
            ) : (
              `${state.length} record${state.length === 1 ? "" : "s"} · ${dirty.length} changed`
            )}
            {problems.size > 0 && <span className="text-ink-red"> · {problems.size} to fix before saving</span>}
          </p>
          <button onClick={close} disabled={saving} className="act">
            {dirty.length === 0 && summary ? "Done" : "Close"}
          </button>
          <button onClick={save} disabled={saving || dirty.length === 0 || problems.size > 0} className="act act-primary">
            {saving ? "Saving…" : dirty.length === 0 ? "Save" : `Save ${dirty.length} record${dirty.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
