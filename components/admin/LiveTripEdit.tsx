"use client";

/**
 * Editing a trip after it went out — the toolbar on an open trip card
 * (Trip Sheets page), for Trip program sheets and manual trips alike:
 * add invoices, add a collection (session 9b), reorder the stops still to
 * do, change the vehicle, and the list of what has been changed (which the
 * driver's run also shows).
 *
 * The rules are lib/trip-edit-rules.ts, shared with the server, so what this
 * says will happen (which stop number an invoice gets, which numbers a
 * reorder gives) is what the server does.
 */

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import InvoicePickerDialog, { type PickedInvoice } from "@/components/admin/InvoicePicker";
import { DocChip, StatusBadge } from "@/components/ui/Chips";
import CollectionCard, { collectionToInput, nextLineUid, type LocalCollection } from "@/components/admin/trip-builder/CollectionCard";
import { companyKey } from "@/lib/courier-sheet";
import { collectionIssues } from "@/lib/trip-draft-input";
import { CloseIcon } from "@/components/ui/ActIcons";
import {
  EDIT_CUSTOMER_MAX,
  isStopLocked,
  placeNewStops,
  planStopNumbers,
  stopForCollection,
  type OfficeEdit,
} from "@/lib/trip-edit-rules";
import TripSheetOutputs from "./TripSheetOutputs";

export interface EditableTrip {
  id: string;
  driverName: string;
  regNo: string;
  vehicleId?: string | null;
  sourceFilename: string;
  stops: {
    id: string;
    stopNumber: number;
    invoiceNumber: string;
    customerName: string;
    status: string;
    collections?: { status: string; originalInvoiceNo?: string | null }[] | null;
  }[];
  officeEdits?: OfficeEdit[];
}

const INPUT_CLASS =
  "w-full px-3 py-2 bg-ink-surface border border-ink-border rounded text-sm text-ink-black placeholder:text-ink-muted-light focus:outline-none focus:border-ink-green focus:ring-1 focus:ring-ink-green/20 transition-colors";
const ICON_BUTTON =
  "inline-flex items-center justify-center w-11 h-11 sm:w-8 sm:h-8 rounded text-ink-muted hover:bg-ink-surface hover:text-ink-black disabled:opacity-30 disabled:hover:bg-transparent transition-colors";

interface ApiError {
  error?: string;
  code?: string;
  missingInvoices?: { invoiceNumber: string }[];
}

/** The server's refusal, in words — with the invoices it names where it names them. */
function errorText(data: ApiError | null, fallback: string): string {
  if (!data?.error) return fallback;
  if (data.code === "MISSING_INVOICES" && data.missingInvoices?.length) {
    return `${data.missingInvoices.map((m) => m.invoiceNumber).join(", ")}: no PDF in the invoice folder. Upload the invoice first.`;
  }
  return data.error;
}

function formatWhen(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(t.getDate())}/${pad(t.getMonth() + 1)} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

function Dialog({
  title,
  subtitle,
  children,
  footer,
  onClose,
  busy,
  wide,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  busy?: boolean;
  /** Room for a table (an invoice's lines). */
  wide?: boolean;
}) {
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);
  if (!mounted) return null;
  // Portalled: the trip card is inside an animated (transformed) ancestor,
  // which would make `fixed` relative to it. z-[60] clears the phone nav.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/50 animate-fade-in"
      onClick={() => !busy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`bg-white w-full ${wide ? "sm:max-w-2xl" : "sm:max-w-lg"} sm:mx-4 rounded-t-lg sm:rounded-lg shadow-xl max-h-[92vh] flex flex-col overflow-hidden`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-3 border-b border-ink-border">
          <h3 className="font-mono text-sm font-medium text-ink-black">{title}</h3>
          {subtitle && <p className="text-xs text-ink-muted mt-0.5 truncate">{subtitle}</p>}
        </div>
        <div className="px-5 py-4 overflow-y-auto flex-1">{children}</div>
        <div className="px-5 py-3 border-t border-ink-border flex items-center justify-end gap-2 flex-wrap">{footer}</div>
      </div>
    </div>,
    document.body
  );
}

// ─── Add invoices ─────────────────────────────────────────────────────────

interface AddRow {
  key: string;
  invoiceNo: string;
  customerName: string;
  nop: string;
}

function AddInvoices({ trip, onClose, onDone }: { trip: EditableTrip; onClose: () => void; onDone: (msg: string) => void }) {
  const [rows, setRows] = useState<AddRow[] | null>(null);
  const [picking, setPicking] = useState(true);
  // What was picked, so "Back to invoices" reopens the picker with it.
  const [picks, setPicks] = useState<PickedInvoice[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Where each invoice will land: the same placement and numbering the
  // server applies.
  const numbers = useMemo(() => {
    if (!rows) return new Map<string, number>();
    const unlocked = trip.stops.filter((s) => !isStopLocked(s));
    const fresh = rows.map((r) => ({ ref: `new:${r.key}`, customerName: r.customerName }));
    const order = placeNewStops(unlocked, fresh, companyKey);
    const planned = planStopNumbers(
      [...trip.stops, ...rows.map((r) => ({ id: `new:${r.key}`, stopNumber: 0, invoiceNumber: r.invoiceNo, status: "PENDING" }))],
      order
    );
    return planned ?? new Map<string, number>();
  }, [rows, trip.stops]);

  if (picking || !rows) {
    return (
      <InvoicePickerDialog
        title={`Add invoices to ${trip.driverName}'s run`}
        subtitle={`${trip.sourceFilename} · each goes after that customer's stop, else at the end`}
        initial={picks}
        onCancel={() => (rows ? setPicking(false) : onClose())}
        onConfirm={(picked: PickedInvoice[]) => {
          setPicking(false);
          // A customer or NOP already typed for an invoice picked again stays.
          const typed = new Map((rows ?? []).map((r) => [r.key, r]));
          setPicks(picked);
          setRows(
            picked.map((p) => ({
              key: p.key,
              invoiceNo: p.invoiceNo,
              customerName: (p.customerName ?? "").trim(),
              nop: "",
              ...(typed.get(p.key) ? { customerName: typed.get(p.key)!.customerName, nop: typed.get(p.key)!.nop } : {}),
            }))
          );
        }}
      />
    );
  }

  const missingCustomer = rows.some((r) => !r.customerName.trim());
  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/trip-sheet/live/${encodeURIComponent(trip.id)}/deliveries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoices: rows.map((r) => ({ invoiceNo: r.invoiceNo, customerName: r.customerName, nop: r.nop })),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Could not add the invoices."));
        return;
      }
      const added = (data?.added ?? []) as { invoiceNo: string; stopNumber: number }[];
      onDone(
        added.length === 1
          ? `${added[0].invoiceNo} added as stop ${added[0].stopNumber}. ${trip.driverName}'s phone shows the change.`
          : `${added.length} invoices added. ${trip.driverName}'s phone shows the change.`
      );
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={`Add to ${trip.driverName}'s run`}
      subtitle={trip.sourceFilename}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button
            type="button"
            className="act"
            onClick={() => {
              setPicks(picks.filter((p) => rows.some((r) => r.key === p.key)));
              setPicking(true);
            }}
            disabled={saving}
          >
            Back to invoices
          </button>
          <button type="button" className="act act-primary" onClick={submit} disabled={saving || missingCustomer || rows.length === 0}>
            {saving ? "Adding…" : `Add ${rows.length} to the run`}
          </button>
        </>
      }
    >
      <p className="text-xs text-ink-muted mb-3">
        Checked as a deploy is: the PDF must be in the invoice folder, and an invoice already out on a run cannot go on another.
      </p>
      <div className="space-y-3">
        {rows.map((r, i) => (
          <div key={r.key} className="border border-ink-border rounded p-3">
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <DocChip kind="INV" number={r.invoiceNo} tone="idle" />
              <StatusBadge tone="green">Stop {numbers.get(`new:${r.key}`) ?? "?"}</StatusBadge>
              <button
                type="button"
                className="act act-danger ml-auto"
                onClick={() => setRows(rows.filter((x) => x.key !== r.key))}
                disabled={saving}
              >
                Remove
              </button>
            </div>
            <div className="grid grid-cols-[1fr_5rem] gap-2">
              <label className="block">
                <span className="block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1">Customer</span>
                <input
                  className={`${INPUT_CLASS} ${!r.customerName.trim() ? "!border-[color:var(--tone-amber-fg)]" : ""}`}
                  value={r.customerName}
                  maxLength={EDIT_CUSTOMER_MAX}
                  placeholder="Who it is delivered to"
                  onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, customerName: e.target.value } : x)))}
                />
              </label>
              <label className="block">
                <span className="block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1">NOP</span>
                <input
                  className={INPUT_CLASS}
                  inputMode="numeric"
                  value={r.nop}
                  placeholder="0"
                  onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, nop: e.target.value.replace(/\D/g, "").slice(0, 4) } : x)))}
                />
              </label>
            </div>
          </div>
        ))}
      </div>
      {error && <p className="mt-3 text-xs text-ink-red">{error}</p>}
    </Dialog>
  );
}

// ─── Add a collection (session 9b) ─────────────────────────────────────────

/**
 * The trip builder's collection card, on a live run. Against an invoice the
 * picker chooses it (any registered invoice — "No proof of delivery" is a
 * warning) and its lines are booked within what is left; custom is typed.
 * It joins the customer's stop still to do, else a new stop at the end —
 * shown before it is sent, by the rules the server applies.
 */
function AddCollection({ trip, onClose, onDone }: { trip: EditableTrip; onClose: () => void; onDone: (msg: string) => void }) {
  const [mode, setMode] = useState<"choose" | "pick" | "form">("choose");
  const [customerName, setCustomerName] = useState("");
  const [collection, setCollection] = useState<LocalCollection | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blank = (patch: Partial<LocalCollection>): LocalCollection => ({
    uid: "live-collection",
    collectionNo: null,
    invoiceNo: null,
    invoiceKey: null,
    recordId: null,
    kind: "CREDIT_RETURN",
    reason: null,
    reasonNote: "",
    notes: "",
    nop: 0,
    lines: [],
    proofOfDelivery: null,
    linesStatus: null,
    ...patch,
  });

  // An invoice already being collected on this run (by its number as
  // written): the server checks the normalized number too.
  const pendingAgainst = useMemo(
    () =>
      new Set(
        trip.stops.flatMap((s) =>
          (s.collections ?? [])
            .filter((c) => c.status === "PENDING" && c.originalInvoiceNo)
            .map((c) => c.originalInvoiceNo!.trim().toUpperCase())
        )
      ),
    [trip.stops]
  );

  // Where it will land: the same rule the server applies.
  const placement = useMemo(() => {
    if (!customerName.trim()) return null;
    const join = stopForCollection(trip.stops, customerName, companyKey);
    if (join) return { joins: true, stopNumber: join.stopNumber, customerName: join.customerName };
    const order = placeNewStops(
      trip.stops.filter((s) => !isStopLocked(s)),
      [{ ref: "new", customerName }],
      companyKey
    );
    const numbers = planStopNumbers([...trip.stops, { id: "new", stopNumber: 0, invoiceNumber: "", status: "PENDING" }], order);
    return { joins: false, stopNumber: numbers?.get("new") ?? null, customerName };
  }, [customerName, trip.stops]);

  const customers = useMemo(
    () => [...new Set(trip.stops.filter((s) => !isStopLocked(s)).map((s) => s.customerName).filter(Boolean))],
    [trip.stops]
  );

  if (mode === "pick") {
    return (
      <InvoicePickerDialog
        title={`Collect against an invoice — ${trip.driverName}'s run`}
        subtitle="Pick the invoice the goods go back against. It joins that customer's stop still to do, else a new stop at the end."
        confirmLabel={() => "Collect against it"}
        purpose="collect"
        single
        disabledReason={(row) => (pendingAgainst.has(row.invoiceNo.trim().toUpperCase()) ? "Already being collected on this run" : null)}
        onCancel={() => setMode(collection ? "form" : "choose")}
        onConfirm={(picked: PickedInvoice[]) => {
          const p = picked[0];
          if (!p) return;
          setCollection(
            blank({ invoiceNo: p.invoiceNo, invoiceKey: p.key, recordId: p.recordId, proofOfDelivery: p.proofOfDelivery })
          );
          setCustomerName((p.customerName ?? "").trim());
          setError(null);
          setMode("form");
        }}
      />
    );
  }

  if (mode === "choose" || !collection) {
    return (
      <Dialog
        title={`Add a collection to ${trip.driverName}'s run`}
        subtitle={trip.sourceFilename}
        onClose={onClose}
        footer={
          <button type="button" className="act" onClick={onClose}>
            Cancel
          </button>
        }
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            className="text-left border border-ink-border rounded p-3 hover:border-ink-green hover:bg-ink-surface/40 transition-colors"
            onClick={() => setMode("pick")}
          >
            <span className="block text-sm font-medium text-ink-black">Against an invoice</span>
            <span className="block text-xs text-ink-muted mt-1">A credit return, booked from the invoice&apos;s own lines.</span>
          </button>
          <button
            type="button"
            className="text-left border border-ink-border rounded p-3 hover:border-ink-green hover:bg-ink-surface/40 transition-colors"
            onClick={() => {
              setCollection(blank({ lines: [{ uid: nextLineUid(), itemCode: null, shortName: null, description: "", qty: "1", uom: null }] }));
              setMode("form");
            }}
          >
            <span className="block text-sm font-medium text-ink-black">Custom collection</span>
            <span className="block text-xs text-ink-muted mt-1">Crates, a parcel, documents — typed items, no invoice.</span>
          </button>
        </div>
      </Dialog>
    );
  }

  const input = collectionToInput(collection);
  const issues = [
    ...(customerName.trim() ? [] : ["Give the collection a customer."]),
    ...collectionIssues(input, collection.invoiceNo ? `The collection against ${collection.invoiceNo}` : "The collection").map((i) => i.text),
  ];

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/trip-sheet/live/${encodeURIComponent(trip.id)}/collections`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerName: customerName.trim(), collection: input }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Could not add the collection."));
        return;
      }
      const added = data?.added as { collectionNo: string; stopNumber: number; newStop: boolean } | undefined;
      onDone(
        added
          ? `Collection ${added.collectionNo} added ${added.newStop ? "as" : "to"} stop ${added.stopNumber}. ${trip.driverName}'s phone shows the change.`
          : "Collection added."
      );
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={`Add a collection to ${trip.driverName}'s run`}
      subtitle={trip.sourceFilename}
      onClose={onClose}
      busy={saving}
      wide
      footer={
        <>
          <button
            type="button"
            className="act"
            onClick={() => {
              setError(null);
              setMode(collection.invoiceNo ? "pick" : "choose");
            }}
            disabled={saving}
          >
            {collection.invoiceNo ? "Back to invoices" : "Back"}
          </button>
          <button type="button" className="act act-primary" onClick={submit} disabled={saving || issues.length > 0}>
            {saving ? "Adding…" : "Add to the run"}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block">
          <span className="block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1">Customer</span>
          <input
            className={`${INPUT_CLASS} ${!customerName.trim() ? "!border-[color:var(--tone-amber-fg)]" : ""}`}
            value={customerName}
            maxLength={EDIT_CUSTOMER_MAX}
            list={`live-collection-customers-${trip.id}`}
            placeholder="Who the goods are collected from"
            onChange={(e) => setCustomerName(e.target.value)}
            disabled={saving}
          />
          <datalist id={`live-collection-customers-${trip.id}`}>
            {customers.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>
        {placement && (
          <p className="text-xs text-ink-muted flex items-center gap-2 flex-wrap">
            <StatusBadge tone={placement.joins ? "green" : "amber"}>
              {placement.joins ? `Stop ${placement.stopNumber}` : `New stop ${placement.stopNumber ?? ""}`}
            </StatusBadge>
            {placement.joins
              ? `Joins the visit to ${placement.customerName} still to do.`
              : "No stop for this customer is still to do, so it goes at the end of the run."}
          </p>
        )}
        <CollectionCard
          collectableUrl={`/api/trip-sheet/live/${encodeURIComponent(trip.id)}/collectable`}
          value={collection}
          onChange={setCollection}
        />
        {issues.length > 0 && (
          <ul className="text-xs text-ink-muted space-y-0.5">
            {issues.map((t) => (
              <li key={t}>· {t}</li>
            ))}
          </ul>
        )}
        {error && <p className="text-xs text-ink-red">{error}</p>}
      </div>
    </Dialog>
  );
}

// ─── Reorder ──────────────────────────────────────────────────────────────

function ReorderStops({ trip, onClose, onDone }: { trip: EditableTrip; onClose: () => void; onDone: (msg: string) => void }) {
  const initial = useMemo(
    () => [...trip.stops].filter((s) => !isStopLocked(s)).sort((a, b) => a.stopNumber - b.stopNumber),
    [trip.stops]
  );
  const [order, setOrder] = useState(initial.map((s) => s.id));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(trip.stops.map((s) => [s.id, s]));
  const numbers = planStopNumbers(trip.stops, order) ?? new Map<string, number>();
  const lockedCount = trip.stops.length - initial.length;
  const changed = order.some((id, i) => id !== initial[i]?.id);

  const move = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/trip-sheet/live/${encodeURIComponent(trip.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reorder", order }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Could not save the order."));
        return;
      }
      onDone(data?.changed ? `New stop order saved. ${trip.driverName}'s phone shows the change.` : "The order was already like this.");
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={`Reorder ${trip.driverName}'s stops`}
      subtitle={
        lockedCount > 0
          ? `${lockedCount} done stop${lockedCount !== 1 ? "s keep their numbers" : " keeps its number"} · ${trip.sourceFilename}`
          : trip.sourceFilename
      }
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="act" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="button" className="act act-primary" onClick={submit} disabled={saving || !changed}>
            {saving ? "Saving…" : "Save order"}
          </button>
        </>
      }
    >
      <ol className="space-y-1.5">
        {order.map((id, i) => {
          const s = byId.get(id);
          if (!s) return null;
          return (
            <li key={id} className="flex items-center gap-2 border border-ink-border rounded px-2 py-1.5">
              <span className="w-6 h-6 shrink-0 rounded bg-ink-surface flex items-center justify-center font-mono text-xs text-ink-muted">
                {numbers.get(id) ?? s.stopNumber}
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-sm text-ink-black truncate">{s.customerName}</span>
                <span className="block text-[11px] font-mono text-ink-muted truncate">
                  {s.invoiceNumber || "Collection only"}
                  {s.status === "IN_PROGRESS" ? " · active" : ""}
                </span>
              </span>
              <button type="button" className={ICON_BUTTON} onClick={() => move(i, -1)} disabled={i === 0 || saving} aria-label="Move up">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="18 15 12 9 6 15" />
                </svg>
              </button>
              <button
                type="button"
                className={ICON_BUTTON}
                onClick={() => move(i, 1)}
                disabled={i === order.length - 1 || saving}
                aria-label="Move down"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
            </li>
          );
        })}
      </ol>
      {error && <p className="mt-3 text-xs text-ink-red">{error}</p>}
    </Dialog>
  );
}

// ─── Vehicle ──────────────────────────────────────────────────────────────

interface VehicleOption {
  id: string;
  registration: string;
  make: string | null;
  model: string | null;
  type: string | null;
  isActive: boolean;
}

function ChangeVehicle({ trip, onClose, onDone }: { trip: EditableTrip; onClose: () => void; onDone: (msg: string) => void }) {
  const [vehicles, setVehicles] = useState<VehicleOption[] | null>(null);
  const [vehicleId, setVehicleId] = useState(trip.vehicleId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/vehicles")
      .then((r) => r.json())
      .then((d) => live && setVehicles(((d?.vehicles ?? []) as VehicleOption[]).filter((v) => v.isActive || v.id === trip.vehicleId)))
      .catch(() => live && setError("Could not load the vehicles."));
    return () => {
      live = false;
    };
  }, [trip.vehicleId]);

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/trip-sheet/live/${encodeURIComponent(trip.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "vehicle", vehicleId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Could not change the vehicle."));
        return;
      }
      onDone(data?.changed ? `Vehicle is now ${data.regNo}.` : "That is already the run's vehicle.");
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={`Vehicle for ${trip.driverName}'s run`}
      subtitle={`Now: ${trip.regNo || "none"} · ${trip.sourceFilename}`}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="act" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="act act-primary"
            onClick={submit}
            disabled={saving || !vehicleId || vehicleId === trip.vehicleId}
          >
            {saving ? "Saving…" : "Change vehicle"}
          </button>
        </>
      }
    >
      {vehicles === null && !error && <p className="text-xs text-ink-muted">Loading vehicles…</p>}
      {vehicles && vehicles.length === 0 && (
        <p className="text-xs text-ink-amber">No active vehicles. Add one on Drivers → Vehicles.</p>
      )}
      {vehicles && vehicles.length > 0 && (
        <select className={INPUT_CLASS} value={vehicleId} onChange={(e) => setVehicleId(e.target.value)} disabled={saving}>
          <option value="">Choose a vehicle…</option>
          {vehicles.map((v) => (
            <option key={v.id} value={v.id} disabled={!v.isActive}>
              {[v.registration, [v.make, v.model].filter(Boolean).join(" "), v.type].filter(Boolean).join(" · ")}
              {!v.isActive ? " (deactivated)" : ""}
            </option>
          ))}
        </select>
      )}
      {error && <p className="mt-3 text-xs text-ink-red">{error}</p>}
    </Dialog>
  );
}

// ─── The toolbar ──────────────────────────────────────────────────────────

export default function LiveTripEdit({ trip, onChanged }: { trip: EditableTrip; onChanged: () => void }) {
  const [open, setOpen] = useState<"add" | "collect" | "reorder" | "vehicle" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showEdits, setShowEdits] = useState(false);
  const toDo = trip.stops.filter((s) => !isStopLocked(s)).length;
  const edits = trip.officeEdits ?? [];

  const done = (msg: string) => {
    setOpen(null);
    setNotice(msg);
    onChanged();
  };

  return (
    <div className="px-3 sm:px-4 py-2.5 bg-ink-surface/30" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[11px] font-mono text-ink-muted uppercase tracking-wide mr-1">Edit run</span>
        <button type="button" className="act" onClick={() => setOpen("add")} title="Put more invoices on this run">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          Add invoices
        </button>
        <button type="button" className="act" onClick={() => setOpen("collect")} title="Collect goods from a customer on this run">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="9 14 4 9 9 4" />
            <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
          </svg>
          Add collection
        </button>
        <button
          type="button"
          className="act"
          onClick={() => setOpen("reorder")}
          disabled={toDo < 2}
          title={toDo < 2 ? "Fewer than two stops left to do" : "Change the order of the stops still to do"}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="7 15 12 20 17 15" />
            <polyline points="7 9 12 4 17 9" />
          </svg>
          Reorder stops
        </button>
        <button type="button" className="act" onClick={() => setOpen("vehicle")} title="Change the vehicle on this run">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="1" y="7" width="15" height="10" rx="1" />
            <path d="M16 10h4l3 3v4h-7" />
            <circle cx="5.5" cy="18.5" r="1.5" />
            <circle cx="18.5" cy="18.5" r="1.5" />
          </svg>
          Change vehicle
        </button>
        <span className="flex items-center gap-2 flex-wrap ml-auto">
          <TripSheetOutputs id={trip.id} />
        </span>
        {edits.length > 0 && (
          <button
            type="button"
            className="act"
            onClick={() => setShowEdits(!showEdits)}
            aria-expanded={showEdits}
          >
            {edits.length} change{edits.length !== 1 ? "s" : ""} sent to the driver {showEdits ? "▴" : "▾"}
          </button>
        )}
      </div>
      {notice && (
        <p className="mt-2 text-xs text-ink-green flex items-center gap-2">
          {notice}
          <button type="button" className="act act-icon" onClick={() => setNotice(null)} aria-label="Dismiss">
            <CloseIcon />
          </button>
        </p>
      )}
      {showEdits && edits.length > 0 && (
        <ul className="mt-2 space-y-1">
          {[...edits].reverse().map((e, i) => (
            <li key={`${e.at}-${i}`} className="text-xs text-ink-black flex gap-2">
              <span className="font-mono text-ink-muted shrink-0">{formatWhen(e.at)}</span>
              <span className="min-w-0">{e.text}</span>
            </li>
          ))}
        </ul>
      )}

      {open === "add" && <AddInvoices trip={trip} onClose={() => setOpen(null)} onDone={done} />}
      {open === "collect" && <AddCollection trip={trip} onClose={() => setOpen(null)} onDone={done} />}
      {open === "reorder" && <ReorderStops trip={trip} onClose={() => setOpen(null)} onDone={done} />}
      {open === "vehicle" && <ChangeVehicle trip={trip} onClose={() => setOpen(null)} onDone={done} />}
    </div>
  );
}
