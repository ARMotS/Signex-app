"use client";

/**
 * Trip Sheets → Build trip: the branch's draft manual trips, and "New trip".
 * A draft holds its invoices (no one else can pick them) until it is deployed
 * or deleted. See lib/trip-draft.ts.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TripSourceBadge } from "@/components/ui/Chips";
import type { DraftSummary } from "@/lib/trip-draft";

function formatDay(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

function formatWhen(iso: string): string {
  const t = new Date(iso);
  return t.toLocaleString("en-ZA", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

export default function BuildTripListPage() {
  const router = useRouter();
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    fetch("/api/trip-drafts")
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || "Could not load draft trips");
        setDrafts(json.drafts);
        setTotal(typeof json.total === "number" ? json.total : json.drafts.length);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load draft trips"));
  }, []);

  const startNew = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/trip-drafts", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not start a trip");
      router.push(`/trip-sheet/build/${json.draft.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start a trip");
      setCreating(false);
    }
  };

  return (
    <div className="animate-fade-in max-w-4xl">
      <Link href="/trip-sheet" className="text-xs font-mono text-ink-muted hover:text-ink-black">
        ← Trip Sheet
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-4 mt-3 mb-6">
        <div>
          <h1 className="font-mono text-2xl font-medium text-ink-black tracking-tight">Build Trip</h1>
          <p className="text-sm text-ink-muted mt-1">
            Put a trip together in Signex: a driver, the vehicle and the invoices. It deploys exactly like an uploaded trip sheet.
          </p>
        </div>
        <button type="button" className="act act-primary" onClick={startNew} disabled={creating}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          {creating ? "Starting…" : "New trip"}
        </button>
      </div>

      {error && (
        <p className="mb-4 text-sm text-ink-red bg-ink-red/5 border border-ink-red/20 rounded px-4 py-3" role="alert">
          {error}
        </p>
      )}

      <div className="bg-ink-card border border-ink-border rounded">
        <div className="px-4 sm:px-5 py-3 border-b border-ink-border">
          <h2 className="font-mono text-sm font-medium text-ink-black">Drafts</h2>
          <p className="text-xs text-ink-muted mt-0.5">Saved as you go. Invoices on a draft cannot be put on another trip until it is deployed or deleted.</p>
        </div>
        {drafts === null && !error ? (
          <p className="px-5 py-8 text-center text-sm text-ink-muted">Loading…</p>
        ) : drafts && drafts.length === 0 ? (
          <div className="px-5 py-10 text-center">
            <p className="text-sm text-ink-black">No draft trips.</p>
            <p className="text-xs text-ink-muted mt-1">Start one with New trip.</p>
          </div>
        ) : (
          <ul className="divide-y divide-ink-border">
            {(drafts ?? []).map((d) => (
              <li key={d.id}>
                <Link
                  href={`/trip-sheet/build/${d.id}`}
                  className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 sm:px-5 py-3 hover:bg-ink-surface/60 items-center"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-mono text-sm text-ink-black truncate">{d.tripNumber}</span>
                    <TripSourceBadge source="MANUAL" />
                  </div>
                  <div className="min-w-0 col-start-1 sm:col-start-auto text-sm text-ink-black truncate">
                    {d.driverName ?? <span className="text-ink-muted">No driver yet</span>}
                    <span className="text-ink-muted"> · {d.registration ?? "no vehicle yet"}</span>
                  </div>
                  <div className="row-start-1 col-start-2 sm:row-start-auto sm:col-start-auto text-right">
                    <p className="text-xs font-mono text-ink-black">
                      {d.invoices} invoice{d.invoices === 1 ? "" : "s"} · {d.stops} stop{d.stops === 1 ? "" : "s"}
                    </p>
                    <p className="text-[11px] text-ink-muted">
                      For {formatDay(d.tripDate)} · {d.updatedBy}, {formatWhen(d.updatedAt)}
                    </p>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {drafts && total > drafts.length && (
          <p className="px-4 sm:px-5 py-3 border-t border-ink-border text-xs text-ink-muted">
            Showing the {drafts.length} most recently changed of {total} drafts. The older ones still hold their invoices; deleting drafts no longer needed brings them into view.
          </p>
        )}
      </div>
    </div>
  );
}
