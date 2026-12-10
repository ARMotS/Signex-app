"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { BackIcon } from "@/components/ui/ActIcons";
import { PrintIcon, SheetIcon, downloadTripSheet } from "@/components/admin/TripSheetOutputs";
import { type LayoutTrip, sheetDateLabel, tripSheetRows } from "@/lib/trip-sheet-layout";

/**
 * The printed trip sheet (session 10): any trip, live or completed, in the
 * trip sheet's columns — trip, date, driver and REGNO once at the top, then
 * customer, INVOICENO, COLLECTNO, COLLECTTYPE and NOP per row, the same rows
 * the Excel export writes (lib/trip-sheet-layout.ts). Made on demand from
 * what Signex holds and never stored; "Save as PDF" in the print dialog is
 * the PDF.
 *
 * Opened in its own tab from the trip card. The app's sidebar, header and
 * banners are hidden when printing (print:hidden in the admin layout).
 */

export default function TripSheetPrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const { id } = use(params);
  const completed = use(searchParams).from === "completed";
  const [trip, setTrip] = useState<LayoutTrip | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [printedAt, setPrintedAt] = useState("");
  const [excel, setExcel] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch(
          `/api/trip-sheet/export/${encodeURIComponent(id)}?format=json${completed ? "&from=completed" : ""}`,
          { cache: "no-store" }
        );
        const data = await res.json().catch(() => null);
        if (!alive) return;
        if (!res.ok || !data?.trip) {
          setError(data?.error ?? "Could not load the trip sheet.");
          return;
        }
        setTrip(data.trip);
        setPrintedAt(
          new Date().toLocaleString("en-ZA", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
        );
      } catch {
        if (alive) setError("Could not reach Signex to load the trip sheet.");
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, completed]);

  useEffect(() => {
    if (trip) document.title = `Trip sheet ${trip.name}`;
  }, [trip]);

  const rows = trip ? tripSheetRows(trip) : [];
  const deliveries = rows.filter((r) => r.kind === "delivery");
  const collections = rows.filter((r) => r.kind === "collection");
  const parcels = deliveries.reduce((n, r) => n + r.nop, 0);
  const stopCount = new Set(rows.map((r) => r.stopNumber)).size;

  const downloadExcel = async () => {
    setExcel({ busy: true, error: null });
    setExcel({ busy: false, error: await downloadTripSheet(id, completed) });
  };

  return (
    <div className="max-w-[210mm] mx-auto">
      <div className="print:hidden flex items-center gap-2 flex-wrap mb-4">
        <Link href="/trip-sheet" className="act">
          <BackIcon />
          Trips
        </Link>
        <span className="flex-1" />
        {excel.error && (
          <span className="text-xs text-ink-red" role="alert">
            {excel.error}
          </span>
        )}
        <button type="button" className="act" onClick={() => void downloadExcel()} disabled={!trip || excel.busy}>
          <SheetIcon />
          {excel.busy ? "Making…" : "Excel"}
        </button>
        <button type="button" className="act act-primary" onClick={() => window.print()} disabled={!trip}>
          <PrintIcon />
          Print
        </button>
      </div>

      {error && <p className="text-sm text-ink-red">{error}</p>}
      {!trip && !error && <p className="text-sm text-ink-muted">Loading the trip sheet…</p>}

      {trip && (
        <article className="bg-white border border-ink-border rounded p-5 sm:p-8 print:border-0 print:rounded-none print:p-0 text-ink-black">
          <header className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <p className="text-[11px] font-mono uppercase tracking-wide text-ink-muted">
                Trip sheet{trip.manual ? " · manual trip" : ""}
              </p>
              <h1 className="text-xl sm:text-2xl font-mono font-medium break-all">{trip.name}</h1>
            </div>
            <p className="text-[11px] text-ink-muted text-right">
              Printed {printedAt}
              {trip.completed && (
                <>
                  <br />
                  Completed trip — as it was when the run closed
                </>
              )}
            </p>
          </header>

          <dl className="mt-4 grid grid-cols-3 sm:grid-cols-[1fr_1.6fr_1fr_auto_auto_auto] print:grid-cols-[1fr_1.6fr_1fr_auto_auto_auto] gap-x-5 gap-y-2 border-y border-ink-border py-3 text-sm">
            <Fact label="Date" value={sheetDateLabel(trip.date)} />
            <Fact label="Driver" value={trip.driverName} />
            <Fact label="REGNO" value={trip.regNo || "—"} mono />
            <Fact label="Stops" value={String(stopCount)} mono />
            <Fact label="Parcels" value={String(parcels)} mono />
            <Fact label="Collections" value={String(collections.length)} mono />
          </dl>

          {rows.length === 0 ? (
            <p className="mt-6 text-sm text-ink-muted">Nothing is on this trip.</p>
          ) : (
            <table className="mt-4 w-full text-[13px] print:text-[11px] border-collapse">
              <thead>
                <tr className="text-left text-[10px] font-mono uppercase tracking-wide text-ink-muted border-b border-ink-black">
                  <th className="py-1.5 pr-2 w-10">Stop</th>
                  <th className="py-1.5 pr-2">Customer</th>
                  <th className="py-1.5 pr-2">
                    Invoiceno<span className="sm:hidden print:hidden"> · Collectno</span>
                  </th>
                  <th className="py-1.5 pr-2 hidden sm:table-cell print:table-cell">Collectno</th>
                  <th className="py-1.5 pr-2 hidden sm:table-cell print:table-cell">Collecttype</th>
                  <th className="py-1.5 text-right w-12">NOP</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const firstOfStop = i === 0 || rows[i - 1].stopNumber !== r.stopNumber;
                  return (
                    <tr
                      key={`${r.stopNumber}-${r.kind}-${r.collectNo || r.invoiceNo}-${i}`}
                      className={`break-inside-avoid align-top ${firstOfStop && i > 0 ? "border-t border-ink-border" : ""}`}
                    >
                      <td className="py-1.5 pr-2 font-mono">{firstOfStop ? r.stopNumber : ""}</td>
                      <td className={`py-1.5 pr-2 ${firstOfStop ? "" : "text-ink-muted"}`}>
                        {r.kind === "collection" && !firstOfStop ? <span className="pl-3">↳ {r.customer}</span> : r.customer}
                      </td>
                      <td className="py-1.5 pr-2 font-mono sm:whitespace-nowrap print:whitespace-nowrap">
                        {r.kind === "collection" ? (
                          r.invoiceNo ? (
                            <>
                              <span className="text-[10px] font-sans text-ink-muted">credit </span>
                              <span className="whitespace-nowrap">{r.invoiceNo}</span>
                            </>
                          ) : (
                            <span className="text-ink-muted">—</span>
                          )
                        ) : (
                          r.invoiceNo
                        )}
                        {/* A phone has no room for two more columns: the collection under its invoice. */}
                        {r.kind === "collection" && (
                          <span className="sm:hidden print:hidden block break-all">
                            {r.collectNo}
                            <span className="block font-sans text-[11px] text-ink-muted">{r.collectType}</span>
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 pr-2 font-mono break-all hidden sm:table-cell print:table-cell">{r.collectNo}</td>
                      <td className="py-1.5 pr-2 hidden sm:table-cell print:table-cell">{r.collectType}</td>
                      <td className="py-1.5 text-right font-mono">{r.nop}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          <footer className="mt-6 pt-3 border-t border-ink-border flex items-center justify-between gap-4 text-[10px] text-ink-muted">
            <span>
              {deliveries.length} deliver{deliveries.length !== 1 ? "ies" : "y"} · {collections.length} collection
              {collections.length !== 1 ? "s" : ""}
              {collections.some((c) => c.data) && " · a builder collection's items are on the driver's phone"}
            </span>
            <span>Generated by Signex</span>
          </footer>
        </article>
      )}
    </div>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-mono uppercase tracking-wide text-ink-muted">{label}</dt>
      <dd className={`break-words ${mono ? "font-mono" : ""}`}>{value}</dd>
    </div>
  );
}
