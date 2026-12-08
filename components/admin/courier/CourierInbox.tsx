"use client";

/**
 * The courier folder on the Courier tab: one quiet line — which folder Signex
 * watches, when it last looked, "Check folder" — so the sheets stay the
 * page's focus. Files it could not import open in a side panel from the
 * amber "N couldn't import" button, each with its reason and the template
 * wizard for a layout it does not know. See lib/courier-inbox.ts.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import MappingWizard from "@/components/admin/import-mapping/MappingWizard";

export interface InboxState {
  connected: boolean;
  folderPath: string | null;
  checkedAt: string | null;
  error: string | null;
  failures: { itemId: string; fileName: string; code: string; error: string; updatedAt: string }[];
}

interface CheckResult {
  outcome: string;
  imported?: number;
  failed?: number;
  alreadyImported?: number;
  remaining?: number;
  error?: string;
}

const TEMPLATE_CODES = new Set(["NEEDS_TEMPLATE", "MISSING_COLUMNS"]);
/** A look that left files for later is run again by itself, this many times. */
const MAX_ROUNDS = 6;
/** The server refuses a forced look sooner than 5 s after the last. */
const ROUND_GAP_MS = 6_000;

function ago(iso: string | null): string {
  if (!iso) return "not yet";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : new Date(iso).toLocaleDateString("en-ZA", { day: "numeric", month: "short" });
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export default function CourierInbox({
  inbox,
  onChanged,
}: {
  inbox: InboxState;
  /** The folder was looked at: reload the list and this state. */
  onChanged: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [wizard, setWizard] = useState<{ file: File } | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  // Set on every mount, not only at creation: React's development double
  // mount runs the cleanup once, and a flag never set back ignored every reply.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const failures = inbox.failures;
  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPanelOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panelOpen]);

  /** One look, or why it gave no usable answer (stopped at the time limit, or offline). */
  const lookOnce = async (): Promise<{ ok: true; result: CheckResult } | { ok: false; text: string }> => {
    let res: Response;
    try {
      res = await fetch("/api/courier/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check" }),
      });
    } catch {
      return { ok: false, text: "Failed to connect to server" };
    }
    const data = await res.json().catch(() => null);
    if (!data) {
      // A look the platform stopped at its time limit answers with no JSON.
      return {
        ok: false,
        text: "The folder check took too long and was stopped. Whatever it imported is kept — press Check folder to carry on.",
      };
    }
    const result = data.result as CheckResult | undefined;
    if (!res.ok || !result || result.outcome === "error") {
      return { ok: false, text: result?.error || data.error || "Could not look in the folder" };
    }
    return { ok: true, result };
  };

  const check = async () => {
    setChecking(true);
    setNote(null);
    const total = { imported: 0, failed: 0, alreadyImported: 0 };
    // What the last look that ran left to read: a later round another look
    // got to first (throttled) reports nothing, and must not read as "done".
    let left = 0;
    try {
      for (let round = 1; round <= MAX_ROUNDS; round++) {
        const r = await lookOnce();
        if (!alive.current) return;
        if (!r.ok) {
          setNote({ ok: false, text: r.text });
          return;
        }
        const { result } = r;
        if (result.outcome === "not_configured") {
          setNote({ ok: false, text: "No courier trip sheets folder yet — set one in Settings → OneDrive." });
          return;
        }
        if (result.outcome === "throttled") {
          if (round === 1) {
            setNote({ ok: true, text: "Just looked — try again in a few seconds." });
            return;
          }
        } else {
          total.imported += result.imported ?? 0;
          total.failed += result.failed ?? 0;
          total.alreadyImported += result.alreadyImported ?? 0;
          left = result.remaining ?? 0;
        }
        onChanged();
        const parts = [
          total.imported ? `${total.imported} imported` : "",
          total.alreadyImported ? `${plural(total.alreadyImported, "copy", "copies")} of sheets already imported filed away` : "",
          total.failed ? `${total.failed} could not be imported` : "",
        ].filter(Boolean);
        if (left > 0 && round < MAX_ROUNDS) {
          setNote({ ok: true, text: `${parts.join(", ") || "Working"} — ${plural(left, "file")} still to read, carrying on…` });
          await new Promise((r) => setTimeout(r, ROUND_GAP_MS));
          if (!alive.current) return;
          continue;
        }
        const done = parts.length ? parts.join(", ") : "Nothing new in the folder";
        setNote({
          ok: !total.failed,
          text: left > 0 ? `${done} — ${plural(left, "file")} still to read; the folder is checked again in a minute.` : done,
        });
        return;
      }
    } finally {
      if (alive.current) setChecking(false);
    }
  };

  /** The failed file, fetched into the browser so the wizard can read it. */
  const setUpTemplate = async (itemId: string, fileName: string) => {
    setOpening(itemId);
    try {
      const res = await fetch(`/api/courier/inbox/${encodeURIComponent(itemId)}`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error);
      const blob = await res.blob();
      setPanelOpen(false);
      setWizard({ file: new File([blob], fileName, { type: blob.type }) });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error && err.message ? err.message : "Could not open the file" });
    } finally {
      setOpening(null);
    }
  };

  if (!inbox.connected) return null;

  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 bg-ink-card border border-ink-border rounded">
        <p className="min-w-[14rem] flex-1 text-xs text-ink-muted">
          {inbox.folderPath ? (
            <>
              Courier folder <span className="font-mono text-ink-black break-all">{inbox.folderPath}</span> · imported
              automatically · checked {ago(inbox.checkedAt)}
            </>
          ) : (
            <>
              No courier trip sheets folder yet —{" "}
              <Link href="/settings" className="underline">
                set one in Settings
              </Link>
              , or it is made beside the Trip Sheet folder on the first import.
            </>
          )}
          {inbox.error && <span className="block text-ink-red mt-0.5 break-words">Last look failed: {inbox.error}</span>}
        </p>
        {failures.length > 0 && (
          <button
            type="button"
            className="act act-amber"
            onClick={() => setPanelOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={panelOpen}
          >
            {`${failures.length} couldn't import`}
          </button>
        )}
        <button type="button" className="act" onClick={check} disabled={checking}>
          {checking ? "Checking…" : "Check folder"}
        </button>
      </div>

      {note && (
        <p className={`mt-2 text-sm font-mono ${note.ok ? "text-ink-green" : "text-ink-red"}`} role="status">
          {note.ok ? "✓" : "✕"} {note.text}
        </p>
      )}

      {panelOpen &&
        failures.length > 0 &&
        createPortal(
          // On the page body: a transformed ancestor (animate-fade-in) would
          // otherwise pin the panel inside the page.
          <div className="fixed inset-0 z-[60] flex justify-end bg-black/30 animate-fade-in" onClick={() => setPanelOpen(false)}>
            <aside
              role="dialog"
              aria-label="Courier sheets that couldn't be imported"
              className="h-full w-full sm:max-w-md bg-white shadow-xl flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start gap-3 px-4 py-3 border-b border-ink-border">
                <div className="flex-1 min-w-0">
                  <h2 className="font-mono text-sm font-medium text-ink-black uppercase tracking-wide">
                    Couldn&apos;t import ({failures.length})
                  </h2>
                  <p className="text-xs text-ink-muted mt-0.5">Files in the courier folder Signex could not read as a sheet.</p>
                </div>
                <button type="button" className="act" onClick={() => setPanelOpen(false)}>
                  Close
                </button>
              </div>
              <ul className="flex-1 overflow-y-auto divide-y divide-ink-border">
                {failures.map((f) => (
                  <li key={f.itemId} className="px-4 py-3 space-y-2">
                    <p className="text-sm font-mono text-ink-black break-all">{f.fileName}</p>
                    <p className="text-xs break-words" style={{ color: "var(--tone-amber-fg)" }}>
                      {f.error}
                    </p>
                    <p className="text-[11px] text-ink-muted">Last tried {ago(f.updatedAt)}</p>
                    {TEMPLATE_CODES.has(f.code) && (
                      <button
                        type="button"
                        className="act act-primary"
                        disabled={opening !== null}
                        onClick={() => setUpTemplate(f.itemId, f.fileName)}
                      >
                        {opening === f.itemId ? "Opening…" : "Set up a template from this file"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <div className="px-4 py-3 border-t border-ink-border space-y-2">
                <p className="text-xs text-ink-muted">
                  Fix the file in the folder (or set up a template) and it is picked up on the next look; a file deleted
                  from the folder, or a sheet imported another way, drops off this list.
                </p>
                <button type="button" className="act" onClick={check} disabled={checking}>
                  {checking ? "Checking…" : "Try them again now"}
                </button>
                {note && (
                  <p className={`text-xs font-mono ${note.ok ? "text-ink-green" : "text-ink-red"}`} role="status">
                    {note.ok ? "✓" : "✕"} {note.text}
                  </p>
                )}
              </div>
            </aside>
          </div>,
          document.body
        )}

      {wizard && (
        <MappingWizard
          sheetType="COURIER_TRIP_SHEET"
          file={wizard.file}
          onClose={() => setWizard(null)}
          onSaved={() => {
            setWizard(null);
            // Saved: read the folder again now rather than waiting for the next look.
            void check();
          }}
        />
      )}
    </div>
  );
}
