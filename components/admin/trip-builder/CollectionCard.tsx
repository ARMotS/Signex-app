"use client";

/**
 * One collection job on a draft stop (the trip builder, session 8), or one
 * being added to a live run (LiveTripEdit, session 9b).
 *
 *   • Against an invoice — always a credit return. The invoice's lines are
 *     read on demand (the review panel, which reads them on first open); the
 *     office books how many of each line come back, capped at what is not yet
 *     collected or booked elsewhere (`collectableUrl`: the draft's or the
 *     live trip's GET …/collectable).
 *     One reason for the whole return. An invoice Signex never saw delivered
 *     is flagged, never refused (user decision, 2026-12-01).
 *   • Custom — any collection type, typed items.
 *
 * The number ({tripNumber}-C{n}) is issued by the server on the save that
 * adds the collection. Lines are sent only once complete (a description and a
 * whole quantity), so an autosave never refuses a row still being typed.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { DocChip, StatusBadge } from "@/components/ui/Chips";
import InvoiceReviewPanel, { type InvoiceLinesView } from "@/components/admin/InvoiceReviewPanel";
import {
  COLLECT_KINDS,
  DRAFT_LIMITS,
  RETURN_REASONS,
  readLineQty,
  readNop,
  type CollectKind,
  type DraftCollectionInput,
  type ReturnReason,
} from "@/lib/trip-draft-input";
import type { CollectableInvoice } from "@/lib/draft-collections";

const INPUT_CLASS =
  "w-full px-2.5 py-1.5 bg-ink-surface border border-ink-border rounded text-sm text-ink-black placeholder:text-ink-muted-light focus:outline-none focus:border-ink-green focus:ring-1 focus:ring-ink-green/20 transition-colors";
const LABEL_CLASS = "block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1";
/** A required field still empty: amber until it is filled, like the stop it sits on. */
const NEEDED_CLASS = "!border-[color:var(--tone-amber-fg)] !bg-[color:var(--tone-amber-bg)]/50";
const NUMBER_CLASS =
  "w-16 px-2 py-1 bg-ink-surface border border-ink-border rounded text-sm text-ink-black text-right focus:outline-none focus:border-ink-green disabled:opacity-40";

export interface LocalLine {
  /** Stable for React; never sent. */
  uid: string;
  /** The invoice line it was booked from (a hint; see DraftCollectionLineInput). */
  lineNo?: number | null;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  /** As typed — sent only once it reads as a whole number, 1 or more. */
  qty: string;
  uom: string | null;
}

export interface LocalCollection {
  uid: string;
  collectionNo: string | null;
  invoiceNo: string | null;
  /** The invoice's normalized number — what "one collection per invoice" is checked by. */
  invoiceKey: string | null;
  recordId: string | null;
  kind: CollectKind;
  reason: ReturnReason | null;
  reasonNote: string;
  notes: string;
  nop: number;
  lines: LocalLine[];
  /** From the server: null for custom, or until the first save. */
  proofOfDelivery: boolean | null;
  linesStatus: string | null;
}

let lineCounter = 0;
export const nextLineUid = () => `l${++lineCounter}`;

/** The same invoice line, however it reached us: code, then description. */
const lineKey = (l: { itemCode: string | null; description: string }) =>
  `${(l.itemCode ?? "").trim().toUpperCase()}|${l.description.trim().toUpperCase()}`;

/** What the server is sent: complete lines only. */
export function collectionToInput(c: LocalCollection): DraftCollectionInput {
  return {
    collectionNo: c.collectionNo,
    invoiceNo: c.invoiceNo,
    kind: c.kind,
    reason: c.reason,
    reasonNote: c.reasonNote.trim() || null,
    notes: c.notes.trim() || null,
    nop: c.nop,
    lines: c.lines
      .filter((l) => l.description.trim() && readLineQty(l.qty) !== null)
      .map((l) => ({
        ...(l.lineNo ? { lineNo: l.lineNo } : {}),
        itemCode: l.itemCode?.trim() || null,
        shortName: l.shortName,
        description: l.description.trim(),
        qty: readLineQty(l.qty)!,
        uom: l.uom,
      })),
  };
}

export default function CollectionCard({
  collectableUrl,
  value,
  onChange,
  onRemove,
}: {
  /** GET …/collectable for this draft or live trip; `?invoice=<record id>` is added. */
  collectableUrl: string;
  value: LocalCollection;
  onChange: (next: LocalCollection) => void;
  /** Absent: no remove button (the dialog that holds it has its own Cancel). */
  onRemove?: () => void;
}) {
  const against = !!value.invoiceNo;
  const chipKind = against ? "CR" : value.kind === "CREDIT_RETURN" ? "CO" : "UPL";
  const set = (patch: Partial<LocalCollection>) => onChange({ ...value, ...patch });

  return (
    <div
      id={`collection-${value.uid}`}
      className="rounded border border-[color:var(--tone-violet-fg)]/25 bg-[color:var(--tone-violet-bg)]/40 p-3 space-y-3 scroll-mt-28"
    >
      <div className="flex flex-wrap items-center gap-2">
        <DocChip kind={chipKind} number={value.collectionNo ?? "new"} tone="violet" title={value.collectionNo ? undefined : "Numbered when saved"} />
        <span className="text-xs text-ink-muted">Collection</span>
        {against && (
          <>
            <span className="text-xs text-ink-muted">against</span>
            <DocChip kind="INV" number={value.invoiceNo!} tone="ref" />
          </>
        )}
        {against && value.proofOfDelivery === false && <StatusBadge tone="amber">No proof of delivery</StatusBadge>}
        <span className="flex-1" />
        {onRemove && (
          <button type="button" className="act act-icon" onClick={onRemove} aria-label="Remove this collection" title="Remove collection">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
      </div>

      {against && value.proofOfDelivery === false && (
        <p className="text-xs text-ink-black bg-[color:var(--tone-amber-bg)] border border-[color:var(--tone-amber-fg)]/25 rounded px-3 py-2">
          Signex has no record of {value.invoiceNo} being delivered — it was never signed for here or sent by courier. If it was
          delivered before Signex, carry on; otherwise check before goods are collected for credit.
        </p>
      )}

      {against ? (
        <InvoiceLinesBooking collectableUrl={collectableUrl} value={value} onChange={onChange} />
      ) : (
        <CustomItems value={value} onChange={onChange} />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_7rem] gap-3">
        <div>
          <label className={LABEL_CLASS} htmlFor={`col-notes-${value.uid}`}>
            Notes for the driver{value.kind === "SPECIAL_REQUEST" ? " (required)" : ""}
          </label>
          <textarea
            id={`col-notes-${value.uid}`}
            rows={2}
            maxLength={DRAFT_LIMITS.notes}
            value={value.notes}
            onChange={(e) => set({ notes: e.target.value })}
            placeholder="Where to find the goods, who to ask…"
            className={`${INPUT_CLASS} resize-y ${value.kind === "SPECIAL_REQUEST" && !value.notes.trim() ? NEEDED_CLASS : ""}`}
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor={`col-nop-${value.uid}`}>
            Parcels
          </label>
          <input
            id={`col-nop-${value.uid}`}
            type="number"
            inputMode="numeric"
            min={0}
            max={DRAFT_LIMITS.nop}
            value={value.nop}
            onChange={(e) => set({ nop: readNop(e.target.value) })}
            className={`${INPUT_CLASS} text-right`}
          />
        </div>
      </div>
    </div>
  );
}

// ─── Against an invoice ───────────────────────────────────────────────────

function InvoiceLinesBooking({
  collectableUrl,
  value,
  onChange,
}: {
  collectableUrl: string;
  value: LocalCollection;
  onChange: (next: LocalCollection) => void;
}) {
  const [invoice, setInvoice] = useState<CollectableInvoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const seenReview = useRef<string | null>(null);

  useEffect(() => {
    if (!value.recordId) return;
    const ctrl = new AbortController();
    fetch(`${collectableUrl}?invoice=${encodeURIComponent(value.recordId)}`, { signal: ctrl.signal })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || "Could not load the invoice's lines");
        setInvoice(json.invoice);
        setError(null);
      })
      .catch((err) => {
        if (err?.name !== "AbortError") setError(err instanceof Error ? err.message : "Could not load the invoice's lines");
      });
    return () => ctrl.abort();
  }, [collectableUrl, value.recordId, tick]);

  // The panel reports every state it loads or saves; a new read or a
  // correction is what changes the lines we book from.
  const onReview = useCallback((view: InvoiceLinesView) => {
    const stamp = `${view.status}|${view.readAt}|${view.lines.length}`;
    if (seenReview.current !== null && seenReview.current !== stamp) setTick((t) => t + 1);
    seenReview.current = stamp;
  }, []);

  if (!value.recordId) {
    return <p className="text-xs text-ink-red">This invoice is not in the invoice registry. Remove the collection and pick the invoice again.</p>;
  }
  if (error) {
    return (
      <div className="flex items-center gap-3">
        <p className="text-xs text-ink-red flex-1">{error}</p>
        <button type="button" className="act" onClick={() => setTick((t) => t + 1)}>
          Try again
        </button>
      </div>
    );
  }
  if (!invoice) return <p className="text-xs text-ink-muted">Loading the invoice&apos;s lines…</p>;

  const ready = invoice.linesStatus === "OK";
  // Each booked line sits on ONE invoice line. An invoice can print the same
  // product on two lines (two batches): keyed by text alone, a quantity typed
  // on one was booked on both, or shown on the other. So the line it was
  // booked from (`lineNo`) is kept with it and wins while that invoice line
  // still has the same code and description; otherwise the first free line
  // with them (an invoice read again since), else it is an orphan.
  const assigned = new Map<number, LocalLine>();
  const unplaced: LocalLine[] = [];
  for (const l of value.lines) {
    const hinted = l.lineNo ? invoice.lines.find((il) => il.lineNo === l.lineNo) : undefined;
    if (hinted && lineKey(hinted) === lineKey(l) && !assigned.has(hinted.lineNo)) assigned.set(hinted.lineNo, l);
    else unplaced.push(l);
  }
  const orphans: LocalLine[] = [];
  for (const l of unplaced) {
    const k = lineKey(l);
    const target = invoice.lines.find((il) => lineKey(il) === k && !assigned.has(il.lineNo));
    if (target) assigned.set(target.lineNo, l);
    else orphans.push(l);
  }

  /** The booked lines, in invoice order, from a quantity per invoice line. */
  const rebuild = (qtyOf: (l: CollectableInvoice["lines"][number]) => number): LocalLine[] => [
    ...invoice.lines
      .map((l) => {
        const q = qtyOf(l);
        const line: LocalLine | null = q > 0
          ? {
              uid: assigned.get(l.lineNo)?.uid ?? nextLineUid(),
              lineNo: l.lineNo,
              itemCode: l.itemCode,
              shortName: l.shortName,
              description: l.description,
              qty: String(q),
              uom: l.uom,
            }
          : null;
        return line;
      })
      .filter((l): l is LocalLine => l !== null),
    ...orphans,
  ];

  const setQty = (lineNo: number, raw: string) => {
    const line = invoice.lines.find((l) => l.lineNo === lineNo);
    if (!line) return;
    const n = Number.parseInt(raw, 10);
    const qty = Number.isFinite(n) ? Math.min(Math.max(0, n), line.available) : 0;
    onChange({
      ...value,
      lines: rebuild((l) => (l.lineNo === lineNo ? qty : Number(assigned.get(l.lineNo)?.qty ?? 0))),
    });
  };

  const collectAll = () => onChange({ ...value, lines: rebuild((l) => l.available) });

  return (
    <div className="space-y-3">
      {(!ready || reviewOpen) && (
        <div className="space-y-2">
          {!ready && (
            <p className="text-xs text-ink-black">
              {invoice.linesStatus === null
                ? invoice.hasPdf
                  ? "Reading the invoice's lines…"
                  : "There is no PDF on file for this invoice. Type its lines in below to book from them."
                : invoice.linesStatus === "NEEDS_REVIEW"
                  ? "The invoice's lines need a look before goods are booked from them. Correct them or confirm they are right below."
                  : "The invoice's lines could not be read. Type them in below to book from them."}
            </p>
          )}
          <InvoiceReviewPanel invoiceId={value.recordId} autoRead onChange={onReview} />
          {ready && (
            <button type="button" className="act" onClick={() => setReviewOpen(false)}>
              Close invoice
            </button>
          )}
        </div>
      )}

      {ready && (
        <>
          <div className="border border-ink-border rounded bg-white overflow-hidden">
            <div className="hidden sm:grid grid-cols-[6rem_minmax(0,1fr)_4.5rem_4.5rem_5rem] gap-2 px-3 py-1.5 text-[11px] font-medium text-ink-muted uppercase tracking-wide border-b border-ink-border">
              <span>Code</span>
              <span>Description</span>
              <span className="text-right">Invoiced</span>
              <span className="text-right">Left</span>
              <span className="text-right">Collect</span>
            </div>
            <ul className="divide-y divide-ink-border">
              {invoice.lines.map((l) => {
                const qty = assigned.get(l.lineNo)?.qty ?? "0";
                return (
                  <li
                    key={l.lineNo}
                    className="grid grid-cols-[minmax(0,1fr)_5rem] sm:grid-cols-[6rem_minmax(0,1fr)_4.5rem_4.5rem_5rem] gap-x-2 gap-y-0.5 px-3 py-2 items-center"
                  >
                    <span className="font-mono text-xs text-ink-muted truncate sm:order-none">{l.itemCode ?? "—"}</span>
                    <span className="text-sm text-ink-black min-w-0 col-start-1 sm:col-start-auto break-words">{l.description}</span>
                    <span className="hidden sm:block text-right font-mono text-xs text-ink-muted">{l.qty}</span>
                    <span
                      className={`text-xs font-mono col-start-1 sm:col-start-auto sm:text-right ${l.available === 0 ? "text-ink-red" : "text-ink-muted"}`}
                      title={l.booked > 0 ? `${l.booked} already collected or booked on another trip` : undefined}
                    >
                      <span className="sm:hidden">Invoiced {l.qty} · left </span>
                      {l.available}
                    </span>
                    <span className="row-start-1 row-span-3 col-start-2 sm:row-auto sm:col-start-auto sm:row-span-1 flex justify-end">
                      <input
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={l.available}
                        disabled={l.available === 0 && Number(qty) === 0}
                        value={qty}
                        onChange={(e) => setQty(l.lineNo, e.target.value)}
                        aria-label={`Quantity to collect of ${l.description}`}
                        className={NUMBER_CLASS}
                      />
                    </span>
                  </li>
                );
              })}
            </ul>
            {orphans.length > 0 && (
              <div className="border-t border-ink-border px-3 py-2 space-y-1 bg-[color:var(--tone-red-bg)]/40">
                <p className="text-xs text-ink-red">No longer on the invoice (its lines were read again):</p>
                {orphans.map((o) => (
                  <div key={o.uid} className="flex items-center gap-2 text-xs">
                    <span className="flex-1 text-ink-black">
                      {o.description} × {o.qty}
                    </span>
                    <button
                      type="button"
                      className="act"
                      onClick={() => onChange({ ...value, lines: value.lines.filter((x) => x.uid !== o.uid) })}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="act" onClick={collectAll} disabled={invoice.lines.every((l) => l.available === 0)}>
              Collect everything left
            </button>
            {!reviewOpen && (
              <button type="button" className="act" onClick={() => setReviewOpen(true)}>
                Check invoice
              </button>
            )}
            {invoice.lines.length > 0 && invoice.lines.every((l) => l.available === 0) && (
              <span className="text-xs text-ink-red">Everything on this invoice is already collected or booked.</span>
            )}
          </div>
        </>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-[12rem_minmax(0,1fr)] gap-3">
        <div>
          <label className={LABEL_CLASS} htmlFor={`col-reason-${value.uid}`}>
            Return reason{value.reason ? "" : " (required)"}
          </label>
          <select
            id={`col-reason-${value.uid}`}
            value={value.reason ?? ""}
            onChange={(e) => onChange({ ...value, reason: (e.target.value || null) as ReturnReason | null })}
            className={`${INPUT_CLASS} ${value.reason ? "" : NEEDED_CLASS}`}
          >
            <option value="">Choose a reason…</option>
            {RETURN_REASONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor={`col-reason-note-${value.uid}`}>
            Reason detail{value.reason === "Other" ? " (required)" : ""}
          </label>
          <input
            id={`col-reason-note-${value.uid}`}
            value={value.reasonNote}
            maxLength={DRAFT_LIMITS.reasonNote}
            onChange={(e) => onChange({ ...value, reasonNote: e.target.value })}
            placeholder="Printed on the receipt beside each line"
            className={`${INPUT_CLASS} ${value.reason === "Other" && !value.reasonNote.trim() ? NEEDED_CLASS : ""}`}
          />
        </div>
      </div>
    </div>
  );
}

// ─── Custom ───────────────────────────────────────────────────────────────

function CustomItems({ value, onChange }: { value: LocalCollection; onChange: (next: LocalCollection) => void }) {
  const setLine = (uid: string, patch: Partial<LocalLine>) =>
    onChange({ ...value, lines: value.lines.map((l) => (l.uid === uid ? { ...l, ...patch } : l)) });
  // No complete item yet: the empty descriptions are what is missing.
  const noItems = collectionToInput(value).lines.length === 0;
  const addLine = () =>
    onChange({
      ...value,
      lines: [...value.lines, { uid: nextLineUid(), itemCode: null, shortName: null, description: "", qty: "1", uom: null }],
    });

  return (
    <div className="space-y-3">
      <div className="max-w-xs">
        <label className={LABEL_CLASS} htmlFor={`col-kind-${value.uid}`}>
          What is collected
        </label>
        <select
          id={`col-kind-${value.uid}`}
          value={value.kind}
          onChange={(e) => onChange({ ...value, kind: e.target.value as CollectKind })}
          className={INPUT_CLASS}
        >
          {COLLECT_KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
        {value.kind === "CREDIT_RETURN" && (
          <p className="text-[11px] text-ink-muted mt-1">With no invoice behind it, this is never matched to a credit note.</p>
        )}
      </div>

      <div className="space-y-2">
        <p className={LABEL_CLASS}>Items</p>
        {value.lines.map((l, i) => (
          <div key={l.uid} className="grid grid-cols-[minmax(0,1fr)_4.5rem_2rem] sm:grid-cols-[7rem_minmax(0,1fr)_4.5rem_2rem] gap-2 items-center">
            <input
              value={l.itemCode ?? ""}
              maxLength={DRAFT_LIMITS.itemCode}
              onChange={(e) => setLine(l.uid, { itemCode: e.target.value || null })}
              placeholder="Code"
              aria-label={`Item ${i + 1} code (optional)`}
              className={`${INPUT_CLASS} hidden sm:block`}
            />
            <input
              value={l.description}
              maxLength={DRAFT_LIMITS.description}
              onChange={(e) => setLine(l.uid, { description: e.target.value })}
              placeholder="Description"
              aria-label={`Item ${i + 1} description`}
              className={`${INPUT_CLASS} ${noItems && !l.description.trim() ? NEEDED_CLASS : ""}`}
            />
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={DRAFT_LIMITS.lineQty}
              value={l.qty}
              onChange={(e) => setLine(l.uid, { qty: e.target.value })}
              aria-label={`Item ${i + 1} quantity`}
              className={`${INPUT_CLASS} text-right ${l.qty && readLineQty(l.qty) === null ? "border-ink-red" : ""}`}
            />
            <button
              type="button"
              className="act act-icon"
              onClick={() => onChange({ ...value, lines: value.lines.filter((x) => x.uid !== l.uid) })}
              aria-label={`Remove item ${i + 1}`}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        ))}
        <button type="button" className="act" onClick={addLine} disabled={value.lines.length >= DRAFT_LIMITS.linesPerCollection}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          Add item
        </button>
      </div>
    </div>
  );
}
