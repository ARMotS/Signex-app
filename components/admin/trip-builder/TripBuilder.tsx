"use client";

/**
 * The manual trip builder: one driver, a vehicle chosen on purpose, and stops
 * (customer visits) holding the invoices to deliver. Saved as you go
 * (PUT /api/trip-drafts/[id], the whole draft, conditional on the version it
 * was loaded at). "Review & deploy" opens the existing trip sheet preview on
 * this draft — the same matching, checks and deploy as an uploaded sheet.
 *
 * Two invoices at one stop deploy as two consecutive stops for the same
 * customer, exactly as an Excel sheet with those two rows would.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { DocChip, StatusBadge, TripSourceBadge } from "@/components/ui/Chips";
import InvoicePickerDialog, { type PickedInvoice } from "@/components/admin/InvoicePicker";
import InvoiceReviewPanel from "@/components/admin/InvoiceReviewPanel";
import { draftReadiness, readNop, type DraftInput } from "@/lib/trip-draft-input";
import type { DraftView, DraftDeliveryView } from "@/lib/trip-draft";

const SAVE_DELAY_MS = 700;

const INPUT_CLASS =
  "w-full px-3 py-2 bg-ink-surface border border-ink-border rounded text-sm text-ink-black placeholder:text-ink-muted-light focus:outline-none focus:border-ink-green focus:ring-1 focus:ring-ink-green/20 transition-colors";
const LABEL_CLASS = "block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1";

interface LocalDelivery {
  key: string;
  invoiceNo: string;
  pdfFilename: string;
  nop: number;
  recordId: string | null;
  allocation: DraftDeliveryView["allocation"] | null;
  allocationLabel: string | null;
  heldBy: string | null;
}

interface LocalStop {
  /** Stable for React and drag-and-drop; never sent. */
  uid: string;
  customerName: string;
  deliveries: LocalDelivery[];
}

interface LocalDraft {
  tripDate: string;
  driverId: string | null;
  vehicleId: string | null;
  stops: LocalStop[];
}

interface DriverOption {
  id: string;
  name: string;
  active: boolean;
}

interface VehicleOption {
  id: string;
  registration: string;
  make: string | null;
  model: string | null;
  type: string | null;
  isActive: boolean;
}

let uidCounter = 0;
const nextUid = () => `s${++uidCounter}`;

/**
 * The server's draft as the builder holds it. With `prev` (the builder's own
 * copy, after its own save): stops keep their uid — the React key — so the
 * input being typed in is not rebuilt and does not lose focus, and a name
 * that differs only by the spaces the server trims keeps what was typed.
 */
function fromView(v: DraftView, prev?: LocalDraft | null): LocalDraft {
  const same = prev && prev.stops.length === v.stops.length ? prev.stops : null;
  return {
    tripDate: v.tripDate,
    driverId: v.driverId,
    vehicleId: v.vehicleId,
    stops: v.stops.map((s, i) => ({
      uid: same ? same[i].uid : nextUid(),
      customerName: same && same[i].customerName.trim() === s.customerName ? same[i].customerName : s.customerName,
      deliveries: s.deliveries.map((d) => ({
        key: d.invoiceNoNormalized,
        invoiceNo: d.invoiceNo,
        pdfFilename: d.pdfFilename,
        nop: d.nop,
        recordId: d.recordId,
        allocation: d.allocation,
        allocationLabel: d.allocationLabel,
        heldBy: d.heldBy,
      })),
    })),
  };
}

function toInput(l: LocalDraft): DraftInput {
  return {
    tripDate: l.tripDate,
    driverId: l.driverId,
    vehicleId: l.vehicleId,
    stops: l.stops.map((s) => ({
      customerName: s.customerName.trim(),
      deliveries: s.deliveries.map((d) => ({ invoiceNo: d.invoiceNo, pdfFilename: d.pdfFilename, nop: d.nop })),
    })),
  };
}

const sameCustomer = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function vehicleLabel(v: VehicleOption): string {
  const what = [v.make, v.model].filter(Boolean).join(" ") || v.type;
  return what ? `${v.registration} · ${what}` : v.registration;
}

type SaveState = "saved" | "dirty" | "saving" | "error";

export default function TripBuilder({ draftId }: { draftId: string }) {
  const router = useRouter();
  const [draft, setDraft] = useState<DraftView | null>(null);
  const [local, setLocal] = useState<LocalDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [notice, setNotice] = useState<{ tone: "amber" | "red"; text: string } | null>(null);

  const [drivers, setDrivers] = useState<DriverOption[]>([]);
  const [vehicles, setVehicles] = useState<VehicleOption[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);

  /** Which stop the picker adds to; "new" groups the picks into stops by customer. */
  const [pickerFor, setPickerFor] = useState<number | "new" | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  // Each edit bumps the version; a save that answers for an older version
  // leaves the newer edits in place (and another save follows them).
  const version = useRef(0);
  const savedVersion = useRef(0);
  const draftRef = useRef<DraftView | null>(null);
  const localRef = useRef<LocalDraft | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    draftRef.current = draft;
    localRef.current = local;
  });

  // ─── Loading ──────────────────────────────────────────────────────────

  useEffect(() => {
    fetch(`/api/trip-drafts/${draftId}`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(res.status === 404 ? "This draft trip no longer exists — it may have been deployed or deleted." : json.error || "Could not load the draft");
        setDraft(json.draft);
        setLocal(fromView(json.draft));
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Could not load the draft"));

    fetch("/api/drivers")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => json && setDrivers(json.drivers))
      .catch(() => {});
    fetch("/api/vehicles")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => json && setVehicles(json.vehicles))
      .catch(() => {});
  }, [draftId]);

  // ─── Saving ───────────────────────────────────────────────────────────

  const save = useCallback(async (): Promise<boolean> => {
    // One save at a time. A loop, not one await: two callers waiting on the
    // same save would otherwise both send, with the same basedOn, and the
    // second be refused as if a colleague had changed the draft.
    while (saving.current) await saving.current;
    const current = localRef.current;
    const base = draftRef.current;
    if (!current || !base) return false;
    if (savedVersion.current === version.current) return true;

    const sending = version.current;
    const run = (async () => {
      setSaveState("saving");
      try {
        const res = await fetch(`/api/trip-drafts/${draftId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...toInput(current), basedOn: base.updatedAt }),
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok) {
          setDraft(json.draft);
          draftRef.current = json.draft;
          savedVersion.current = sending;
          if (version.current === sending) {
            // Nothing typed since: take the server's view (allocations, record
            // ids), keeping the stops' keys so no input is rebuilt mid-typing.
            setLocal((prev) => fromView(json.draft, prev));
            setSaveState("saved");
          } else {
            setSaveState("dirty");
          }
          return true;
        }
        if (res.status === 409 && json.draft) {
          // A colleague's save, or a deploy in progress: show what is there now.
          setDraft(json.draft);
          draftRef.current = json.draft;
          setLocal(fromView(json.draft));
          version.current += 1;
          savedVersion.current = version.current;
          setSaveState("saved");
          setNotice({ tone: "amber", text: json.error || "This draft changed elsewhere and has been reloaded." });
          return false;
        }
        if (res.status === 409 || res.status === 400 || res.status === 404) {
          // Refused (an invoice taken meanwhile, a deactivated driver…): back
          // to what is saved, and say why.
          if (base) setLocal(fromView(base));
          version.current += 1;
          savedVersion.current = version.current;
          setSaveState("saved");
          setNotice({ tone: "red", text: json.error || "That change could not be saved." });
          return false;
        }
        setSaveState("error");
        setNotice({ tone: "red", text: json.error || "Could not save the draft. Your changes are kept here — try again." });
        return false;
      } catch {
        setSaveState("error");
        setNotice({ tone: "red", text: "Could not reach the server. Your changes are kept here — they save when it is back." });
        return false;
      }
    })();
    saving.current = run;
    const ok = await run;
    // Only our own: a waiter may already have started the next save.
    if (saving.current === run) saving.current = null;
    return ok;
  }, [draftId]);

  const edit = (fn: (d: LocalDraft) => LocalDraft) => {
    setLocal((d) => (d ? fn(d) : d));
    version.current += 1;
    setSaveState("dirty");
  };

  // Save after a pause in editing.
  useEffect(() => {
    if (saveState !== "dirty") return;
    const t = setTimeout(() => void save(), SAVE_DELAY_MS);
    return () => clearTimeout(t);
  }, [saveState, local, save]);

  // ─── Customer suggestions (Contacts) ──────────────────────────────────

  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suggest = (q: string) => {
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    const term = q.trim();
    if (term.length < 2) return;
    suggestTimer.current = setTimeout(() => {
      fetch(`/api/contacts?search=${encodeURIComponent(term)}&limit=8`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          const names: string[] = (json?.contacts ?? []).map((c: { companyName: string }) => c.companyName).filter(Boolean);
          setSuggestions([...new Set(names)]);
        })
        .catch(() => {});
    }, 250);
  };

  // ─── Derived ──────────────────────────────────────────────────────────

  const keysOnTrip = useMemo(() => new Set(local?.stops.flatMap((s) => s.deliveries.map((d) => d.key)) ?? []), [local]);
  const missing = useMemo(() => (local ? draftReadiness(toInput(local)) : []), [local]);
  const invoiceCount = keysOnTrip.size;
  const heldElsewhere = useMemo(
    () => local?.stops.flatMap((s) => s.deliveries).filter((d) => d.allocation && d.allocation !== "AVAILABLE") ?? [],
    [local]
  );
  const activeDrivers = drivers.filter((d) => d.active || d.id === local?.driverId);
  const activeVehicles = vehicles.filter((v) => v.isActive || v.id === local?.vehicleId);

  // ─── Edits ────────────────────────────────────────────────────────────

  const addPicked = (target: number | "new", picked: PickedInvoice[]) => {
    const fresh = picked.filter((p) => !keysOnTrip.has(p.key));
    if (fresh.length === 0) return;
    const asDelivery = (p: PickedInvoice): LocalDelivery => ({
      key: p.key,
      invoiceNo: p.invoiceNo,
      pdfFilename: p.filename,
      nop: 0,
      recordId: p.recordId,
      allocation: null,
      allocationLabel: null,
      heldBy: null,
    });
    edit((d) => {
      const stops = d.stops.map((s) => ({ ...s, deliveries: [...s.deliveries] }));
      if (target !== "new") {
        const stop = stops[target];
        if (!stop) return d;
        stop.deliveries.push(...fresh.map(asDelivery));
        if (!stop.customerName.trim()) stop.customerName = fresh.find((p) => p.customerName)?.customerName ?? "";
        return { ...d, stops };
      }
      // Grouped by customer: an invoice joins the stop already visiting its
      // customer, else opens a new stop at the end.
      for (const p of fresh) {
        const name = p.customerName ?? "";
        const existing = name ? stops.find((s) => sameCustomer(s.customerName, name)) : undefined;
        if (existing) existing.deliveries.push(asDelivery(p));
        else stops.push({ uid: nextUid(), customerName: name, deliveries: [asDelivery(p)] });
      }
      return { ...d, stops };
    });
  };

  const moveStop = (from: number, to: number) => {
    if (from === to) return;
    edit((d) => {
      const stops = [...d.stops];
      const [moved] = stops.splice(from, 1);
      stops.splice(to, 0, moved);
      return { ...d, stops };
    });
  };

  const removeDelivery = (stopIndex: number, key: string) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, deliveries: s.deliveries.filter((x) => x.key !== key) } : s)),
    }));

  const setStop = (stopIndex: number, patch: Partial<LocalStop>) =>
    edit((d) => ({ ...d, stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, ...patch } : s)) }));

  const setNop = (stopIndex: number, key: string, raw: string) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) =>
        i === stopIndex ? { ...s, deliveries: s.deliveries.map((x) => (x.key === key ? { ...x, nop: readNop(raw) } : x)) } : s
      ),
    }));

  const reviewAndDeploy = async () => {
    setLeaving(true);
    // save() is true when everything is saved (or there was nothing to save);
    // a refused or failed save stays here, with its notice on screen.
    if (!(await save())) {
      setLeaving(false);
      return;
    }
    router.push(`/trip-sheet?draft=${draftId}`);
  };

  const deleteDraft = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/trip-drafts/${draftId}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 404) throw new Error(json.error || "Could not delete the draft");
      router.push("/trip-sheet/build");
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Could not delete the draft");
      setDeleting(false);
    }
  };

  // ─── Render ───────────────────────────────────────────────────────────

  if (loadError) {
    return (
      <div className="max-w-3xl">
        <Link href="/trip-sheet/build" className="text-xs font-mono text-ink-muted hover:text-ink-black">
          ← Build Trip
        </Link>
        <p className="mt-6 text-sm text-ink-red bg-ink-red/5 border border-ink-red/20 rounded px-4 py-3">{loadError}</p>
      </div>
    );
  }
  if (!draft || !local) return <p className="text-sm text-ink-muted py-10 text-center">Loading draft…</p>;

  const saveLabel =
    saveState === "saving" ? "Saving…" : saveState === "dirty" ? "Unsaved changes" : saveState === "error" ? "Not saved" : "Saved";

  return (
    <div className="animate-fade-in max-w-4xl pb-28 md:pb-10">
      <Link href="/trip-sheet/build" className="text-xs font-mono text-ink-muted hover:text-ink-black">
        ← Build Trip
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3 mt-3 mb-5">
        <div className="min-w-0">
          <h1 className="font-mono text-xl sm:text-2xl font-medium text-ink-black tracking-tight flex items-center gap-2 flex-wrap">
            {draft.tripNumber}
            <TripSourceBadge source="MANUAL" />
            <StatusBadge tone="amber">Draft</StatusBadge>
          </h1>
          <p className="text-xs text-ink-muted mt-1">
            Started by {draft.createdBy}. Its invoices are held for this trip until it is deployed or deleted.
          </p>
        </div>
        <p
          className={`text-xs font-mono ${saveState === "error" ? "text-ink-red" : saveState === "saved" ? "text-ink-muted" : "text-ink-amber"}`}
          aria-live="polite"
        >
          {saveLabel}
        </p>
      </div>

      {notice && (
        <div
          className={`mb-4 flex items-start gap-3 px-4 py-3 rounded border text-sm ${
            notice.tone === "red" ? "border-ink-red/30 bg-ink-red/5" : "border-ink-amber/30 bg-ink-amber/10"
          }`}
          role="alert"
        >
          <p className="flex-1 text-ink-black">{notice.text}</p>
          <button type="button" className="text-ink-muted hover:text-ink-black text-sm" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {/* Header: date, driver, vehicle */}
      <section className="bg-ink-card border border-ink-border rounded p-4 sm:p-5 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="trip-date" className={LABEL_CLASS}>
              Date
            </label>
            <input
              id="trip-date"
              type="date"
              value={local.tripDate}
              onChange={(e) => e.target.value && edit((d) => ({ ...d, tripDate: e.target.value }))}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="trip-driver" className={LABEL_CLASS}>
              Driver
            </label>
            <select
              id="trip-driver"
              value={local.driverId ?? ""}
              onChange={(e) => edit((d) => ({ ...d, driverId: e.target.value || null }))}
              className={INPUT_CLASS}
            >
              <option value="">Choose a driver…</option>
              {activeDrivers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.active ? "" : " (deactivated)"}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="trip-vehicle" className={LABEL_CLASS}>
              Vehicle
            </label>
            <select
              id="trip-vehicle"
              value={local.vehicleId ?? ""}
              onChange={(e) => edit((d) => ({ ...d, vehicleId: e.target.value || null }))}
              className={INPUT_CLASS}
            >
              <option value="">Choose the vehicle…</option>
              {activeVehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {vehicleLabel(v)}
                  {v.isActive ? "" : " (deactivated)"}
                </option>
              ))}
            </select>
            {vehicles.length === 0 && (
              <p className="text-[11px] text-ink-muted mt-1">
                No vehicles yet — add them on{" "}
                <Link href="/drivers?tab=vehicles" className="underline hover:text-ink-black">
                  Drivers → Vehicles
                </Link>
                .
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Stops */}
      <section aria-label="Stops" className="space-y-3">
        {local.stops.length === 0 && (
          <div className="bg-ink-card border border-dashed border-ink-border rounded px-5 py-10 text-center">
            <p className="text-sm text-ink-black">No stops yet.</p>
            <p className="text-xs text-ink-muted mt-1">Add invoices — each customer becomes a stop, in the order you add them.</p>
          </div>
        )}

        {local.stops.map((stop, i) => (
          <div
            key={stop.uid}
            onDragOver={(e) => {
              if (dragFrom !== null) e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragFrom !== null) moveStop(dragFrom, i);
              setDragFrom(null);
            }}
            className={`bg-ink-card border rounded transition-colors ${
              dragFrom !== null && dragFrom !== i ? "border-dashed border-ink-green/50" : "border-ink-border"
            } ${dragFrom === i ? "opacity-50" : ""}`}
          >
            <div className="flex items-start gap-2 px-3 sm:px-4 pt-3">
              <span
                draggable
                onDragStart={(e) => {
                  setDragFrom(i);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDragFrom(null)}
                className="hidden sm:flex cursor-grab active:cursor-grabbing text-ink-muted hover:text-ink-black mt-2 select-none"
                title="Drag to reorder"
                aria-hidden="true"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
                  <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
                  <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
                </svg>
              </span>
              <span className="font-mono text-xs text-ink-muted mt-2.5 w-14 shrink-0">Stop {i + 1}</span>
              <div className="flex-1 min-w-0">
                <label htmlFor={`stop-customer-${stop.uid}`} className="sr-only">
                  Customer for stop {i + 1}
                </label>
                <input
                  id={`stop-customer-${stop.uid}`}
                  value={stop.customerName}
                  list="trip-builder-customers"
                  placeholder="Customer"
                  maxLength={200}
                  onChange={(e) => {
                    setStop(i, { customerName: e.target.value });
                    suggest(e.target.value);
                  }}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="flex items-center gap-1 shrink-0 mt-0.5">
                <button type="button" className="act act-icon" disabled={i === 0} onClick={() => moveStop(i, i - 1)} aria-label={`Move stop ${i + 1} up`}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15" /></svg>
                </button>
                <button
                  type="button"
                  className="act act-icon"
                  disabled={i === local.stops.length - 1}
                  onClick={() => moveStop(i, i + 1)}
                  aria-label={`Move stop ${i + 1} down`}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
                </button>
                <button
                  type="button"
                  className="act act-icon act-danger"
                  onClick={() => edit((d) => ({ ...d, stops: d.stops.filter((_, j) => j !== i) }))}
                  aria-label={`Remove stop ${i + 1}`}
                  title="Remove stop (releases its invoices)"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
              </div>
            </div>

            <ul className="mt-3 border-t border-ink-border divide-y divide-ink-border">
              {stop.deliveries.map((d) => {
                const held = d.allocation && d.allocation !== "AVAILABLE";
                const open = checking === d.key;
                return (
                  <li key={d.key} className="px-3 sm:px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <DocChip kind="INV" number={d.invoiceNo} tone={held ? "red" : "idle"} title={d.pdfFilename} />
                      <span className="text-xs text-ink-muted">Delivery</span>
                      {held && (
                        <span className="flex items-center gap-1.5 min-w-0">
                          <StatusBadge tone="red">{d.allocationLabel}</StatusBadge>
                          {d.heldBy && <span className="text-xs text-ink-muted truncate">{d.heldBy}</span>}
                        </span>
                      )}
                      <span className="flex-1" />
                      <label className="flex items-center gap-1.5 text-xs text-ink-muted">
                        NOP
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={9999}
                          value={d.nop}
                          onChange={(e) => setNop(i, d.key, e.target.value)}
                          className="w-16 px-2 py-1 bg-ink-surface border border-ink-border rounded text-sm text-ink-black text-right focus:outline-none focus:border-ink-green"
                          aria-label={`Parcels for invoice ${d.invoiceNo}`}
                        />
                      </label>
                      {d.recordId && (
                        <button type="button" className="act" onClick={() => setChecking(open ? null : d.key)} aria-expanded={open}>
                          {open ? "Close" : "Check invoice"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="act act-icon"
                        onClick={() => removeDelivery(i, d.key)}
                        aria-label={`Remove invoice ${d.invoiceNo}`}
                        title="Remove (releases the invoice)"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                      </button>
                    </div>
                    {open && d.recordId && (
                      <div className="mt-3">
                        <InvoiceReviewPanel invoiceId={d.recordId} />
                      </div>
                    )}
                  </li>
                );
              })}
              <li className="px-3 sm:px-4 py-2.5">
                <button type="button" className="act" onClick={() => setPickerFor(i)}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                  Add invoice to this stop
                </button>
              </li>
            </ul>
          </div>
        ))}

        <button type="button" className="act act-primary" onClick={() => setPickerFor("new")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          Add invoices
        </button>
      </section>
      <datalist id="trip-builder-customers">
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>

      {/* Ready? */}
      <section className="mt-6 bg-ink-card border border-ink-border rounded p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div className="flex-1 min-w-[14rem]">
            <p className="font-mono text-sm text-ink-black">
              {invoiceCount} invoice{invoiceCount === 1 ? "" : "s"} · {local.stops.length} stop{local.stops.length === 1 ? "" : "s"}
            </p>
            {missing.length > 0 ? (
              <ul className="mt-1.5 space-y-0.5">
                {missing.map((m) => (
                  <li key={m} className="text-xs text-ink-muted">
                    • {m}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-muted mt-1">
                Ready to review. The preview checks every invoice&apos;s PDF and runs, exactly as for an uploaded sheet.
              </p>
            )}
            {heldElsewhere.length > 0 && (
              <p className="text-xs text-ink-red mt-1.5">
                {heldElsewhere.map((d) => d.invoiceNo).join(", ")} {heldElsewhere.length === 1 ? "is" : "are"} now allocated elsewhere — remove{" "}
                {heldElsewhere.length === 1 ? "it" : "them"}, or skip {heldElsewhere.length === 1 ? "it" : "them"} on the preview.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" className="act act-danger" onClick={() => setConfirmDelete(true)}>
              Delete draft
            </button>
            <button
              type="button"
              className="act act-primary"
              disabled={missing.length > 0 || leaving || saveState === "saving"}
              onClick={reviewAndDeploy}
            >
              {leaving ? "Opening preview…" : "Review & deploy"}
            </button>
          </div>
        </div>
      </section>

      {pickerFor !== null && (
        <InvoicePickerDialog
          title={pickerFor === "new" ? "Add invoices" : `Add to stop ${pickerFor + 1}`}
          subtitle={
            pickerFor === "new"
              ? "Each customer becomes a stop; an invoice for a customer already on the trip joins that stop."
              : local.stops[pickerFor]?.customerName || undefined
          }
          draftId={draftId}
          disabledReason={(row) => (keysOnTrip.has(row.key) ? "Already on this trip" : null)}
          onCancel={() => setPickerFor(null)}
          onConfirm={(picked) => {
            addPicked(pickerFor, picked);
            setPickerFor(null);
          }}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`Delete draft ${draft.tripNumber}?`}
          confirmLabel="Delete draft"
          busyLabel="Deleting…"
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={deleteDraft}
        >
          <p className="text-sm text-ink-muted">
            Its {invoiceCount} invoice{invoiceCount === 1 ? "" : "s"} go back to available. Nothing was sent to a driver. The number {draft.tripNumber} is not
            used again.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
