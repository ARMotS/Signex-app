"use client";

/**
 * The driver's screen for a collection booked on an Excel trip sheet
 * (COLLECTNO): the office's collection sheet, read-only, then the customer's
 * name and signature. No ticks, no counts, no outcome to choose — the office
 * checks its sheet by hand, and Signex files a Collection Receipt.
 *
 * Kept apart from the trip builder's screen (app/(driver)/collect) so that
 * dropping office sheets later is deleting this file and its route branch.
 */

import { useRef, useState } from "react";
import SignaturePad, { type SignaturePadHandle } from "@/components/SignaturePad";
import PdfViewer from "@/components/PdfViewer";

export interface SheetCollectionData {
  id: string;
  collectionNo: string;
  type: "CREDIT_RETURN" | "NON_CREDIT_UPLIFT";
  notes: string | null;
  originalInvoiceNo: string | null;
  /** The sheet in the collections folder, matched by COLLECTNO; null when none was found. */
  sourceFilePath: string | null;
  stop: { customerName: string; stopNumber: number };
}

export type SheetCollectionResult = {
  documentError: string | null;
  email: { outcome: string; recipient: string | null } | null;
};

export function sheetNotFoundText(collectionNo: string): string {
  return `Collection sheet ${collectionNo} not found — collect as instructed by office.`;
}

export default function SheetCollection({
  collection,
  onCancel,
  onDone,
}: {
  collection: SheetCollectionData;
  onCancel: () => void;
  onDone: (result: SheetCollectionResult) => void;
}) {
  const padRef = useRef<SignaturePadHandle>(null);
  const [signedByName, setSignedByName] = useState("");
  const [hasSignature, setHasSignature] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = hasSignature && signedByName.trim().length > 0 && !saving;

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/collections/${collection.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          signedByName: signedByName.trim(),
          signatureImage: padRef.current?.toDataURL(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to record this collection");
        setSaving(false);
        return;
      }
      onDone({ documentError: data.documentError ?? null, email: data.email ?? null });
    } catch {
      setError("Failed to connect to server. Please try again.");
      setSaving(false);
    }
  };

  const notFound = sheetNotFoundText(collection.collectionNo);

  return (
    <div className="flex-1 flex flex-col animate-fade-in">
      <div className="bg-ink-card border-b border-ink-border px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono uppercase tracking-wide ${
                  collection.type === "CREDIT_RETURN" ? "bg-ink-amber-dim text-ink-amber" : "bg-ink-blue-dim text-ink-blue"
                }`}
              >
                {collection.type === "CREDIT_RETURN" ? "Credit Return" : "Uplift"}
              </span>
              <p className="font-mono text-sm font-medium text-ink-black truncate">{collection.collectionNo}</p>
            </div>
            <p className="text-xs text-ink-muted mt-0.5 truncate">{collection.stop.customerName}</p>
            {collection.originalInvoiceNo && (
              <p className="text-[11px] text-ink-muted-light mt-0.5">Against invoice {collection.originalInvoiceNo}</p>
            )}
            {collection.notes && <p className="text-[11px] text-ink-muted-light mt-0.5">{collection.notes}</p>}
          </div>
          <button
            onClick={onCancel}
            className="text-xs font-mono text-ink-muted hover:text-ink-black transition-colors shrink-0"
          >
            Cancel
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {/* What to collect: the office's own sheet, exactly as printed. */}
        <div className="border-b border-ink-border">
          <p className="px-4 pt-3 pb-1 text-[10px] font-mono uppercase tracking-wide text-ink-muted-light">
            Collection sheet · what to collect
          </p>
          {collection.sourceFilePath ? (
            <PdfViewer
              src={`/api/collections/document/${encodeURIComponent(collection.sourceFilePath)}`}
              title={`Collection sheet ${collection.collectionNo}`}
              className="h-[50vh]"
              notFoundText={notFound}
            />
          ) : (
            <div className="mx-4 mb-3 px-3 py-2.5 rounded bg-ink-amber-dim border border-ink-amber/20">
              <p className="text-xs font-mono text-ink-amber">{notFound}</p>
            </div>
          )}
        </div>

        <div className="px-4 py-4 space-y-4">
          <div>
            <label className="block text-xs font-mono text-ink-muted uppercase tracking-wide mb-2">
              Who is signing <span className="text-ink-red">*</span>
            </label>
            <input
              type="text"
              value={signedByName}
              onChange={(e) => setSignedByName(e.target.value)}
              className="w-full px-3 py-2.5 bg-ink-card border border-ink-border rounded font-mono text-sm focus:border-ink-green outline-none"
              placeholder="Name of the person handing it over"
            />
          </div>
          <SignaturePad ref={padRef} onChange={setHasSignature} />
          <p className="text-[11px] text-ink-muted-light">
            Can&apos;t collect? Call the office — they will take it off your run.
          </p>
          {error && <p className="text-xs font-mono text-ink-red">{error}</p>}
        </div>
      </div>

      <div className="bg-ink-card border-t border-ink-border p-4">
        <button
          onClick={submit}
          disabled={!canSubmit}
          className="w-full py-2.5 bg-ink-green text-white text-sm font-mono font-medium rounded disabled:opacity-40 disabled:cursor-not-allowed hover:bg-ink-green-hover active:scale-[0.98] transition-all touch-target"
        >
          {saving ? "Saving…" : "Sign and submit"}
        </button>
      </div>
    </div>
  );
}
