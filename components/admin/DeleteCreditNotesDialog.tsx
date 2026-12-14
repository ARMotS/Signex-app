"use client";

import { useState } from "react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { DocChip, creditNoteTone } from "@/components/ui/Chips";

/**
 * "Delete these credit notes?" — the record and its PDFs (lib/credit-delete.ts).
 * A signed note needs the box ticked: it is the record behind a credit
 * already given. Sent in batches (the route takes 25 at a time); whatever was
 * not deleted stays in the dialog with the reason, so it can be tried again.
 */

export interface DeletableNote {
  id: string;
  creditNo: string | null;
  sourceFilename: string;
  status: "RECEIVED" | "NEEDS_REVIEW" | "SIGNED" | "REJECTED";
  customerName?: string | null;
}

type Result =
  | { id: string; outcome: "deleted" }
  | { id: string; outcome: "not_found" }
  | { id: string; outcome: "needs_confirm" | "busy"; creditNo: string | null }
  | { id: string; outcome: "failed"; creditNo: string | null; error: string };

const BATCH = 20;

export default function DeleteCreditNotesDialog({
  notes: initial,
  onClose,
}: {
  notes: DeletableNote[];
  /** The ids actually deleted (a not-found one counts: it is gone). */
  onClose: (deletedIds: string[]) => void;
}) {
  const [notes, setNotes] = useState(initial);
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [gone, setGone] = useState<string[]>([]);

  const signed = notes.filter((n) => n.status === "SIGNED");
  const one = notes.length === 1;
  const label = (n: DeletableNote) => n.creditNo ?? n.sourceFilename;

  const run = async () => {
    setBusy(true);
    setError(null);
    const deleted: string[] = [];
    const left: Record<string, string> = {};
    let requestError: string | null = null;
    try {
      for (let i = 0; i < notes.length; i += BATCH) {
        const res = await fetch("/api/credit-notes/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: notes.slice(i, i + BATCH).map((n) => n.id), reason, confirmSigned: ack }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          requestError = data.error || "The credit notes could not be deleted";
          break;
        }
        for (const r of data.results as Result[]) {
          if (r.outcome === "deleted" || r.outcome === "not_found") deleted.push(r.id);
          else if (r.outcome === "needs_confirm") left[r.id] = "Signed — tick the box to delete it.";
          else if (r.outcome === "failed") left[r.id] = r.error;
          else left[r.id] = "Signed moments ago and still being filed — try again in a minute.";
        }
      }
    } catch {
      requestError = "Network error";
    }
    const all = [...gone, ...deleted];
    setBusy(false);
    if (!requestError && Object.keys(left).length === 0 && deleted.length === notes.length) {
      onClose(all);
      return;
    }
    setGone(all);
    setNotes((prev) => prev.filter((n) => !deleted.includes(n.id)));
    setProblems(left);
    const notDeleted = Object.keys(left).length;
    setError(
      requestError
        ? deleted.length > 0
          ? `${deleted.length} deleted, then: ${requestError}`
          : requestError
        : notDeleted > 0 && deleted.length > 0
          ? `${deleted.length} deleted. ${notDeleted} could not be — see below.`
          : null
    );
  };

  return (
    <ConfirmDialog
      title={one ? "Delete this credit note?" : `Delete ${notes.length} credit notes?`}
      confirmLabel={one ? "Delete credit note" : `Delete ${notes.length} credit notes`}
      busyLabel="Deleting…"
      busy={busy}
      error={error}
      confirmDisabled={notes.length === 0 || (signed.length > 0 && !ack)}
      onCancel={() => onClose(gone)}
      onConfirm={run}
    >
      <ul className="max-h-48 overflow-y-auto divide-y divide-ink-border border border-ink-border rounded">
        {notes.map((n) => (
          <li key={n.id} className="px-3 py-1.5">
            <div className="flex items-center gap-2 min-w-0">
              {n.creditNo ? (
                <DocChip kind="CN" number={n.creditNo} tone={creditNoteTone(n.status)} />
              ) : (
                <span className="text-xs font-mono text-ink-muted">No credit no</span>
              )}
              <span className="text-[11px] font-mono text-ink-muted truncate" title={n.sourceFilename}>
                {n.sourceFilename}
              </span>
              {n.status === "SIGNED" && <span className="ml-auto text-[11px] font-mono text-ink-red uppercase">Signed</span>}
            </div>
            {problems[n.id] && <p className="text-[11px] text-ink-red mt-0.5">{problems[n.id]}</p>}
          </li>
        ))}
      </ul>
      <p className="text-ink-black">
        {one ? "Its record goes from Signex and its PDF is" : "Their records go from Signex and their PDFs are"} deleted
        from the credits folder in OneDrive (OneDrive keeps them in its recycle bin for a while). This cannot be
        undone from Signex.
      </p>
      <p>
        Use this for copies the folder brought in twice. A note you just will not sign can be rejected instead — it
        then stays on the list with the reason.
      </p>
      {signed.length > 0 && (
        <div className="px-3 py-2 rounded border bg-ink-red-dim border-ink-red/20 text-ink-black space-y-2">
          <p>
            <span className="font-medium text-ink-red">
              {signed.length === 1 && one
                ? "This credit note is signed."
                : `${signed.length} of these are signed (${signed.slice(0, 3).map(label).join(", ")}${signed.length > 3 ? "…" : ""}).`}
            </span>{" "}
            The signed copy in Signed/ and the sign-off record are deleted too. The credit already given in the
            accounting software and the email the customer was sent are not undone.
          </p>
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
              className="mt-0.5 w-3.5 h-3.5 accent-[#E5484D]"
            />
            <span>Yes, delete the signed {signed.length === 1 ? "note" : "notes"} too</span>
          </label>
        </div>
      )}
      <label className="block">
        <span className="text-[11px] font-mono uppercase tracking-wide">Reason (optional, for the activity log)</span>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={600}
          placeholder="e.g. Duplicate of CN 407712 saved under another name"
          className="mt-1 w-full px-3 py-1.5 border border-ink-border rounded text-sm text-ink-black focus:outline-none focus:border-ink-black"
        />
      </label>
    </ConfirmDialog>
  );
}
