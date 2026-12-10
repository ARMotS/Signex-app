"use client";

/**
 * TripSheetOutputs — Print and Excel for one trip, live or completed
 * (session 10). Both are made on demand from what Signex holds and never
 * stored: Print opens the print page in a new tab, Excel downloads the trip
 * in the client's trip sheet layout (lib/trip-sheet-layout.ts).
 *
 * The download is fetched rather than linked, so a failure is said here
 * instead of replacing the page with an error.
 */

import { useState } from "react";

export function tripSheetPrintHref(id: string, completed: boolean): string {
  return `/trip-sheet/print/${encodeURIComponent(id)}${completed ? "?from=completed" : ""}`;
}

export function tripSheetExportUrl(id: string, completed: boolean): string {
  return `/api/trip-sheet/export/${encodeURIComponent(id)}?format=xlsx${completed ? "&from=completed" : ""}`;
}

/** The file name the server gave, from Content-Disposition (filename* first). */
function filenameOf(disposition: string | null): string {
  if (!disposition) return "Trip sheet.xlsx";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to the plain name
    }
  }
  return /filename="([^"]+)"/i.exec(disposition)?.[1] ?? "Trip sheet.xlsx";
}

/** Fetch the Excel export and save it. Resolves to an error message, or null. */
export async function downloadTripSheet(id: string, completed: boolean): Promise<string | null> {
  try {
    const res = await fetch(tripSheetExportUrl(id, completed), { cache: "no-store" });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      return data?.error ?? "Could not make the Excel file.";
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filenameOf(res.headers.get("Content-Disposition"));
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return null;
  } catch {
    return "Could not reach Signex to make the Excel file.";
  }
}

export function PrintIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="6 9 6 2 18 2 18 9" />
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <rect x="6" y="14" width="12" height="8" />
    </svg>
  );
}

export function SheetIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <line x1="8" y1="17" x2="16" y2="17" />
      <line x1="12" y1="11" x2="12" y2="19" />
    </svg>
  );
}

export default function TripSheetOutputs({ id, completed = false }: { id: string; completed?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    setBusy(true);
    setError(null);
    setError(await downloadTripSheet(id, completed));
    setBusy(false);
  };

  return (
    <>
      <a
        className="act"
        href={tripSheetPrintHref(id, completed)}
        target="_blank"
        rel="noopener"
        title="Open the trip sheet to print it (or save it as a PDF)"
        onClick={(e) => e.stopPropagation()}
      >
        <PrintIcon />
        Print
      </a>
      <button
        type="button"
        className="act"
        onClick={(e) => {
          e.stopPropagation();
          void download();
        }}
        disabled={busy}
        title="Download the trip in the trip sheet's Excel layout"
      >
        <SheetIcon />
        {busy ? "Making…" : "Excel"}
      </button>
      {error && (
        <span className="text-xs text-ink-red" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
