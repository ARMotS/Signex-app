"use client";

/**
 * New courier dispatch: a courier trip sheet built here, for invoices that
 * leave with a courier without a Trip application export. Pick the invoices,
 * give each its customer, waybill and parcels, choose the courier company —
 * then Create opens the sheet with Collect & Sign, where the courier driver
 * signs as for an imported sheet. See lib/courier-dispatch.ts.
 *
 * Full screen on a phone, a dialog on a PC; portalled to <body> (a dialog
 * inside a transformed ancestor is clipped by it).
 */

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import InvoicePickerDialog, { type PickedInvoice } from "@/components/admin/InvoicePicker";
import InvoiceReviewPanel from "@/components/admin/InvoiceReviewPanel";
import { DocChip } from "@/components/ui/Chips";
import { CloseIcon, PlusIcon } from "@/components/ui/ActIcons";
import {
  DISPATCH_LIMITS,
  dispatchCustomers,
  dispatchTotals,
  readDispatchInput,
  type DispatchProblem,
} from "@/lib/courier-dispatch-input";
import { companyKey } from "@/lib/courier-sheet";
import { formatSheetDate } from "./CourierStatusBadge";

interface Row {
  picked: PickedInvoice;
  customerName: string;
  waybillNo: string;
  /** As typed. */
  parcels: string;
}

interface Company {
  id: string;
  name: string;
  isActive: boolean;
}

const field =
  "w-full px-2.5 py-1.5 text-sm bg-white border border-ink-border rounded focus:outline-none focus:border-ink-green disabled:bg-ink-surface disabled:text-ink-muted";
const label = "block text-[11px] font-mono uppercase tracking-wide text-ink-muted mb-1";

export default function NewCourierDispatch({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [fill, setFill] = useState({ customerName: "", waybillNo: "" });

  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [companyError, setCompanyError] = useState<string | null>(null);
  const [courierCompanyId, setCourierCompanyId] = useState("");
  const [adding, setAdding] = useState(false);
  const [newCompany, setNewCompany] = useState({ name: "", phone: "" });
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  /** Deactivated companies: quick-adding one's name offers to reactivate it. */
  const [inactive, setInactive] = useState<Company[]>([]);
  const [reactivate, setReactivate] = useState<Company | null>(null);
  /** Close asked for with rows typed in: confirm before they are thrown away. */
  const [discarding, setDiscarding] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Invoices the server refused, by invoice number, with why. */
  const [refused, setRefused] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    fetch("/api/courier-companies")
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        const all = data.courierCompanies as Company[];
        const active = all.filter((c) => c.isActive);
        setCompanies(active);
        setInactive(all.filter((c) => !c.isActive));
        if (active.length === 1) setCourierCompanyId(active[0].id);
        if (active.length === 0) setAdding(true);
      })
      .catch(() => setCompanyError("Could not load the courier companies"));
  }, []);

  // Closing throws away every row: with any typed in, ask first.
  const requestClose = () => {
    if (busy) return;
    if (rows.length > 0) setDiscarding(true);
    else onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy || picking) return;
      if (discarding) return setDiscarding(false);
      // Escape inside a field (a waybill, the quick-add form, the invoice
      // review panel's inputs) is not a request to close the dispatch.
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input, textarea, select, [contenteditable='true']") || t.isContentEditable)) return;
      if (rows.length > 0) setDiscarding(true);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, picking, discarding, rows.length, onClose]);

  const keyByInvoice = useMemo(() => new Map(rows.map((r) => [r.picked.invoiceNo, r.picked.key])), [rows]);
  const body = {
    courierCompanyId,
    lines: rows.map((r) => ({
      invoiceNo: r.picked.invoiceNo,
      customerName: r.customerName,
      waybillNo: r.waybillNo,
      parcels: r.parcels,
    })),
  };
  const { input, problems } = readDispatchInput(body, (n) => keyByInvoice.get(n) ?? "");
  const customers = dispatchCustomers(input.lines.filter((l) => l.customerName));
  const totals = dispatchTotals(input.lines);
  const problemsOf = (i: number) => problems.filter((p) => p.line === i);

  const addPicked = (picked: PickedInvoice[]) => {
    setRows((now) => {
      const have = new Set(now.map((r) => r.picked.key));
      const fresh = picked
        .filter((p) => !have.has(p.key))
        .map((p) => ({ picked: p, customerName: p.customerName ?? "", waybillNo: "", parcels: "" }));
      return [...now, ...fresh];
    });
    setRefused(new Map());
    setError(null);
  };

  const update = (key: string, patch: Partial<Row>) =>
    setRows((now) => now.map((r) => (r.picked.key === key ? { ...r, ...patch } : r)));

  const applyFill = () => {
    setRows((now) =>
      now.map((r) => ({
        ...r,
        ...(fill.customerName.trim() ? { customerName: fill.customerName.trim() } : {}),
        ...(fill.waybillNo.trim() ? { waybillNo: fill.waybillNo.trim() } : {}),
      }))
    );
    setFill({ customerName: "", waybillNo: "" });
  };

  const addCompany = async () => {
    setAddBusy(true);
    setAddError(null);
    setReactivate(null);
    try {
      const res = await fetch("/api/courier-companies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newCompany.name, phone: newCompany.phone }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Already in the list (spelled another way, or added from another tab
        // a moment ago): choose that one rather than refuse.
        const existing = data.code === "DUPLICATE" && companies?.find((c) => companyKey(c.name) === companyKey(newCompany.name));
        if (existing) {
          setCourierCompanyId(existing.id);
          setAdding(false);
          setNewCompany({ name: "", phone: "" });
          return;
        }
        // A deactivated company of that name: offer to bring it back.
        const dormant = data.code === "DUPLICATE" && inactive.find((c) => companyKey(c.name) === companyKey(newCompany.name));
        if (dormant) {
          setReactivate(dormant);
          setAddError(`${dormant.name} is in your courier companies but deactivated.`);
          return;
        }
        setAddError(data.error || "Could not add the courier company");
        return;
      }
      const c = data.courierCompany as Company;
      setCompanies((now) => [...(now ?? []), c].sort((a, b) => a.name.localeCompare(b.name)));
      setCourierCompanyId(c.id);
      setAdding(false);
      setNewCompany({ name: "", phone: "" });
    } catch {
      setAddError("Failed to connect to server");
    } finally {
      setAddBusy(false);
    }
  };

  const reactivateCompany = async (c: Company) => {
    setAddBusy(true);
    try {
      const res = await fetch(`/api/courier-companies/${encodeURIComponent(c.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAddError(data.error || `Could not reactivate ${c.name}`);
        return;
      }
      const back = { ...c, isActive: true };
      setInactive((now) => now.filter((x) => x.id !== c.id));
      setCompanies((now) => [...(now ?? []), back].sort((a, b) => a.name.localeCompare(b.name)));
      setCourierCompanyId(c.id);
      setReactivate(null);
      setAddError(null);
      setAdding(false);
      setNewCompany({ name: "", phone: "" });
    } catch {
      setAddError("Failed to connect to server");
    } finally {
      setAddBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    setRefused(new Map());
    try {
      const res = await fetch("/api/courier/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "The dispatch could not be created");
        const why = new Map<string, string>();
        for (const t of (data.invoices ?? []) as { invoiceNo: string; stateLabel: string }[]) why.set(t.invoiceNo, t.stateLabel);
        for (const i of (data.issues ?? []) as { invoiceNo?: string; message: string }[]) if (i.invoiceNo) why.set(i.invoiceNo, i.message);
        setRefused(why);
        return;
      }
      onCreated(data.id);
    } catch {
      setError("Failed to connect to server");
    } finally {
      setBusy(false);
    }
  };

  const firstProblem: DispatchProblem | undefined = problems[0];

  return createPortal(
    <div className="fixed inset-0 z-50 flex bg-black/50 animate-fade-in md:items-center md:justify-center md:p-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="New courier dispatch"
        className="bg-white w-full h-full flex flex-col overflow-hidden shadow-xl md:h-auto md:max-h-[94vh] md:max-w-4xl md:rounded-lg"
      >
        <div className="flex items-center gap-3 px-4 sm:px-6 py-4 border-b border-ink-border">
          <div className="flex-1 min-w-0">
            <h3 className="font-mono text-sm font-medium text-ink-black">New courier dispatch</h3>
            <p className="text-xs text-ink-muted mt-0.5">
              Invoices handed to a courier at the office. The courier driver signs for them next.
            </p>
          </div>
          <button type="button" className="act act-icon" onClick={requestClose} disabled={busy} aria-label="Close">
            <CloseIcon />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-6">
          {/* The courier company */}
          <section>
            <h4 className="text-sm font-medium text-ink-black mb-2">Courier company</h4>
            {companyError && <p className="text-sm text-ink-red">{companyError}</p>}
            {companies === null && !companyError && <p className="text-sm text-ink-muted">Loading…</p>}
            {companies !== null && (
              <div className="flex flex-wrap items-center gap-2">
                {companies.length > 0 && (
                  <select
                    value={courierCompanyId}
                    onChange={(e) => setCourierCompanyId(e.target.value)}
                    aria-label="Courier company"
                    className={`${field} sm:w-72`}
                  >
                    <option value="">Choose…</option>
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
                {!adding && (
                  <button type="button" className="act" onClick={() => setAdding(true)}>
                    <PlusIcon />
                    New courier company
                  </button>
                )}
              </div>
            )}
            {adding && (
              <div className="mt-3 p-3 rounded border border-ink-border bg-ink-surface/40 space-y-2">
                {companies?.length === 0 && (
                  <p className="text-xs text-ink-muted">
                    No courier companies yet. Add the one collecting today — it is kept under Contacts → Courier companies.
                  </p>
                )}
                <div className="grid gap-2 sm:grid-cols-[1fr_12rem_auto] items-end">
                  <label className="block">
                    <span className={label}>Name</span>
                    <input
                      className={field}
                      value={newCompany.name}
                      onChange={(e) => {
                        setNewCompany({ ...newCompany, name: e.target.value });
                        setReactivate(null);
                        setAddError(null);
                      }}
                      placeholder="e.g. The Courier Guy"
                      maxLength={120}
                    />
                  </label>
                  <label className="block">
                    <span className={label}>Phone (optional)</span>
                    <input
                      className={field}
                      value={newCompany.phone}
                      onChange={(e) => setNewCompany({ ...newCompany, phone: e.target.value })}
                      maxLength={40}
                    />
                  </label>
                  <div className="flex gap-2">
                    <button type="button" className="act act-primary" disabled={addBusy || !newCompany.name.trim()} onClick={addCompany}>
                      {addBusy ? "Adding…" : "Add"}
                    </button>
                    {(companies?.length ?? 0) > 0 && (
                      <button type="button" className="act" disabled={addBusy} onClick={() => setAdding(false)}>
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
                {addError && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs text-ink-red">{addError}</p>
                    {reactivate && (
                      <button type="button" className="act" disabled={addBusy} onClick={() => reactivateCompany(reactivate)}>
                        Reactivate and use it
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* The invoices */}
          <section>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <h4 className="text-sm font-medium text-ink-black flex-1">
                Invoices{rows.length > 0 ? ` (${rows.length})` : ""}
              </h4>
              <button
                type="button"
                className={rows.length ? "act" : "act act-primary"}
                disabled={busy || rows.length >= DISPATCH_LIMITS.invoices}
                onClick={() => setPicking(true)}
              >
                <PlusIcon />
                Add invoices
              </button>
            </div>

            {rows.length === 0 ? (
              <p className="text-sm text-ink-muted py-6 text-center border border-dashed border-ink-border rounded">
                Add the invoices going with the courier. Only invoices not already on a run, a draft or another courier
                sheet can be picked.
              </p>
            ) : (
              <>
                {rows.length > 1 && (
                  <div className="mb-3 p-3 rounded border border-ink-border bg-ink-surface/40">
                    <p className="text-xs text-ink-muted mb-2">Fill every row — what you type here replaces each row&apos;s value.</p>
                    <div className="grid gap-2 sm:grid-cols-[1fr_12rem_auto] items-end">
                      <label className="block">
                        <span className={label}>Customer</span>
                        <input className={field} value={fill.customerName} onChange={(e) => setFill({ ...fill, customerName: e.target.value })} />
                      </label>
                      <label className="block">
                        <span className={label}>Waybill</span>
                        <input
                          className={`${field} font-mono uppercase`}
                          value={fill.waybillNo}
                          onChange={(e) => setFill({ ...fill, waybillNo: e.target.value })}
                        />
                      </label>
                      <button
                        type="button"
                        className="act"
                        disabled={!fill.customerName.trim() && !fill.waybillNo.trim()}
                        onClick={applyFill}
                      >
                        Apply to every row
                      </button>
                    </div>
                  </div>
                )}

                <ul className="divide-y divide-ink-border border border-ink-border rounded">
                  {rows.map((r, i) => {
                    const mine = problemsOf(i);
                    const bad = (f: DispatchProblem["field"]) => mine.some((p) => p.field === f);
                    const why = refused.get(r.picked.invoiceNo);
                    const reviewing = checking === r.picked.key;
                    return (
                      <li key={r.picked.key} className={`px-3 py-3 ${why ? "bg-ink-red-dim" : ""}`}>
                        <div className="grid gap-2 md:grid-cols-[10rem_1fr_10rem_5rem_auto] md:items-end">
                          <div className="min-w-0">
                            <DocChip kind="INV" number={r.picked.invoiceNo} />
                            <p className="text-xs text-ink-muted mt-1">
                              {r.picked.invoiceDate ? formatSheetDate(r.picked.invoiceDate) : "Date not read"}
                            </p>
                          </div>
                          <label className="block">
                            <span className={label}>Customer</span>
                            <input
                              className={`${field} ${bad("customerName") && r.customerName ? "border-ink-red" : ""}`}
                              value={r.customerName}
                              onChange={(e) => update(r.picked.key, { customerName: e.target.value })}
                              maxLength={DISPATCH_LIMITS.customerName}
                              aria-label={`Customer for ${r.picked.invoiceNo}`}
                            />
                          </label>
                          <label className="block">
                            <span className={label}>Waybill</span>
                            <input
                              className={`${field} font-mono uppercase`}
                              value={r.waybillNo}
                              onChange={(e) => update(r.picked.key, { waybillNo: e.target.value })}
                              maxLength={DISPATCH_LIMITS.waybillNo}
                              aria-label={`Waybill for ${r.picked.invoiceNo}`}
                            />
                          </label>
                          <label className="block">
                            <span className={label}>Parcels</span>
                            <input
                              className={`${field} ${bad("parcels") ? "border-ink-red" : ""}`}
                              inputMode="numeric"
                              value={r.parcels}
                              onChange={(e) => update(r.picked.key, { parcels: e.target.value.replace(/[^\d]/g, "").slice(0, 3) })}
                              aria-label={`Parcels for ${r.picked.invoiceNo}`}
                            />
                          </label>
                          <div className="flex gap-2 md:justify-end">
                            {r.picked.recordId && (
                              <button type="button" className="act" aria-expanded={reviewing} onClick={() => setChecking(reviewing ? null : r.picked.key)}>
                                {reviewing ? "Close" : "Check invoice"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="act act-icon hover:!text-ink-red"
                              aria-label={`Remove ${r.picked.invoiceNo}`}
                              title="Remove"
                              onClick={() => {
                                setRows((now) => now.filter((x) => x.picked.key !== r.picked.key));
                                if (reviewing) setChecking(null);
                              }}
                            >
                              <CloseIcon />
                            </button>
                          </div>
                        </div>
                        {why && <p className="text-xs text-ink-red mt-2">{why}</p>}
                        {reviewing && r.picked.recordId && (
                          <div className="mt-3">
                            <InvoiceReviewPanel invoiceId={r.picked.recordId} />
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <p className="text-xs text-ink-muted mt-2">
                  A blank parcel count means it is packed with another invoice&apos;s parcels.
                </p>
              </>
            )}
          </section>
        </div>

        <div className="border-t border-ink-border bg-ink-surface/50 px-4 sm:px-6 py-3 space-y-2">
          {rows.length > 0 && (
            <p className="text-xs font-mono text-ink-muted">
              {rows.length} invoice{rows.length === 1 ? "" : "s"} · {customers.length} customer{customers.length === 1 ? "" : "s"} ·{" "}
              {totals.parcels ?? 0} parcel{totals.parcels === 1 ? "" : "s"} · {totals.waybills.length} waybill
              {totals.waybills.length === 1 ? "" : "s"}
            </p>
          )}
          {error ? (
            <p className="text-sm text-ink-red">{error}</p>
          ) : (
            firstProblem && rows.length > 0 && <p className="text-xs" style={{ color: "var(--tone-amber-fg)" }}>{firstProblem.message}</p>
          )}
          {discarding ? (
            <div role="alertdialog" aria-label="Discard this dispatch?" className="flex flex-wrap items-center justify-end gap-2">
              <p className="text-sm text-ink-black flex-1 min-w-[12rem]">
                Discard this dispatch? The {rows.length} invoice{rows.length === 1 ? "" : "s"} and what you typed are lost.
              </p>
              <button type="button" className="act" onClick={() => setDiscarding(false)} autoFocus>
                Keep editing
              </button>
              <button type="button" className="act act-danger" onClick={onClose}>
                Discard
              </button>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <button type="button" className="act" onClick={requestClose} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="act act-primary" disabled={busy || problems.length > 0} onClick={create}>
                {busy ? "Creating…" : "Create & collect"}
              </button>
            </div>
          )}
        </div>
      </div>

      {picking && (
        <InvoicePickerDialog
          title="Add invoices"
          subtitle="Invoices going with the courier. Several customers may share one dispatch; each is emailed only its own."
          suggestSameCustomer
          disabledReason={(row) => (rows.some((r) => r.picked.key === row.key) ? "Already on this dispatch" : null)}
          onCancel={() => setPicking(false)}
          onConfirm={(picked) => {
            addPicked(picked);
            setPicking(false);
          }}
        />
      )}
    </div>,
    document.body
  );
}
