"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { COLLECT_KINDS, DRAFT_LIMITS, type CollectKind } from "@/lib/trip-draft-input";

/**
 * Say what a custom collection entered in Signex really is — Crates, not a
 * Parcel — while the driver has still to collect it (user decision
 * 2026-12-10). Not offered for one booked against an invoice (always a
 * credit return) nor for an Excel collection (the sheet's type). The server
 * checks the same (PATCH /api/trip-sheet/live/[id]/collections) and the
 * driver is told.
 */

const kindOf = (type: string, upliftSubtype: string | null | undefined): CollectKind =>
  type === "CREDIT_RETURN" ? "CREDIT_RETURN" : ((upliftSubtype ?? "COMPANY_PARCEL") as CollectKind);

export default function ChangeCollectionType({
  tripId,
  collection,
  onChanged,
}: {
  tripId: string;
  collection: { id: string; collectionNo: string; type: string; upliftSubtype?: string | null; notes?: string | null };
  onChanged: () => void;
}) {
  const current = kindOf(collection.type, collection.upliftSubtype);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CollectKind>(current);
  const [notes, setNotes] = useState(collection.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const notesChanged = notes.trim() !== (collection.notes ?? "").trim();
  const needsNotes = kind === "SPECIAL_REQUEST" && !notes.trim();
  const canSave = !saving && !needsNotes && (kind !== current || notesChanged);

  const show = () => {
    setKind(current);
    setNotes(collection.notes ?? "");
    setError(null);
    setOpen(true);
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/trip-sheet/live/${tripId}/collections`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collectionId: collection.id, kind, ...(notesChanged ? { notes: notes.trim() || null } : {}) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error || "Failed to change the collection");
        return;
      }
      setOpen(false);
      onChanged();
    } catch {
      setError("Network error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button
        onClick={(e) => {
          e.stopPropagation();
          show();
        }}
        className="act"
        title="Change what is being collected — the driver is told"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
        Change type
      </button>

      {/* On the page body: inside the trip card a "fixed" overlay is placed
          relative to the card and gets clipped. */}
      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 animate-fade-in"
            onClick={(e) => {
              e.stopPropagation();
              if (!saving) setOpen(false);
            }}
          >
            <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
              <div className="px-6 py-5 space-y-4">
                <div>
                  <h3 className="font-mono text-sm font-medium text-ink-black">Change collection {collection.collectionNo}</h3>
                  <p className="text-xs text-ink-muted mt-1">What is the driver collecting?</p>
                </div>

                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="What is being collected">
                  {COLLECT_KINDS.map((k) => (
                    <button
                      key={k.value}
                      role="radio"
                      aria-checked={kind === k.value}
                      onClick={() => setKind(k.value)}
                      className={`px-3 py-2 rounded border text-left text-sm transition-colors ${
                        kind === k.value ? "border-ink-green bg-ink-green-dim text-ink-green font-medium" : "border-ink-border bg-white text-ink-black hover:border-ink-muted-light"
                      }`}
                    >
                      {k.label}
                      {k.value === current && <span className="block text-[11px] font-normal text-ink-muted">Now</span>}
                    </button>
                  ))}
                </div>

                <div>
                  <label className="block text-xs font-mono text-ink-muted uppercase tracking-wide mb-1">
                    Notes{kind === "SPECIAL_REQUEST" && <span className="text-ink-red"> *</span>}
                  </label>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={2}
                    maxLength={DRAFT_LIMITS.notes}
                    placeholder={kind === "SPECIAL_REQUEST" ? "What to collect (required for a special request)" : "For the driver (optional)"}
                    className="w-full px-3 py-2 text-sm border border-ink-border rounded focus:outline-none focus:border-ink-black resize-none"
                  />
                </div>

                <p className="text-[11px] text-ink-muted">
                  The driver&apos;s phone updates on its own and shows them what changed.
                  {current === "CREDIT_RETURN" && kind !== "CREDIT_RETURN" && " The return reason is dropped: only a credit return has one."}
                </p>
                {error && <p className="text-xs text-ink-red">{error}</p>}
              </div>
              <div className="flex justify-end gap-2 px-6 py-4 border-t border-ink-border bg-ink-surface/50">
                <button onClick={() => setOpen(false)} disabled={saving} className="act">
                  Cancel
                </button>
                <button onClick={submit} disabled={!canSave} className="act act-primary">
                  {saving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
