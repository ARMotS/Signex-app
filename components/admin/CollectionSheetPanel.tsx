"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * One collection's paperwork on the trip card.
 *
 *   • Entered in the trip builder (DATA): a "Lines" button opening what the
 *     office booked and, once recorded, what came back.
 *   • Booked on an Excel trip sheet (PDF): the office's sheet is not read or
 *     checked by Signex — the office checks it by hand and the driver views it
 *     at the door. While the collection is pending the office can attach (or
 *     replace) the sheet in the collections folder; "Open sheet" sits beside
 *     this on the card.
 */

export interface SheetLine {
  lineNo: number;
  itemCode: string | null;
  shortName: string | null;
  description: string;
  qtyListed: number;
  reasonCode: string | null;
  type: "CREDIT_RETURN" | "NON_CREDIT_UPLIFT";
  /** What the driver brought back, once recorded. */
  qtyCollected?: number | null;
  diffReason?: string | null;
  diffNote?: string | null;
  isExtra?: boolean;
}

export interface SheetCollection {
  id: string;
  collectionNo: string;
  status: string;
  /** DATA: entered in the trip builder — its lines are the office's booking, there is no sheet. */
  collectionSource?: "PDF" | "DATA";
  /** The office's sheet in the collections folder, matched by COLLECTNO. */
  sourceFilePath?: string | null;
  lines?: SheetLine[];
}

export default function CollectionSheetPanel({
  collection,
  onChanged,
}: {
  collection: SheetCollection;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const entered = collection.collectionSource === "DATA";
  const lines = collection.lines ?? [];
  const editable = collection.status === "PENDING";
  // Once the driver has recorded the outcome, show what came back beside the lines.
  const collected = !editable && lines.some((l) => l.qtyCollected != null);

  const attach = async (file: File, overwrite = false) => {
    setBusy(true);
    setMessage(null);
    try {
      const form = new FormData();
      form.append("file", file);
      if (overwrite) form.append("overwrite", "true");
      const res = await fetch(`/api/collections/${collection.id}/sheet`, { method: "POST", body: form });
      const json = await res.json();
      if (res.status === 409 && json.conflict) {
        if (window.confirm(`${json.filename} is already in the collections folder. Replace it with this file?`)) {
          await attach(file, true);
        }
        return;
      }
      setMessage(res.ok ? { ok: true, text: `Attached as ${json.filename}` } : { ok: false, text: json.error || "Failed to attach" });
      if (res.ok) onChanged();
    } catch {
      setMessage({ ok: false, text: "Network error" });
    } finally {
      setBusy(false);
    }
  };


  // Booked on an Excel trip sheet: attach or replace the office's sheet while
  // it is still to be collected. Nothing to show once it is signed.
  if (!entered) {
    if (!editable) return null;
    return (
      <>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void attach(file);
          }}
        />
        <button
          onClick={(e) => {
            e.stopPropagation();
            fileRef.current?.click();
          }}
          disabled={busy}
          className="act"
          title="Save the office's collection sheet in the collections folder under this collection number, so the driver can view it"
        >
          {busy ? "Attaching…" : collection.sourceFilePath ? "Replace sheet" : "Attach sheet"}
        </button>
        {message && (
          <span className={`text-[11px] font-mono ${message.ok ? "text-ink-green" : "text-ink-red"}`}>{message.text}</span>
        )}
      </>
    );
  }

  return (
    <>
      <button
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        className="act act-green"
        title={`${lines.length} line(s) entered in Signex when the trip was built`}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="8" y1="6" x2="21" y2="6" />
          <line x1="8" y1="12" x2="21" y2="12" />
          <line x1="8" y1="18" x2="21" y2="18" />
          <line x1="3" y1="6" x2="3.01" y2="6" />
          <line x1="3" y1="12" x2="3.01" y2="12" />
          <line x1="3" y1="18" x2="3.01" y2="18" />
        </svg>
        Lines · {lines.length} line{lines.length === 1 ? "" : "s"}
      </button>

      {/* Rendered on the page body, not inside the trip card: the card's
          styles make a "fixed" overlay relative to the card instead of the
          screen, which clipped the dialog and hid its buttons. */}
      {open && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 animate-fade-in"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(false);
          }}
        >
          <div
            className="bg-white rounded-lg shadow-xl max-w-lg w-full mx-4 overflow-hidden max-h-[90vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 px-6 py-4 border-b border-ink-border">
              <h3 className="font-mono text-sm font-medium text-ink-black">
                Collection · {collection.collectionNo}
              </h3>
              <p className="text-xs text-ink-muted mt-1">
                Entered in Signex when the trip was built — there is no office sheet. These lines are what the driver collects.
              </p>
            </div>

            <div className="flex-1 min-h-0 px-6 py-4 overflow-y-auto space-y-4">

              {lines.length > 0 && (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-ink-muted font-mono uppercase tracking-wide">
                      <th className="py-1 pr-2">#</th>
                      <th className="py-1 pr-2">Item</th>
                      <th className="py-1 pr-2">Description</th>
                      <th className="py-1 pr-2 text-right">Qty</th>
                      {collected && <th className="py-1 pr-2 text-right">Got</th>}
                      <th className="py-1 text-right">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink-border">
                    {lines.map((line) => {
                      const differs =
                        line.isExtra || !!line.diffReason || (collected && (line.qtyCollected ?? 0) !== line.qtyListed);
                      return (
                        <tr key={line.lineNo} className={differs ? "bg-ink-amber-dim/30" : ""}>
                          <td className="py-1.5 pr-2 font-mono text-ink-muted">{line.lineNo}</td>
                          <td className="py-1.5 pr-2 font-mono text-ink-black">{line.itemCode ?? "—"}</td>
                          <td className="py-1.5 pr-2 text-ink-black">
                            {line.description}
                            {line.isExtra && (
                              <span className="ml-1.5 text-[10px] font-mono text-ink-blue">EXTRA — NOT ON SHEET</span>
                            )}
                            {line.type === "NON_CREDIT_UPLIFT" && (
                              <span className="ml-1.5 text-[10px] font-mono text-ink-muted">UPLIFT</span>
                            )}
                            {line.diffReason && (
                              <span className="block text-[11px] text-ink-amber">
                                {line.diffReason.replace(/_/g, " ").toLowerCase()}
                                {line.diffNote ? ` — ${line.diffNote}` : ""}
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 pr-2 text-right font-mono text-ink-black">
                            {line.isExtra ? "—" : line.qtyListed}
                          </td>
                          {collected && (
                            <td className="py-1.5 pr-2 text-right font-mono font-medium text-ink-black">
                              {line.qtyCollected ?? "—"}
                            </td>
                          )}
                          <td className="py-1.5 text-right font-mono text-ink-muted">{line.reasonCode ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {message && (
                <p className={`text-xs font-mono ${message.ok ? "text-ink-green" : "text-ink-red"}`}>
                  {message.ok ? "✓" : "✕"} {message.text}
                </p>
              )}
            </div>

            <div className="shrink-0 flex flex-wrap justify-end gap-2 px-6 py-4 border-t border-ink-border bg-ink-surface/50">
              <button
                onClick={() => setOpen(false)}
                className="px-3 py-2 text-xs font-mono text-ink-muted hover:text-ink-black transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
