"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useCallback } from "react";
import { useLiveSync } from "@/hooks/useLiveSync";
import { DocChip, collectionKind, collectionTone, invoiceTone } from "@/components/ui/Chips";
import { unseenOfficeEdits, type OfficeEdit } from "@/lib/trip-edit-rules";

/** Per run: the newest office edit the driver tapped OK on. */
const SEEN_KEY = (tripId: string) => `signex-trip-seen:${tripId}`;

function readSeen(tripId: string): string | null {
  try {
    return localStorage.getItem(SEEN_KEY(tripId));
  } catch {
    return null;
  }
}

function clockTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  return `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
}

interface DriverInfo {
  id: string;
  name: string;
  stops: number;
}

interface TripCollection {
  id: string;
  collectionNo: string;
  type: "CREDIT_RETURN" | "NON_CREDIT_UPLIFT";
  upliftSubtype?: string | null;
  notes?: string | null;
  originalInvoiceNo?: string | null;
  status: "PENDING" | "COLLECTED" | "PARTIAL" | "NOT_AVAILABLE" | "REFUSED";
  expectedQty?: number | null;
  collectedQty?: number | null;
  exceptionReason?: string | null;
  sourceFilePath?: string | null;
  /** DATA: entered in Signex — its items are listed here, no office sheet. */
  collectionSource?: "PDF" | "DATA";
  lines?: { lineNo: number; description: string; qtyListed: number; isExtra?: boolean }[];
}

/** How many of a builder collection's items the run sheet lists before "+ N more". */
const ITEMS_SHOWN = 4;

interface TripStop {
  id: string;
  stopNumber: number;
  /** Empty on a collection-only stop — nothing is being delivered there. */
  invoiceNumber: string;
  customerName: string;
  address: string;
  nop: number;
  invoiceFile?: string;
  status: "PENDING" | "IN_PROGRESS" | "SIGNED";
  signedAt?: string;
  tripSheetDate?: string;
  /** The invoice's own date (YYYY-MM-DD), once read off its PDF. */
  invoiceDate?: string | null;
  collections?: TripCollection[];
  /** Lines the customer refused — the office recorded them; do not hand over. */
  rejectedLines?: { id: string; description: string; quantity: number | null; reason: string }[];
}

const COLLECTION_STATUS_LABEL: Record<TripCollection["status"], string> = {
  PENDING: "To collect",
  COLLECTED: "Collected",
  PARTIAL: "Partial",
  NOT_AVAILABLE: "Not available",
  REFUSED: "Refused",
};

const SUBTYPE_LABEL: Record<string, string> = {
  COMPANY_PARCEL: "Company parcel",
  EQUIPMENT_OR_CRATES: "Equipment / crates",
  DOCUMENTS: "Documents",
  SPECIAL_REQUEST: "Special request",
};

/** A collection is finished once it has any outcome other than PENDING. */
const isCollectionDone = (c: TripCollection) => c.status !== "PENDING";

/**
 * A stop is finished when everything at that address is: the invoice signed (if
 * there is one) AND every collection given an outcome. A driver who has signed
 * for the delivery but not yet recorded the crates going back has not finished
 * the stop, and the progress bar should not pretend otherwise.
 */
const isStopDone = (stop: TripStop) => {
  const deliveryDone = !stop.invoiceNumber || stop.status === "SIGNED";
  return deliveryDone && (stop.collections ?? []).every(isCollectionDone);
};

interface DriverTripSheet {
  id: string;
  status: "ACTIVE" | "QUEUED";
  sourceFilename: string;
  regNo: string;
  uploadedAt: string;
  stops: TripStop[];
  /** Invoices the office took off this run — the customer refused them. */
  removedStops?: RemovedStop[];
  /** Stops the office gave to another driver. */
  reallocatedOut?: { id: string; invoiceNumber: string; customerName: string; toDriverName: string }[];
  /** What the office changed after the run went out, oldest first. */
  officeEdits?: OfficeEdit[];
}

interface RemovedStop {
  id: string;
  stopNumber: number;
  invoiceNumber: string;
  customerName: string;
  reason: string;
  keptForCollections: boolean;
}

export default function RunPage() {
  const router = useRouter();
  const [driver, setDriver] = useState<DriverInfo | null>(null);

  const signOut = async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    localStorage.removeItem("signex-driver");
    router.replace("/login");
  };
  const [stops, setStops] = useState<TripStop[]>([]);
  const [tripSheets, setTripSheets] = useState<DriverTripSheet[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Bumped when the driver taps OK, so the banner reads localStorage again.
  const [seenVersion, setSeenVersion] = useState(0);

  const fetchStops = useCallback(async (driverId: string) => {
    try {
      const res = await fetch(`/api/trip-sheet/stops?driverId=${driverId}`);
      const data = await res.json();
      if (res.ok) {
        setStops(data.stops || []);
        setTripSheets(data.tripSheets || []);
      } else {
        setError(data.error || "Failed to load stops");
      }
    } catch {
      setError("Failed to connect to server");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const stored = localStorage.getItem("signex-driver");
    if (stored) {
      try {
        const driverData = JSON.parse(stored);
        setDriver(driverData);
        fetchStops(driverData.id);
      } catch {
        // Corrupt localStorage entry — clear it
        localStorage.removeItem("signex-driver");
        setLoading(false);
      }
    } else {
      setLoading(false);
    }
  }, [fetchStops]);

  /**
   * Keep the run sheet live.
   *
   * Without this the list was fetched once on mount and never again, so a trip
   * sheet deployed after the driver opened the app stayed invisible until they
   * happened to reload — and a stop cancelled by the office stayed on the list
   * as a delivery they would still try to make.
   */
  useLiveSync(
    () => {
      if (driver) fetchStops(driver.id);
    },
    { enabled: !!driver }
  );

  const updateStopStatus = async (stopId: string, status: TripStop["status"]) => {
    try {
      const res = await fetch("/api/trip-sheet/stops", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stopId, status }),
      });
      if (res.ok && driver) {
        // Refresh stops
        fetchStops(driver.id);
      }
    } catch {
      // ignore
    }
  };

  const signed = stops.filter(isStopDone).length;
  const total = stops.length;
  const pct = total > 0 ? Math.round((signed / total) * 100) : 0;
  const outstandingCollections = stops
    .flatMap((s) => s.collections ?? [])
    .filter((c) => !isCollectionDone(c)).length;
  // Only the active runs — the same sheets `stops` is drawn from.
  const removed = tripSheets
    .filter((t) => t.status === "ACTIVE")
    .flatMap((t) => t.removedStops ?? []);
  const movedAway = tripSheets
    .filter((t) => t.status === "ACTIVE")
    .flatMap((t) => t.reallocatedOut ?? []);
  // Everything still on the run is done, and the rest was taken off or handed
  // to another driver by the office: nothing left, so the driver heads back.
  const runDone =
    (stops.length > 0 || removed.length > 0 || movedAway.length > 0) && signed === total;

  // "Trip updated by the office": every change since the driver last tapped
  // OK, newest first, across their live runs. Kept until OK is tapped, so a
  // change made while the phone was in a pocket is still there to read.
  void seenVersion;
  const officeUpdates = tripSheets
    .filter((t) => t.status === "ACTIVE")
    .flatMap((t) =>
      unseenOfficeEdits(t.officeEdits ?? [], readSeen(t.id)).map((e) => ({ ...e, tripId: t.id }))
    )
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const acknowledgeUpdates = () => {
    // Only the runs the banner just showed: a queued run's notes stay unread
    // until it is live and they can be seen.
    for (const t of tripSheets.filter((x) => x.status === "ACTIVE")) {
      const last = (t.officeEdits ?? []).at(-1);
      if (!last) continue;
      try {
        localStorage.setItem(SEEN_KEY(t.id), last.at);
      } catch {
        // Private mode: the banner simply shows again next time.
      }
    }
    setSeenVersion((v) => v + 1);
  };

  return (
    <div className="flex-1 flex flex-col px-4 py-4">
      {/* Driver info + progress */}
      <div className="bg-ink-card border border-ink-border rounded p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <div>
            <p className="font-mono text-sm font-medium text-ink-black">
              {driver?.name ?? "Driver"}
            </p>
          </div>
          <span className="font-mono text-sm font-medium text-ink-green">
            {signed}/{total}
          </span>
        </div>
        <div className="h-2.5 bg-ink-surface rounded-full overflow-hidden">
          <div
            className="h-full bg-ink-green rounded-full transition-all duration-700"
            style={{ width: `${pct}%` }}
          />
        </div>
        <p className="text-xs text-ink-muted mt-2 font-mono">
          {total > 0 ? `${pct}% complete` : removed.length + movedAway.length > 0 ? "Nothing left to deliver" : "No deliveries assigned"}
          {removed.length > 0 && (
            <span className="ml-2 text-ink-red">· {removed.length} removed by the office</span>
          )}
          {outstandingCollections > 0 && (
            <span className="ml-2 text-ink-violet">
              · {outstandingCollections} to collect
            </span>
          )}
        </p>
      </div>

      {/* Trip updated by the office — until the driver taps OK. */}
      {!loading && !error && officeUpdates.length > 0 && (
        <div role="status" className="bg-ink-amber-dim border border-ink-amber/40 rounded p-3 mb-4">
          <div className="flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <p className="font-mono text-sm font-medium text-ink-black">Trip updated by the office</p>
              <ul className="mt-1.5 space-y-1">
                {officeUpdates.slice(0, 8).map((u, i) => (
                  <li key={`${u.tripId}-${u.at}-${i}`} className="text-xs text-ink-black flex gap-2">
                    <span className="font-mono text-ink-muted shrink-0">{clockTime(u.at)}</span>
                    <span className="min-w-0">{u.text}</span>
                  </li>
                ))}
              </ul>
              {officeUpdates.length > 8 && (
                <p className="text-[11px] text-ink-muted mt-1">and {officeUpdates.length - 8} earlier change{officeUpdates.length - 8 !== 1 ? "s" : ""}</p>
              )}
            </div>
            <button
              type="button"
              onClick={acknowledgeUpdates}
              className="shrink-0 min-h-11 px-4 rounded bg-ink-black text-white font-mono text-sm"
            >
              OK
            </button>
          </div>
        </div>
      )}

      {/* Loading */}
      {loading && (
        <div className="bg-ink-card border border-ink-border rounded p-12 text-center">
          <div className="w-6 h-6 border-2 border-ink-border border-t-ink-green rounded-full animate-spin mx-auto mb-3" />
          <p className="text-sm font-mono text-ink-muted">Loading deliveries…</p>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="bg-ink-red-dim border border-ink-red/20 rounded p-6 text-center">
          <p className="text-sm font-mono text-ink-red">{error}</p>
        </div>
      )}

      {/* Run finished. Said outright, because a run whose last stops were
          rejected by the office otherwise just looks shorter than it was. */}
      {!loading && !error && runDone && (
        <div className="bg-ink-green-dim border border-ink-green/20 rounded p-4 mb-4 text-center">
          <p className="font-mono text-sm font-medium text-ink-green">Run complete — return to base</p>
          <p className="text-xs text-ink-muted mt-1">
            {removed.length > 0
              ? `Every remaining stop is done. ${removed.length} invoice${removed.length !== 1 ? "s were" : " was"} taken off the route by the office — bring ${removed.length !== 1 ? "those goods" : "the goods"} back.`
              : movedAway.length > 0
              ? `Every remaining stop is done. ${movedAway.length} stop${movedAway.length !== 1 ? "s were" : " was"} moved to another driver.`
              : "Every stop is done."}
          </p>
        </div>
      )}

      {/* Stops the office took off. Kept visible so the driver knows the
          goods come back, rather than wondering where two stops went. */}
      {!loading && !error && removed.length > 0 && (
        <div className="bg-ink-red-dim border border-ink-red/20 rounded p-3 mb-4">
          <p className="text-[10px] font-mono uppercase tracking-wide text-ink-red mb-1.5">
            Removed by the office — do not deliver
          </p>
          {removed.map((r) => (
            <p key={r.id} className="text-xs text-ink-black py-0.5 flex items-center gap-1.5 flex-wrap">
              <DocChip kind="INV" number={r.invoiceNumber} tone="ref" />
              <span className="text-ink-muted">{r.customerName} — {r.reason}</span>
              {r.keptForCollections && (
                <span className="text-ink-violet"> (collection still on your run)</span>
              )}
            </p>
          ))}
        </div>
      )}

      {/* Stops the office handed to another driver. */}
      {!loading && !error && movedAway.length > 0 && (
        <div className="bg-ink-surface border border-ink-border rounded p-3 mb-4">
          <p className="text-[10px] font-mono uppercase tracking-wide text-ink-muted mb-1.5">
            Moved to another driver — not yours to deliver
          </p>
          {movedAway.map((r) => (
            <p key={r.id} className="text-xs text-ink-black py-0.5 flex items-center gap-1.5 flex-wrap">
              {r.invoiceNumber ? (
                <DocChip kind="INV" number={r.invoiceNumber} tone="ref" />
              ) : (
                <span className="font-mono">Collection</span>
              )}
              <span className="text-ink-muted">{r.customerName} → {r.toDriverName}</span>
            </p>
          ))}
        </div>
      )}

      {/* Empty state */}
      {!loading && !error && stops.length === 0 && removed.length === 0 && movedAway.length === 0 && (
        <div className="bg-ink-card border-2 border-dashed border-ink-border rounded p-10 text-center flex-1 flex flex-col items-center justify-center">
          <div className="text-4xl mb-4">📦</div>
          <p className="font-mono text-sm font-medium text-ink-black mb-2">
            No deliveries assigned
          </p>
          <p className="text-xs text-ink-muted max-w-xs mb-1">
            {driver
              ? `Logged in as "${driver.name}"`
              : "No driver selected"}
          </p>
          <p className="text-xs text-ink-muted max-w-xs">
            Your admin hasn&apos;t uploaded a trip sheet for you yet, or it may be assigned to a different driver.
          </p>
          <button
            onClick={signOut}
            className="mt-4 px-4 py-2 text-xs font-mono bg-ink-green-dim text-ink-green rounded hover:bg-ink-green hover:text-white transition-all"
          >
            Not you? Sign out
          </button>
        </div>
      )}

      {/* Stop list */}
      {!loading && stops.length > 0 && (
        <div className="space-y-2 stagger-children">
          {stops.map((stop) => {
            const collections = stop.collections ?? [];
            const done = isStopDone(stop);
            const hasDelivery = !!stop.invoiceNumber;

            return (
              <div
                key={stop.id}
                className={`p-4 bg-ink-card border rounded transition-all ${
                  done
                    ? "border-ink-border opacity-60"
                    : stop.status === "IN_PROGRESS"
                    ? "border-ink-amber bg-ink-amber-dim"
                    : "border-ink-border hover:border-ink-muted-light"
                }`}
              >
                {/* ── The visit ───────────────────────────────────── */}
                <div className="flex items-start gap-3">
                  <div
                    className={`w-8 h-8 rounded flex items-center justify-center shrink-0 font-mono text-sm font-medium ${
                      done
                        ? "bg-ink-green-dim text-ink-green"
                        : stop.status === "IN_PROGRESS"
                        ? "bg-ink-amber-dim text-ink-amber"
                        : "bg-ink-surface text-ink-muted"
                    }`}
                  >
                    {done ? "✓" : stop.stopNumber}
                  </div>

                  <div className="flex-1 min-w-0">
                    <p className="font-mono text-sm font-medium text-ink-black truncate">
                      {stop.customerName}
                    </p>
                    {stop.tripSheetDate && (
                      <p className="text-[10px] font-mono text-ink-muted mt-0.5">
                        {new Date(stop.tripSheetDate).toLocaleDateString("en-ZA", { day: "2-digit", month: "short" })}
                      </p>
                    )}
                  </div>

                  <span
                    className={
                      done
                        ? "badge-signed"
                        : stop.status === "IN_PROGRESS"
                        ? "badge-progress"
                        : "badge-pending"
                    }
                  >
                    {done ? "Done" : stop.status === "IN_PROGRESS" ? "Current" : "Pending"}
                  </span>
                </div>

                {/* ── Deliveries ──────────────────────────────────── */}
                {hasDelivery && (
                  <div className="mt-3 pl-11">
                    <p className="text-[10px] font-mono uppercase tracking-wide text-ink-muted-light mb-1.5">
                      Deliveries
                    </p>
                    <div className="flex items-center gap-2 flex-wrap">
                      <DocChip kind="INV" number={stop.invoiceNumber} tone={invoiceTone(stop.status)} />
                      <span className="font-mono text-xs text-ink-black">
                        {stop.invoiceDate && (
                          <span className="text-ink-muted">
                            {" · "}
                            {stop.invoiceDate.split("-").reverse().join("/")}
                          </span>
                        )}
                      </span>
                      {stop.nop > 0 && (
                        <span className="font-mono text-xs text-ink-muted">
                          {stop.nop} {stop.nop === 1 ? "parcel" : "parcels"}
                        </span>
                      )}
                      {stop.status === "SIGNED" && (
                        <span className="text-[10px] font-mono text-ink-green">Signed</span>
                      )}
                    </div>

                    {(stop.rejectedLines?.length ?? 0) > 0 && (
                      <div className="mt-2 px-2.5 py-2 rounded bg-ink-red-dim border border-ink-red/20">
                        <p className="text-[10px] font-mono uppercase tracking-wide text-ink-red mb-1">
                          Removed by the office — do not hand over
                        </p>
                        {stop.rejectedLines!.map((l) => (
                          <p key={l.id} className="text-xs text-ink-black">
                            {l.quantity != null ? `${l.quantity} × ` : ""}
                            {l.description}
                            <span className="text-ink-muted"> — {l.reason}</span>
                          </p>
                        ))}
                      </div>
                    )}

                    {stop.status !== "SIGNED" && (
                      <div className="flex items-center gap-2 mt-2 flex-wrap">
                        {stop.status === "PENDING" && (
                          <button
                            onClick={() => updateStopStatus(stop.id, "IN_PROGRESS")}
                            className="px-3 py-1.5 text-xs font-mono bg-ink-amber-dim text-ink-amber rounded hover:bg-ink-amber hover:text-white transition-all touch-target"
                          >
                            Start Delivery
                          </button>
                        )}
                        {stop.status === "IN_PROGRESS" && (
                          <>
                            {stop.invoiceFile ? (
                              <Link
                                href={`/api/invoices/${encodeURIComponent(stop.invoiceFile)}`}
                                target="_blank"
                                className="px-3 py-1.5 text-xs font-mono bg-ink-green-dim text-ink-green rounded hover:bg-ink-green hover:text-white transition-all touch-target"
                              >
                                View Invoice
                              </Link>
                            ) : null}
                            <Link
                              href={`/sign/${stop.id}`}
                              className="px-3 py-1.5 text-xs font-mono bg-ink-green text-white rounded hover:bg-ink-green-hover transition-all inline-flex items-center gap-1.5 touch-target"
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              </svg>
                              Get Signature
                            </Link>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* ── Collections ─────────────────────────────────── */}
                {collections.length > 0 && (
                  <div className={`pl-11 ${hasDelivery ? "mt-3 pt-3 border-t border-ink-border" : "mt-3"}`}>
                    <p className="text-[10px] font-mono uppercase tracking-wide text-ink-muted-light mb-1.5">
                      Collections
                    </p>
                    <div className="space-y-2">
                      {collections.map((c) => (
                        <div key={c.id} className="flex items-start gap-2 flex-wrap">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <DocChip kind={collectionKind(c)} number={c.collectionNo} tone={collectionTone(c.status)} />
                              {/* NOP on a collection row counts boxes. */}
                              {c.expectedQty != null && (
                                <span className="font-mono text-xs text-ink-muted">
                                  {c.expectedQty} {c.expectedQty === 1 ? "box" : "boxes"}
                                </span>
                              )}
                            </div>
                            {(c.upliftSubtype || c.originalInvoiceNo) && (
                              <p className="text-[11px] text-ink-muted mt-1 flex items-center gap-1.5 flex-wrap">
                                {c.upliftSubtype ? (
                                  SUBTYPE_LABEL[c.upliftSubtype] ?? c.upliftSubtype
                                ) : (
                                  <>
                                    against <DocChip kind="INV" number={c.originalInvoiceNo!} tone="ref" />
                                  </>
                                )}
                              </p>
                            )}
                            {/* Entered in Signex: what to bring back, so the
                                driver knows before the door. An Excel
                                collection's items are on the office's sheet. */}
                            {c.collectionSource === "DATA" && !isCollectionDone(c) && (() => {
                              const items = (c.lines ?? []).filter((l) => !l.isExtra);
                              if (items.length === 0) return null;
                              return (
                                <ul className="mt-1.5 space-y-0.5 rounded bg-ink-violet-dim/40 px-2 py-1.5">
                                  {items.slice(0, ITEMS_SHOWN).map((l) => (
                                    <li key={l.lineNo} className="flex items-baseline justify-between gap-2 text-[12px]">
                                      <span className="text-ink-black truncate">{l.description}</span>
                                      <span className="font-mono text-ink-muted shrink-0">×{l.qtyListed}</span>
                                    </li>
                                  ))}
                                  {items.length > ITEMS_SHOWN && (
                                    <li className="text-[11px] font-mono text-ink-muted">+ {items.length - ITEMS_SHOWN} more</li>
                                  )}
                                </ul>
                              );
                            })()}
                            {c.collectionSource === "DATA" && c.notes && !isCollectionDone(c) && (
                              <p className="text-[11px] text-ink-muted mt-1">{c.notes}</p>
                            )}
                            {isCollectionDone(c) && (
                              <p className="text-[10px] font-mono mt-0.5 text-ink-muted">
                                {COLLECTION_STATUS_LABEL[c.status]}
                                {c.collectedQty != null ? ` · ${c.collectedQty}` : ""}
                                {c.exceptionReason ? ` · ${c.exceptionReason}` : ""}
                              </p>
                            )}
                          </div>

                          {isCollectionDone(c) ? (
                            <span className="text-[10px] font-mono text-ink-green shrink-0 mt-1">
                              ✓
                            </span>
                          ) : (
                            <Link
                              href={`/collect/${c.id}`}
                              className="px-3 py-1.5 text-xs font-mono bg-ink-violet text-white rounded hover:opacity-90 transition-all shrink-0 touch-target"
                            >
                              Collect
                            </Link>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}


      {/* Change driver — on a shared device, the next driver signs in as themselves */}
      <div className="mt-auto pt-6 text-center">
        <button
          onClick={signOut}
          className="text-xs font-mono text-ink-muted hover:text-ink-black transition-colors"
        >
          ← Sign out to change driver
        </button>
      </div>
    </div>
  );
}
