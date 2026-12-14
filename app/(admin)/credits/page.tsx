"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import SignaturePad, { type SignaturePadHandle } from "@/components/SignaturePad";
import { DocChip, StatusBadge as Badge, collectionKind, collectionTone, creditNoteTone } from "@/components/ui/Chips";
import RecordFilterBar, { Highlight, type FilterBarConfig } from "@/components/admin/RecordFilterBar";
import { usePagedRecords, useRecordFilters } from "@/hooks/useRecordFilters";
import Pager from "@/components/ui/Pager";
import { isChainWarning, issuesNeedingReason } from "@/lib/credit-warnings";
import { INVOICE_MISSING, type MissingInvoice } from "@/lib/missing-invoices";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import BulkEditDialog, { type BulkColumn, type BulkRow } from "@/components/admin/BulkEditDialog";
import DeleteCreditNotesDialog, { type DeletableNote } from "@/components/admin/DeleteCreditNotesDialog";
import { MAX_BULK_ROWS, type BulkRowResult } from "@/lib/bulk-edit";
import PageHeader from "@/components/ui/PageHeader";
import {
  CREDIT_TEXT_LIMITS,
  describeCreditFields,
  describeTypedByHand,
  readAmount,
  readCreditDetails,
  type CreditField,
} from "@/lib/credit-note-input";

/**
 * Credit notes from the accounting software, read off the branch's credits
 * folder and matched to the invoice they credit — the invoice only. Any
 * invoice can be signed against; what Signex knows about its delivery and
 * collections is shown as warnings (lib/credit-warnings.ts), never blocking.
 *
 * The folder is looked at while this page is open (the list polls; the
 * server throttles the folder check per scope) and on "Check folder".
 */

type Status = "RECEIVED" | "NEEDS_REVIEW" | "SIGNED" | "REJECTED";

interface Issue {
  code: string;
  level: "review" | "warning";
  message: string;
}

interface CreditRow {
  id: string;
  creditNo: string | null;
  invoiceNo: string | null;
  creditDate: string | null;
  customerName: string | null;
  accountNo: string | null;
  total: number | null;
  status: Status;
  reviewCount: number;
  warningCount: number;
  /** What Signex knows about the invoice; absent from a server on the previous bundle. */
  chainWarnings?: { code: string; message: string }[];
  /** Signex has no record of the invoice (lib/credit-missing-invoices.ts). */
  invoiceMissing?: boolean;
  sourceFilename: string;
  sourceFolder: string;
  fileError: string | null;
  readSource: string | null;
  uploadedBy: string | null;
  signedByName: string | null;
  signedAt: string | null;
  filingError: string | null;
  emailStatus?: EmailStatus;
  emailError?: string | null;
  receivedAt: string;
}

type EmailStatus = "NOT_SENT" | "SENDING" | "SENT" | "FAILED" | "NO_EMAIL";

interface Folder {
  connected: boolean;
  path: string | null;
  checkedAt: string | null;
  error: string | null;
}

interface CreditDetail {
  id: string;
  creditNo: string | null;
  invoiceNo: string | null;
  collectionRef: string | null;
  creditDate: string | null;
  accountNo: string | null;
  deliverToName: string | null;
  billToName: string | null;
  subtotal: number | null;
  vatAmount: number | null;
  total: number | null;
  status: Status;
  issues: Issue[];
  readSource: string | null;
  readAt: string | null;
  readError: string | null;
  /** Fields the office typed in by hand; absent from a server on the previous bundle. */
  correctedFields?: string[];
  correctedBy?: string | null;
  correctedFieldBy?: Record<string, string> | null;
  correctedAt?: string | null;
  /** What a correction (basedOn) and a sign-off send back. */
  version?: string;
  rejectReason: string | null;
  sourceFilename: string;
  sourceFolder: string;
  fileError: string | null;
  uploadedBy: string | null;
  receivedAt: string;
  invoice: { id: string; invoiceNo: string; customerName: string | null; invoiceDate: string | null; pdfFilename: string | null; isStub: boolean } | null;
  lines: {
    lineNo: number;
    productCode: string | null;
    shortName: string | null;
    bin: string | null;
    description: string;
    qty: number;
    unitPrice: number | null;
    discountPct: number | null;
    nett: number | null;
  }[];
  /** The credit returns recorded against the invoice — information only. */
  invoiceCollections?: {
    id: string;
    collectionNo: string;
    originalInvoiceNo: string | null;
    status: string;
    customerName: string | null;
    collectedAt: string | null;
    signedFilePath: string | null;
  }[];
  signedByName: string | null;
  signedByLogin: string | null;
  signedAt: string | null;
  acknowledgedIssues: Issue[];
  acknowledgement: string | null;
  signedFilename: string | null;
  filedAt: string | null;
  filingError: string | null;
  originalRemoved: boolean;
  emailStatus?: EmailStatus;
  emailRecipient?: string | null;
  emailSentAt?: string | null;
  emailError?: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
}

/** A chain warning, in a few words for the list row. */
const CHAIN_WARNING_SHORT: Record<string, string> = {
  INVOICE_UNKNOWN: "Invoice not on record",
  INVOICE_NOT_SIGNED: "Delivery not signed",
  NO_COLLECTION: "No collection",
  COLLECTION_NOT_SIGNED: "Collection not signed",
};
const COLLECTION_STATUS_LABEL: Record<string, string> = {
  PENDING: "Not collected yet",
  COLLECTED: "Collected",
  PARTIAL: "Partly collected",
  NOT_AVAILABLE: "Not available",
  REFUSED: "Refused",
};

const STATUS_LABEL: Record<Status, string> = {
  RECEIVED: "Ready to sign",
  NEEDS_REVIEW: "Needs review",
  SIGNED: "Signed",
  REJECTED: "Rejected",
};

type TabKey = "" | Status | typeof INVOICE_MISSING;

const TABS: { key: TabKey; label: string; title?: string }[] = [
  { key: "", label: "All" },
  { key: "NEEDS_REVIEW", label: "Needs review" },
  { key: "RECEIVED", label: "Ready to sign" },
  { key: "SIGNED", label: "Signed" },
  { key: "REJECTED", label: "Rejected" },
  // A tag, not a status: notes crediting an invoice that never reached
  // Signex — credited inside the accounting software before any trip.
  {
    key: INVOICE_MISSING,
    label: "Invoice not in Signex",
    title: "Credit notes for invoices Signex has no record of — credited in the accounting software without reaching a trip",
  },
];

const money = (n: number | null) =>
  n === null ? "—" : `R ${n.toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const formatDate = (d: string | null) =>
  d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString("en-ZA", { day: "2-digit", month: "short", year: "numeric" }) : "—";
const ago = (iso: string | null) => {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(iso).toLocaleString("en-ZA", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
};

function TrashIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}

function StatusBadge({ status }: { status: Status }) {
  return (
    <Badge tone={creditNoteTone(status)} dot>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

/** Poll every 30s while the tab is visible — that is also what keeps the folder looked at. */
const POLL_MS = 30_000;

interface PageExtra {
  counts: Record<Status, number>;
  folder: Folder;
  facets: { customers: string[] };
  /** The read behind the list stopped at its ceiling: older rows need a date range. */
  capped?: boolean;
  /** The whole scope's notes / invoices with no record in Signex. */
  missingInvoices?: { notes: number; invoices: number };
  /** On the Invoice not in Signex tab: one entry per invoice (first 100). */
  missingInvoiceList?: MissingInvoice[];
  missingInvoiceTotal?: number;
  missingInvoiceNoteTotal?: number;
  missingInvoiceMultiple?: number;
}

export default function CreditsPage() {
  const [filters, setFilters, filtersLoaded] = useRecordFilters("credits");
  const list = usePagedRecords<CreditRow, PageExtra>("/api/credit-notes", "creditNotes", filters, filtersLoaded);
  const rows = list.items;
  const counts = list.extra?.counts ?? null;
  const folder = list.extra?.folder ?? null;
  const { reload } = list;
  const load = reload;
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  /** Notes ticked: any can be deleted; the bulk edit takes the live ones (signed and rejected notes are records). */
  const [selected, setSelected] = useState<Map<string, CreditRow>>(new Map());
  /** The notes the delete dialog is open on. */
  const [deleting, setDeleting] = useState<DeletableNote[] | null>(null);
  const [bulk, setBulk] = useState<BulkRow[] | null>(null);
  const [bulkLoading, setBulkLoading] = useState(false);
  const isLive = (r: CreditRow) => r.status === "RECEIVED" || r.status === "NEEDS_REVIEW";
  const tickedLive = [...selected.values()].filter(isLive);
  const toggle = (r: CreditRow) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(r.id)) next.delete(r.id);
      else if (next.size < MAX_BULK_ROWS) next.set(r.id, r);
      return next;
    });
  const deletable = (r: CreditRow): DeletableNote => ({
    id: r.id,
    creditNo: r.creditNo,
    sourceFilename: r.sourceFilename,
    status: r.status,
    customerName: r.customerName,
  });
  /** After a delete: the gone notes leave the selection and the list reloads. */
  const afterDelete = (ids: string[]) => {
    if (ids.length === 0) return;
    setSelected((prev) => {
      const next = new Map(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
    if (openId && ids.includes(openId)) setOpenId(null);
    flash(true, ids.length === 1 ? "Credit note deleted." : `${ids.length} credit notes deleted.`);
    load();
  };

  /** Open the bulk grid on the ticked notes, or on every note needing review. */
  const openBulk = async (which: "selected" | "needsReview") => {
    setBulkLoading(true);
    try {
      const query = which === "selected" ? `ids=${encodeURIComponent(tickedLive.map((r) => r.id).join(","))}` : "needsReview=1";
      const res = await fetch(`/api/credit-notes/bulk?${query}`);
      const data = await res.json();
      if (!res.ok) return flash(false, data.error || "The credit notes could not be loaded");
      if (data.rows.length === 0) return flash(false, "None of those credit notes can be edited — signed and rejected notes are records.");
      setBulk((data.rows as CreditBulkRow[]).map(creditBulkRow));
    } catch {
      flash(false, "Network error");
    } finally {
      setBulkLoading(false);
    }
  };

  // The tabs are the status filter's quick form: one status, or none.
  const tab: TabKey = filters.status.length === 1 ? (filters.status[0] as TabKey) : "";
  const tabCount = (key: TabKey): number | null => {
    if (!key) return null;
    // Counted in invoices, as the tab is named and its panel lists them.
    if (key === INVOICE_MISSING) return list.extra?.missingInvoices?.invoices ?? null;
    return counts ? counts[key] : null;
  };

  // Polling is also what keeps the folder looked at (the server throttles it).
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const barConfig: FilterBarConfig = {
    searchPlaceholder: "Credit no, invoice, customer, account, collection…",
    noun: "credit note",
    dateLabel: "Credit date",
    statusOptions: [],
    sortOptions: [
      { value: "date_desc", label: "Newest first" },
      { value: "date_asc", label: "Oldest first" },
      { value: "customer", label: "Customer A–Z" },
      { value: "number", label: "Credit no" },
      { value: "status", label: "Status" },
    ],
    customers: list.extra?.facets.customers,
    flagLabel: "Has warnings or issues",
  };

  // /credits?note=<id> (from an invoice's chain) opens that note. Read after
  // mount, so the server-rendered page and the first client render agree.
  useEffect(() => {
    const note = new URLSearchParams(window.location.search).get("note");
    if (!note) return;
    const t = setTimeout(() => setOpenId(note), 0);
    return () => clearTimeout(t);
  }, []);

  const flash = (ok: boolean, text: string) => {
    setMessage({ ok, text });
    setTimeout(() => setMessage(null), 6000);
  };

  const checkFolder = async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/credit-notes/sync", { method: "POST" });
      const data = await res.json();
      if (!res.ok) flash(false, data.error || "The folder could not be checked");
      else if (data.outcome === "throttled") flash(true, "Checked a moment ago — try again in a few seconds.");
      else {
        const parts = [`${data.read} read`];
        if (data.duplicates) parts.push(`${data.duplicates} duplicate${data.duplicates === 1 ? "" : "s"} rejected`);
        if (data.waiting) parts.push(`${data.waiting} more on the next check`);
        flash(true, `Folder checked: ${data.inFolder} file${data.inFolder === 1 ? "" : "s"}, ${parts.join(", ")}.`);
      }
      load();
    } catch {
      flash(false, "Network error");
    } finally {
      setChecking(false);
    }
  };

  const upload = async (file: File) => {
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/credit-notes", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) flash(false, data.error || "Upload failed");
      else if (data.outcome === "duplicate") flash(false, "Uploaded, but that credit number was already received — moved to Rejected.");
      else {
        flash(true, `${file.name} uploaded and read.`);
        setOpenId(data.id);
      }
      load();
    } catch {
      flash(false, "Network error");
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const waiting = counts ? counts.RECEIVED + counts.NEEDS_REVIEW : 0;

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Credits"
        description="Credit notes from the accounting software, checked against the invoice and what the driver collected."
        actions={
        <>
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf,.pdf"
            className="hidden"
            onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
          />
          <button
            onClick={() => fileInput.current?.click()}
            disabled={uploading || !folder?.path}
            className="act"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            {uploading ? "Uploading…" : "Upload credit note"}
          </button>
          <button
            onClick={checkFolder}
            disabled={checking || !folder?.path}
            className="act act-primary"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="23 4 23 10 17 10" />
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
            </svg>
            {checking ? "Checking…" : "Check folder"}
          </button>
        </>
        }
      />

      {/* ── The folder ─────────────────────────────────────── */}
      {folder && (
        <div
          className={`mb-4 px-4 py-3 rounded border text-xs font-mono ${
            !folder.path || folder.error ? "bg-ink-amber-dim border-ink-amber/20 text-ink-black" : "bg-ink-card border-ink-border text-ink-muted"
          }`}
        >
          {!folder.connected ? (
            <>Connect OneDrive in Settings, then choose the credits folder the accounting software writes to.</>
          ) : !folder.path ? (
            <>No credits folder yet — choose one in Settings → OneDrive → Credits Folder.</>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                Folder: <span className="text-ink-black">{folder.path}</span>
              </span>
              <span>Last checked: {ago(folder.checkedAt)}</span>
              {folder.error && <span className="text-ink-red">Could not be read: {folder.error}</span>}
            </div>
          )}
        </div>
      )}

      {message && (
        <div className={`mb-4 px-4 py-2 rounded text-sm font-mono ${message.ok ? "bg-ink-green-dim text-ink-green" : "bg-ink-red-dim text-ink-red"}`}>
          {message.text}
        </div>
      )}

      {/* ── Summary ─────────────────────────────────────────── */}
      {counts && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          {[
            { label: "Waiting to sign", value: waiting, tone: "text-ink-black" },
            { label: "Needs review", value: counts.NEEDS_REVIEW, tone: "text-ink-amber" },
            { label: "Signed", value: counts.SIGNED, tone: "text-ink-blue" },
            { label: "Rejected", value: counts.REJECTED, tone: "text-ink-red" },
          ].map((card) => (
            <div key={card.label} className="bg-ink-card border border-ink-border rounded px-4 py-3">
              <p className={`font-mono text-xl font-medium ${card.tone}`}>{card.value}</p>
              <p className="text-[11px] font-mono text-ink-muted uppercase tracking-wide mt-0.5">{card.label}</p>
            </div>
          ))}
        </div>
      )}

      {/* ── Filters ─────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-1.5 mb-2">
        {TABS.map((t) => (
          <button
            key={t.key || "all"}
            onClick={() => setFilters({ ...filters, status: t.key ? [t.key] : [] })}
            aria-pressed={tab === t.key}
            title={t.title}
            className={`act ${tab === t.key ? "act-on" : ""}`}
          >
            {t.label}
            {tabCount(t.key) !== null && <span className="opacity-70">{tabCount(t.key)}</span>}
          </button>
        ))}
        {counts && counts.NEEDS_REVIEW > 0 && (
          <button
            onClick={() => openBulk("needsReview")}
            disabled={bulkLoading}
            className="act act-amber ml-auto"
            title="Type in what the reader missed on every note needing review, in one grid"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
            {bulkLoading ? "Loading…" : `Edit all needing review (${Math.min(counts.NEEDS_REVIEW, MAX_BULK_ROWS)})`}
          </button>
        )}
      </div>
      <RecordFilterBar
        state={filters}
        onChange={setFilters}
        config={barConfig}
        total={list.total}
        loading={list.loading}
        exportHref={list.csvHref}
      />

      {tab === INVOICE_MISSING && list.extra?.missingInvoiceList && (
        <MissingInvoicesPanel
          invoices={list.extra.missingInvoiceList}
          total={list.extra.missingInvoiceTotal ?? list.extra.missingInvoiceList.length}
          noteTotal={list.extra.missingInvoiceNoteTotal}
          multiple={list.extra.missingInvoiceMultiple ?? 0}
          csvHref={`${list.csvHref}&group=invoice`}
          onOpenNote={setOpenId}
          onUploaded={(text) => {
            flash(true, text);
            load();
          }}
          onError={(text) => flash(false, text)}
        />
      )}

      {/* ── Table ───────────────────────────────────────────── */}
      {list.loading && rows.length === 0 ? (
        <div className="bg-ink-card border border-ink-border rounded p-12 text-center">
          <div className="w-6 h-6 border-2 border-ink-border border-t-ink-green rounded-full animate-spin mx-auto mb-3" />
          <p className="text-sm font-mono text-ink-muted">Loading credit notes…</p>
        </div>
      ) : list.error && rows.length === 0 ? (
        <div className="bg-ink-red-dim border border-ink-red/20 rounded p-6 text-center">
          <p className="text-sm font-mono text-ink-red">{list.error}</p>
        </div>
      ) : rows.length === 0 ? (
        <div className="bg-ink-card border-2 border-dashed border-ink-border rounded p-12 text-center">
          <p className="font-mono text-sm text-ink-black mb-1">No credit notes{list.total === 0 && (filters.q || filters.status.length || filters.from || filters.to || filters.preset || filters.customer || filters.flag) ? " match" : " yet"}</p>
          <p className="text-xs text-ink-muted">
            They appear here once the accounting software saves them to the credits folder, or when you upload one.
          </p>
        </div>
      ) : (
        <div className="bg-ink-card border border-ink-border rounded overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] font-mono text-ink-muted uppercase tracking-wide border-b border-ink-border">
                <th className="pl-4 pr-1 py-2.5 w-8">
                  <input
                    type="checkbox"
                    checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                    onChange={(e) =>
                      setSelected((prev) => {
                        const next = new Map(prev);
                        for (const r of rows) {
                          if (!e.target.checked) next.delete(r.id);
                          else if (next.size < MAX_BULK_ROWS) next.set(r.id, r);
                        }
                        return next;
                      })
                    }
                    className="w-3.5 h-3.5 accent-[#00C07F] cursor-pointer"
                    aria-label="Tick every credit note on this page"
                    title="Tick every credit note on this page"
                  />
                </th>
                <th className="px-3 py-2.5">Credit note</th>
                <th className="px-3 py-2.5">Invoice</th>
                <th className="px-3 py-2.5">Customer</th>
                <th className="px-3 py-2.5 text-right">Total</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="pl-1 pr-3 py-2.5 w-9"><span className="sr-only">Delete</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                // What the invoice warnings say, once each; a live "not in
                // Signex" stands in for the stored "not on record".
                const chain = [...new Set((r.chainWarnings ?? []).map((w) => w.code))].filter(
                  (code) => !(r.invoiceMissing && code === "INVOICE_UNKNOWN")
                );
                const notes: { text: string; title?: string; tone: "amber" | "red" }[] = [];
                if (r.status === "SIGNED" && r.filingError) notes.push({ text: "Filing pending", title: r.filingError, tone: "amber" });
                if (r.status === "SIGNED" && (r.emailStatus === "FAILED" || r.emailStatus === "NO_EMAIL")) {
                  notes.push({ text: r.emailStatus === "NO_EMAIL" ? "No email address" : "Email failed", title: r.emailError ?? undefined, tone: "amber" });
                }
                if (isLive(r) && r.reviewCount > 0) notes.push({ text: `${r.reviewCount} to check`, tone: "amber" });
                if (r.fileError) notes.push({ text: "File moved", title: r.fileError, tone: "red" });
                return (
                  <tr
                    key={r.id}
                    onClick={() => setOpenId(r.id)}
                    className={`group border-b border-ink-border last:border-0 hover:bg-ink-surface cursor-pointer align-top ${selected.has(r.id) ? "bg-ink-green-dim/20" : ""}`}
                  >
                    <td className="pl-4 pr-1 py-2.5 w-8" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selected.has(r.id)}
                        onChange={() => toggle(r)}
                        className="w-3.5 h-3.5 accent-[#00C07F] cursor-pointer"
                        aria-label={`Tick credit note ${r.creditNo ?? r.sourceFilename}`}
                      />
                    </td>
                    {/* The note: number, then date and the file it came in as —
                        two copies of one note show side by side here. */}
                    <td className="px-3 py-2.5 min-w-0">
                      {r.creditNo ? (
                        <DocChip kind="CN" number={r.creditNo} tone={creditNoteTone(r.status)} />
                      ) : (
                        <span className="text-xs font-mono text-ink-muted">No credit no</span>
                      )}
                      <p className="mt-1 text-[11px] font-mono text-ink-muted truncate max-w-[16rem]" title={r.sourceFilename}>
                        {r.creditDate ? `${formatDate(r.creditDate)} · ` : ""}{r.sourceFilename}
                      </p>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {r.invoiceNo ? <DocChip kind="INV" number={r.invoiceNo} tone="ref" /> : <span className="text-ink-muted">—</span>}
                      {/* Warnings only: they never hold a note back. */}
                      {(r.invoiceMissing || chain.length > 0) && (
                        <p
                          className="mt-1 text-[11px] font-mono text-ink-amber"
                          title={[
                            ...(r.invoiceMissing ? ["Signex has no record of this invoice — it was credited without reaching a trip."] : []),
                            ...(r.chainWarnings ?? []).filter((w) => chain.includes(w.code)).map((w) => w.message),
                          ].join("\n")}
                        >
                          {[
                            ...(r.invoiceMissing ? ["Invoice not in Signex"] : []),
                            ...chain.map((code) => CHAIN_WARNING_SHORT[code] ?? code),
                          ].join(" · ")}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2.5 max-w-[16rem]">
                      {r.customerName ? (
                        <span className="block truncate" title={r.customerName}>
                          <Highlight text={r.customerName} query={filters.q} />
                        </span>
                      ) : (
                        <span className="text-ink-muted">—</span>
                      )}
                      {r.accountNo && <p className="mt-0.5 text-[11px] font-mono text-ink-muted">Acc {r.accountNo}</p>}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-right whitespace-nowrap">{money(r.total)}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <StatusBadge status={r.status} />
                      {notes.length > 0 && (
                        <p className="mt-1 text-[11px] font-mono">
                          {notes.map((n, i) => (
                            <span key={n.text} title={n.title} className={n.tone === "red" ? "text-ink-red" : "text-ink-amber"}>
                              {i > 0 && <span className="text-ink-muted"> · </span>}
                              {n.text}
                            </span>
                          ))}
                        </p>
                      )}
                    </td>
                    <td className="pl-1 pr-3 py-2 w-9" onClick={(e) => e.stopPropagation()}>
                      <button
                        onClick={() => setDeleting([deletable(r)])}
                        className="act act-icon opacity-40 group-hover:opacity-100 focus:opacity-100"
                        aria-label={`Delete credit note ${r.creditNo ?? r.sourceFilename}`}
                        title="Delete this credit note and its PDF"
                      >
                        <TrashIcon />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {selected.size > 0 && (
            <div className="flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 border-t border-ink-border bg-ink-surface/50 animate-fade-in">
              <p className="text-xs font-mono text-ink-muted">
                {selected.size} credit note{selected.size === 1 ? "" : "s"} ticked
                {selected.size >= MAX_BULK_ROWS ? ` (at most ${MAX_BULK_ROWS} at once)` : ""}
              </p>
              <div className="flex items-center gap-2">
                <button onClick={() => setSelected(new Map())} className="act">
                  Clear
                </button>
                <button onClick={() => setDeleting([...selected.values()].map(deletable))} className="act act-danger">
                  <TrashIcon />
                  Delete ticked
                </button>
                {tickedLive.length > 0 && (
                  <button
                    onClick={() => openBulk("selected")}
                    disabled={bulkLoading}
                    className="act act-primary"
                    title="Signed and rejected notes are records: only the ones waiting to be signed are edited"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                    {bulkLoading ? "Loading…" : tickedLive.length < selected.size ? `Edit ticked (${tickedLive.length})` : "Edit ticked"}
                  </button>
                )}
              </div>
            </div>
          )}
          {list.extra?.capped && (
            <p className="px-4 py-2 border-t border-ink-border text-[11px] font-mono text-ink-muted">
              Only the newest credit notes are searched here. Set a date range to reach older ones.
            </p>
          )}
          <Pager
            page={list.page}
            pageSize={list.pageSize}
            total={list.total ?? 0}
            onPage={list.setPage}
            onPageSize={list.setPageSize}
            disabled={list.loading}
          />
        </div>
      )}

      {openId && (
        <CreditDetailPanel
          id={openId}
          onClose={() => setOpenId(null)}
          onChanged={load}
          onDelete={(note) => setDeleting([note])}
        />
      )}

      {deleting && (
        <DeleteCreditNotesDialog
          notes={deleting}
          onClose={(ids) => {
            setDeleting(null);
            afterDelete(ids);
          }}
        />
      )}

      {bulk && (
        <BulkEditDialog
          title={`Correct ${bulk.length} credit note${bulk.length === 1 ? "" : "s"}`}
          description={
            <>
              Type in what was not read off each PDF — amber cells are empty. Each note is saved on its own and
              marked as typed in by hand; lines are corrected on the note itself.
            </>
          }
          columns={CREDIT_BULK_COLUMNS}
          rows={bulk}
          validate={(values) => {
            const check = readCreditDetails(values);
            return check.ok ? null : { error: check.error, field: check.field };
          }}
          onSave={async (edits) => {
            const res = await fetch("/api/credit-notes/bulk", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ edits: edits.map((e) => ({ id: e.id, version: e.version, changes: e.changes })) }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || "The changes could not be saved");
            return data.results as BulkRowResult[];
          }}
          onClose={(saved) => {
            setBulk(null);
            if (saved) {
              setSelected(new Map());
              load();
            }
          }}
        />
      )}
    </div>
  );
}

// ─── Many notes at once ─────────────────────────────────────────────────

interface CreditBulkRow {
  id: string;
  creditNo: string | null;
  sourceFilename: string;
  status: Status;
  reviewMessages: string[];
  values: Record<string, string>;
  version: string;
}

/** The header and totals — lines are corrected on the note itself. Keys as lib/credit-correction.ts CREDIT_BULK_FIELDS. */
const CREDIT_BULK_COLUMNS: BulkColumn[] = [
  { key: "creditNo", label: "Credit no", mono: true, width: "min-w-[8rem]", maxLength: CREDIT_TEXT_LIMITS.creditNo },
  { key: "creditDate", label: "Credit date", type: "date", width: "min-w-[10rem]" },
  { key: "invoiceNo", label: "Invoice no", mono: true, width: "min-w-[8rem]", maxLength: CREDIT_TEXT_LIMITS.invoiceNo },
  { key: "deliverToName", label: "Deliver to (customer)", width: "min-w-[13rem]", maxLength: CREDIT_TEXT_LIMITS.deliverToName },
  { key: "billToName", label: "Invoice to", width: "min-w-[12rem]", maxLength: CREDIT_TEXT_LIMITS.billToName },
  { key: "accountNo", label: "Account no", mono: true, width: "min-w-[8rem]", maxLength: CREDIT_TEXT_LIMITS.accountNo },
  { key: "subtotal", label: "Sub total", type: "amount", width: "min-w-[7rem]" },
  { key: "vatAmount", label: "VAT", type: "amount", width: "min-w-[7rem]" },
  { key: "total", label: "Total", type: "amount", width: "min-w-[7rem]" },
];

function creditBulkRow(r: CreditBulkRow): BulkRow {
  return {
    id: r.id,
    label: r.creditNo ? <DocChip kind="CN" number={r.creditNo} tone={creditNoteTone(r.status)} /> : <span className="text-xs font-mono text-ink-muted">No credit no</span>,
    sublabel: r.sourceFilename,
    note: r.reviewMessages.slice(0, 2).join(" ") || undefined,
    href: `/api/credit-notes/${r.id}/document`,
    values: r.values,
    version: r.version,
  };
}

// ─── Invoices credited that never reached Signex ─────────────────────────

/**
 * One line per invoice the accounting software credited that Signex has no
 * record of, so a branch can find each and bring it in. Upload files the PDF
 * under the invoice number the note printed (matching is by filename), which
 * registers it: the line drops off on the next load.
 */
function MissingInvoicesPanel({
  invoices,
  total,
  noteTotal,
  multiple,
  csvHref,
  onOpenNote,
  onUploaded,
  onError,
}: {
  invoices: MissingInvoice[];
  total: number;
  /** Credit notes behind those invoices (absent from a server on the previous bundle). */
  noteTotal?: number;
  /** Invoices credited by more than one note. */
  multiple: number;
  csvHref: string;
  onOpenNote: (id: string) => void;
  onUploaded: (text: string) => void;
  onError: (text: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState<MissingInvoice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const choose = (m: MissingInvoice) => {
    setTarget(m);
    fileInput.current?.click();
  };

  const upload = async (file: File) => {
    const m = target;
    if (!m) return;
    setBusy(m.invoiceNoNormalized);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("invoiceNumber", m.invoiceNo);
      const res = await fetch("/api/invoices/upload", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (res.ok) onUploaded(`Invoice ${m.invoiceNo} uploaded as ${data.filename ?? "a PDF"} — it is in Signex now.`);
      else if (res.status === 409 && data.conflict)
        onError(`${data.filename ?? "That file"} is already in the invoice folder. Open the Invoices tab so Signex picks it up.`);
      else onError(data.error || "Upload failed");
    } catch {
      onError("Network error");
    } finally {
      setBusy(null);
      setTarget(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  return (
    <div className="mb-4 bg-ink-card border border-ink-border rounded">
      <input
        ref={fileInput}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
      />
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 border-b border-ink-border">
        <div>
          <p className="font-mono text-sm text-ink-black">
            {total} invoice{total === 1 ? "" : "s"} credited but not in Signex
            {noteTotal !== undefined && noteTotal !== total && (
              <span className="text-ink-muted">
                {" "}
                · {noteTotal} credit note{noteTotal === 1 ? "" : "s"}
              </span>
            )}
          </p>
          {multiple > 0 && (
            <p className="text-xs text-[color:var(--tone-amber-fg)] mt-0.5">
              {multiple} invoice{multiple === 1 ? " is" : "s are"} credited by more than one note — marked below. A copy brought in twice can be deleted from the list.
            </p>
          )}
          <p className="text-xs text-ink-muted mt-0.5">
            Credited in the accounting software without reaching a trip. Upload each PDF, or save it to the invoice folder, to bring it in.
          </p>
        </div>
        <a href={csvHref} className="act">
          Download list (CSV)
        </a>
      </div>
      {invoices.length === 0 ? (
        <p className="px-4 py-3 text-xs font-mono text-ink-muted">Nothing missing for the filters in force.</p>
      ) : (
        <ul className="divide-y divide-ink-border">
          {invoices.map((m) => (
            <li key={m.invoiceNoNormalized} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-sm">
              <DocChip kind="INV" number={m.invoiceNo} tone="amber" />
              <span className="min-w-0 flex-1 truncate">{m.customerName ?? "—"}</span>
              <span className="inline-flex flex-wrap items-center gap-1">
                {m.notes.length > 1 && (
                  <span className="status tone-amber" title="Credited by more than one note">
                    {m.notes.length} notes
                  </span>
                )}
                {m.notes.map((n) => (
                  <button key={n.id} type="button" onClick={() => onOpenNote(n.id)} className="cursor-pointer" title="Open the credit note">
                    <DocChip kind="CN" number={n.creditNo ?? "?"} tone="ref" />
                  </button>
                ))}
              </span>
              <span className="text-[11px] font-mono text-ink-muted whitespace-nowrap">
                Credited {formatDate(m.lastCredited)}
                {m.firstCredited !== m.lastCredited && ` (first ${formatDate(m.firstCredited)})`}
              </span>
              <button type="button" className="act" disabled={busy !== null} onClick={() => choose(m)}>
                {busy === m.invoiceNoNormalized ? "Uploading…" : "Upload PDF"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {total > invoices.length && (
        <p className="px-4 py-2 border-t border-ink-border text-[11px] font-mono text-ink-muted">
          Showing the {invoices.length} most recently credited. The CSV lists all {total}.
        </p>
      )}
    </div>
  );
}

// ─── One note ────────────────────────────────────────────────────────────

function CreditDetailPanel({
  id,
  onClose,
  onChanged,
  onDelete,
}: {
  id: string;
  onClose: () => void;
  onChanged: () => void;
  /** Opens the delete dialog on this note (it closes the panel once deleted). */
  onDelete: (note: DeletableNote) => void;
}) {
  const [note, setNote] = useState<CreditDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** Bumped to load the note again (after signing). */
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/credit-notes/${id}`)
      .then(async (res) => {
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) setError(data.error || "Failed to load the credit note");
        else setNote(data.creditNote);
      })
      .catch(() => !cancelled && setError("Network error"));
    return () => {
      cancelled = true;
    };
  }, [id, version]);

  const act = async (key: string, body: object) => {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(`/api/credit-notes/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "That did not work");
        // A read that failed keeps what was typed in by hand, and says so.
        if (data.creditNote) setNote(data.creditNote);
      } else {
        setNote(data.creditNote);
        onChanged();
      }
    } catch {
      setError("Network error");
    } finally {
      setBusy(null);
    }
  };

  const live = note && (note.status === "RECEIVED" || note.status === "NEEDS_REVIEW");
  /** The correction form is open (live notes only, and only on a server that sends the version). */
  const [editing, setEditing] = useState(false);
  const [confirmReread, setConfirmReread] = useState(false);
  const typed = note?.correctedFields ?? [];
  const isTyped = (f: CreditField) => typed.includes(f);
  const canCorrect = !!live && !!note?.version;
  const reread = () => {
    if (typed.length > 0) setConfirmReread(true);
    else act("reread", { action: "reread" });
  };
  const reviews = note?.issues.filter((i) => i.level === "review") ?? [];
  // The note's own notes, and what Signex knows about its invoice, apart.
  const warnings = note?.issues.filter((i) => i.level === "warning" && !isChainWarning(i)) ?? [];
  const chainWarnings = note?.issues.filter(isChainWarning) ?? [];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40 animate-fade-in" onClick={onClose}>
      <div
        className="h-full w-full max-w-3xl bg-white shadow-xl overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 bg-white border-b border-ink-border px-4 sm:px-6 py-4 flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-0">
            <h2 className="font-mono text-base font-medium text-ink-black truncate">
              {note?.creditNo ? (
                <span className="inline-flex items-center gap-2">
                  Credit note <DocChip kind="CN" number={note.creditNo} tone={creditNoteTone(note.status)} />
                </span>
              ) : (
                note?.sourceFilename ?? "Credit note"
              )}
            </h2>
            {note && <p className="text-xs text-ink-muted font-mono truncate">{note.sourceFilename}</p>}
          </div>
          {note && <StatusBadge status={note.status} />}
          <a
            href={`/api/credit-notes/${id}/document`}
            target="_blank"
            rel="noreferrer"
            className="act"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
            {note?.status === "SIGNED" ? "Open signed copy" : "Open PDF"}
          </a>
          {canCorrect && !editing && (
            <button onClick={() => setEditing(true)} disabled={!!busy} className="act" title="Type in what could not be read off the PDF, or put right what was misread">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              Correct details
            </button>
          )}
          {live && (
            <button
              onClick={reread}
              disabled={!!busy || editing}
              className="act"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="23 4 23 10 17 10" />
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
              {busy === "reread" ? "Reading…" : "Read again"}
            </button>
          )}
          {note && (
            <button
              onClick={() =>
                onDelete({ id: note.id, creditNo: note.creditNo, sourceFilename: note.sourceFilename, status: note.status, customerName: note.deliverToName })
              }
              disabled={!!busy || editing}
              className="act act-danger"
              title="Delete this credit note and its PDF — for a copy the folder brought in twice"
            >
              <TrashIcon />
              Delete
            </button>
          )}
          <button onClick={onClose} className="act act-icon" aria-label="Close">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="px-4 sm:px-6 py-5 space-y-6">
          {error && <p className="text-sm font-mono text-ink-red">{error}</p>}
          {!note && !error && <p className="text-sm font-mono text-ink-muted">Loading…</p>}

          {confirmReread && note && (
            <ConfirmDialog
              title="Read the PDF again?"
              confirmLabel="Read again"
              busyLabel="Reading…"
              busy={busy === "reread"}
              onCancel={() => setConfirmReread(false)}
              onConfirm={async () => {
                await act("reread", { action: "reread", discardCorrections: true });
                setConfirmReread(false);
              }}
            >
              <p>
                {describeCreditFields(typed)} {typed.length === 1 ? "was" : "were"} typed in by hand
                {note.correctedBy ? ` by ${note.correctedBy}` : ""}. Reading the PDF again replaces
                {typed.length === 1 ? " it" : " them"} with what is read off the PDF.
              </p>
              <p className="mt-2 text-ink-muted">If the PDF cannot be read, what was typed is kept.</p>
            </ConfirmDialog>
          )}

          {note && (
            <>
              {/* Issues */}
              {note.status === "REJECTED" && note.rejectReason && (
                <div className="px-4 py-3 rounded border bg-ink-red-dim border-ink-red/20 text-sm text-ink-black">
                  <p className="font-mono text-xs text-ink-red uppercase tracking-wide mb-1">Rejected</p>
                  {note.rejectReason}
                </div>
              )}
              {note.status !== "REJECTED" && reviews.length > 0 && (
                <div className="px-4 py-3 rounded border bg-ink-amber-dim border-ink-amber/20">
                  <p className="font-mono text-xs text-ink-amber uppercase tracking-wide mb-1">To check before signing</p>
                  <ul className="text-sm text-ink-black list-disc pl-5 space-y-0.5">
                    {reviews.map((i, n) => <li key={n}>{i.message}</li>)}
                  </ul>
                  {canCorrect && !editing && (
                    <button onClick={() => setEditing(true)} disabled={!!busy} className="act act-amber mt-2">
                      Fill in the details
                    </button>
                  )}
                </div>
              )}
              {live && chainWarnings.length > 0 && (
                <div className="px-4 py-3 rounded border bg-ink-amber-dim border-ink-amber/20">
                  <p className="font-mono text-xs text-ink-amber uppercase tracking-wide mb-1">About the invoice</p>
                  <ul className="text-sm text-ink-black list-disc pl-5 space-y-0.5">
                    {chainWarnings.map((i, n) => <li key={n}>{i.message}</li>)}
                  </ul>
                  <p className="text-[11px] text-ink-muted mt-1">
                    For your information — the note can still be signed, and these are recorded with the sign-off.
                  </p>
                </div>
              )}
              {note.status !== "REJECTED" && warnings.length > 0 && (
                <div className="px-4 py-3 rounded border bg-ink-surface border-ink-border">
                  <p className="font-mono text-xs text-ink-muted uppercase tracking-wide mb-1">Notes</p>
                  <ul className="text-sm text-ink-black list-disc pl-5 space-y-0.5">
                    {warnings.map((i, n) => <li key={n}>{i.message}</li>)}
                  </ul>
                </div>
              )}
              {note.fileError && <p className="text-xs font-mono text-ink-red">{note.fileError}</p>}

              {/* The invoice this note credits — its whole chain, one tap away. */}
              {note.invoice && (
                <Link href={`/invoices/${note.invoice.id}`} className="act" title="Delivery, collections and credit notes for this invoice">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" />
                    <path d="M6 8.5v7M8.5 18h7" />
                  </svg>
                  Invoice chain
                </Link>
              )}

              {editing && note.version ? (
                <CreditCorrectionForm
                  id={id}
                  note={note}
                  onCancel={() => setEditing(false)}
                  onSaved={(updated) => {
                    setNote(updated);
                    setEditing(false);
                    setError(null);
                    onChanged();
                  }}
                  onStale={(updated, message) => {
                    if (updated) setNote(updated);
                    setEditing(false);
                    setError(message);
                  }}
                />
              ) : (
              <>
              {/* Header */}
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
                {([
                  ["Credit note no", note.creditNo ?? "—", "creditNo"],
                  ["Credits invoice", note.invoiceNo ?? "—", "invoiceNo"],
                  ...(note.collectionRef || isTyped("collectionRef") ? [["Names collection", note.collectionRef ?? "—", "collectionRef"]] : []),
                  [
                    "Invoice on record",
                    note.invoice
                      ? [note.invoice.customerName, note.invoice.invoiceDate && formatDate(note.invoice.invoiceDate), note.invoice.isStub ? "no PDF on file" : null]
                          .filter(Boolean)
                          .join(" · ") || "yes"
                      : "not on record",
                  ],
                  ["Credit date", formatDate(note.creditDate), "creditDate"],
                  ["Account", note.accountNo ?? "—", "accountNo"],
                  ["Deliver to", note.deliverToName ?? "—", "deliverToName"],
                  ["Invoice to", note.billToName ?? "—", "billToName"],
                  [
                    "Received",
                    `${ago(note.receivedAt)}${note.uploadedBy ? ` · uploaded by ${note.uploadedBy}` : " · from the folder"}`,
                  ],
                  [
                    "Read",
                    (note.readError
                      ? "could not be read"
                      : note.readSource === "MANUAL"
                        ? "typed in by hand"
                        : note.readSource === "AI"
                          ? "from a scan"
                          : "from the PDF's text") +
                      (typed.length > 0 && note.readSource !== "MANUAL"
                        ? ` · typed in by hand: ${describeTypedByHand(typed, note.correctedFieldBy, note.correctedBy ?? null)}`
                        : note.readSource === "MANUAL" && note.correctedBy
                          ? ` by ${note.correctedBy}`
                          : ""),
                  ],
                ] as [string, string, CreditField?][]).map(([label, value, field]) => (
                  <div key={label} className="flex gap-2">
                    <dt className="w-36 shrink-0 text-[11px] font-mono text-ink-muted uppercase tracking-wide pt-0.5">{label}</dt>
                    <dd className="text-ink-black">
                      {value}
                      {field && isTyped(field) && <TypedMark />}
                    </dd>
                  </div>
                ))}
              </dl>

              {/* Lines */}
              <div>
                <h3 className="font-mono text-xs text-ink-muted uppercase tracking-wide mb-2">
                  Lines{isTyped("lines") && <TypedMark />}
                </h3>
                {note.lines.length === 0 ? (
                  <p className="text-sm text-ink-muted">No lines were read.</p>
                ) : (
                  <div className="border border-ink-border rounded overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-[11px] font-mono text-ink-muted uppercase tracking-wide border-b border-ink-border">
                          <th className="px-3 py-2">Product</th>
                          <th className="px-3 py-2">Description</th>
                          <th className="px-3 py-2 text-right">Qty</th>
                          <th className="px-3 py-2 text-right">Nett</th>
                        </tr>
                      </thead>
                      <tbody>
                        {note.lines.map((l) => (
                          <tr key={l.lineNo} className="border-b border-ink-border last:border-0 align-top">
                            <td className="px-3 py-2 font-mono whitespace-nowrap">{l.productCode ?? "—"}</td>
                            <td className="px-3 py-2">
                              {l.description}
                              {l.shortName && l.shortName !== l.description && (
                                <span className="block text-[11px] text-ink-muted">{l.shortName}</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-right">{l.qty}</td>
                            <td className="px-3 py-2 font-mono text-right whitespace-nowrap">
                              {money(l.nett)}
                              {l.discountPct ? <span className="block text-[11px] text-ink-muted">less {l.discountPct}%</span> : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="mt-2 flex flex-col items-end text-sm font-mono gap-0.5">
                  <span>
                    <span className="text-ink-muted">Sub total</span> {money(note.subtotal)}
                  </span>
                  <span>
                    <span className="text-ink-muted">VAT</span> {money(note.vatAmount)}
                  </span>
                  <span className="font-medium">
                    <span className="text-ink-muted">Total</span> {money(note.total)}
                  </span>
                  {(isTyped("subtotal") || isTyped("vatAmount") || isTyped("total")) && (
                    <span className="text-[11px] text-ink-muted">
                      {describeCreditFields(typed.filter((f) => f === "subtotal" || f === "vatAmount" || f === "total"))} typed in by hand
                    </span>
                  )}
                </div>
              </div>
              </>
              )}

              {/* The credit returns against the invoice — for information. */}
              <div>
                <h3 className="font-mono text-xs text-ink-muted uppercase tracking-wide mb-2">Collections against this invoice</h3>
                {(note.invoiceCollections ?? []).length === 0 ? (
                  <p className="text-sm text-ink-muted">None recorded in Signex.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {(note.invoiceCollections ?? []).map((c) => (
                      <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
                        <DocChip kind={collectionKind({ type: "CREDIT_RETURN", originalInvoiceNo: c.originalInvoiceNo })} number={c.collectionNo} tone={collectionTone(c.status)} />
                        <span className="text-[11px] font-mono text-ink-muted">
                          {COLLECTION_STATUS_LABEL[c.status] ?? c.status.toLowerCase()}
                          {c.collectedAt ? ` · ${ago(c.collectedAt)}` : ""}
                        </span>
                        {c.signedFilePath && (
                          <a
                            href={`/api/collections/document/${encodeURIComponent(c.signedFilePath)}?signed=true`}
                            target="_blank"
                            rel="noreferrer"
                            className="act ml-auto"
                          >
                            Receipt
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Sign-off: the form while the note waits, the record once signed. */}
              {live && !editing && (
                <SignOffForm
                  id={id}
                  version={note.version}
                  issues={note.issues}
                  canSign={!note.readError && !!note.creditNo}
                  canCorrect={canCorrect}
                  onCorrect={() => setEditing(true)}
                  onDone={() => {
                    setVersion((v) => v + 1);
                    onChanged();
                  }}
                  onReject={(reason) => act("reject", { action: "reject", reason })}
                  onStale={() => setVersion((v) => v + 1)}
                  busy={!!busy}
                />
              )}
              {note.status === "SIGNED" && (
                <div className="border-t border-ink-border pt-4 space-y-2">
                  <h3 className="font-mono text-xs text-ink-muted uppercase tracking-wide">Signed off</h3>
                  <p className="text-sm text-ink-black">
                    <span className="font-medium">{note.signedByName}</span>
                    <span className="text-ink-muted">
                      {" "}· office login {note.signedByLogin} · {note.signedAt ? ago(note.signedAt) : ""}
                    </span>
                  </p>
                  {note.acknowledgedIssues.length > 0 && (
                    <div className="text-xs text-ink-muted">
                      Accepted despite: {note.acknowledgedIssues.map((i) => i.message).join(" ")}
                      {note.acknowledgement && <span className="block text-ink-black mt-0.5">Reason: {note.acknowledgement}</span>}
                    </div>
                  )}
                  {note.signedFilename ? (
                    <p className="text-xs font-mono text-ink-muted flex items-center gap-2 flex-wrap">
                      <span>
                        Filed in Signed/ as {note.signedFilename}
                        {note.originalRemoved ? " · original removed from Originals/" : ""}
                      </span>
                      <a href={`/api/credit-notes/${id}/document`} target="_blank" rel="noreferrer" className="act">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                          <polyline points="14 2 14 8 20 8" />
                        </svg>
                        Open signed copy
                      </a>
                    </p>
                  ) : null}
                  {note.filingError && (
                    <div className="px-3 py-2 rounded border bg-ink-amber-dim border-ink-amber/20 text-xs text-ink-black flex flex-wrap items-center gap-2">
                      <span className="flex-1">Filing has not finished: {note.filingError}</span>
                      <button
                        onClick={() => act("file", { action: "file" })}
                        disabled={!!busy}
                        className="act act-amber"
                      >
                        {busy === "file" ? "Filing…" : "Retry filing"}
                      </button>
                    </div>
                  )}
                  <CustomerEmail
                    id={id}
                    note={note}
                    onSent={() => {
                      setVersion((v) => v + 1);
                      onChanged();
                    }}
                  />
                </div>
              )}
              {note.status === "REJECTED" && note.rejectedBy && (
                <p className="text-xs font-mono text-ink-muted border-t border-ink-border pt-4">
                  Rejected by {note.rejectedBy}
                  {note.rejectedAt ? ` · ${ago(note.rejectedAt)}` : ""}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Typing in what was not read ────────────────────────────────────────

/** "typed" beside a value the office typed in by hand. */
function TypedMark() {
  return (
    <span
      className="ml-1.5 align-middle inline-flex items-center px-1.5 rounded text-[10px] font-mono uppercase tracking-wide bg-ink-surface text-ink-muted border border-ink-border"
      title="Typed in by hand — kept if the file is re-saved and read again"
    >
      typed
    </span>
  );
}

interface LineDraft {
  key: number;
  productCode: string;
  description: string;
  qty: string;
  unitPrice: string;
  discountPct: string;
  nett: string;
  /** Read off the PDF and not shown in the form: carried through unchanged. */
  shortName: string | null;
  bin: string | null;
}

type HeaderKey = "creditNo" | "invoiceNo" | "creditDate" | "accountNo" | "deliverToName" | "billToName" | "collectionRef" | "subtotal" | "vatAmount" | "total";
type DetailsDraft = Record<HeaderKey, string> & { lines: LineDraft[] };

const amountText = (n: number | null) => (n === null ? "" : n.toFixed(2));
let lineKeys = 0;
const blankLine = (): LineDraft => ({
  key: ++lineKeys,
  productCode: "",
  description: "",
  qty: "",
  unitPrice: "",
  discountPct: "",
  nett: "",
  shortName: null,
  bin: null,
});

function draftOf(note: CreditDetail): DetailsDraft {
  return {
    creditNo: note.creditNo ?? "",
    invoiceNo: note.invoiceNo ?? "",
    creditDate: note.creditDate ?? "",
    accountNo: note.accountNo ?? "",
    deliverToName: note.deliverToName ?? "",
    billToName: note.billToName ?? "",
    collectionRef: note.collectionRef ?? "",
    subtotal: amountText(note.subtotal),
    vatAmount: amountText(note.vatAmount),
    total: amountText(note.total),
    lines:
      note.lines.length > 0
        ? note.lines.map((l) => ({
            key: ++lineKeys,
            productCode: l.productCode ?? "",
            description: l.description,
            qty: String(l.qty),
            unitPrice: amountText(l.unitPrice),
            discountPct: l.discountPct === null ? "" : String(l.discountPct),
            nett: amountText(l.nett),
            shortName: l.shortName,
            bin: l.bin,
          }))
        : [blankLine()],
  };
}

const HEADER_KEYS: HeaderKey[] = ["creditNo", "invoiceNo", "creditDate", "accountNo", "deliverToName", "billToName", "collectionRef", "subtotal", "vatAmount", "total"];
const linesText = (lines: LineDraft[]) =>
  JSON.stringify(
    lines.map(({ key, ...l }) => {
      void key;
      return l;
    })
  );

/**
 * Only what the office edited, in the shape PUT { action: "correct" } reads.
 * Untouched fields are left out — an absent key is "unchanged" — so a value
 * the reader stored is never re-sent and marked typed, and lines go only when
 * a line was edited (a read line the server would refuse never blocks saving
 * an invoice number).
 */
function changesOfDraft(initial: DetailsDraft, draft: DetailsDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of HEADER_KEYS) if (draft[k] !== initial[k]) out[k] = draft[k];
  if (linesText(draft.lines) !== linesText(initial.lines)) out.lines = payloadOf(draft).lines;
  return out;
}

/** The draft in the shape PUT { action: "correct" } reads (lib/credit-note-input.ts). */
const payloadOf = (d: DetailsDraft) => ({
  ...d,
  lines: d.lines.map(({ key, ...l }) => {
    void key;
    return l;
  }),
});

/**
 * The office types in what the reader could not get off the PDF — or puts
 * right what it misread. Blank fields that were not read are marked; Save is
 * enabled exactly when the server will accept the details (the same rules,
 * lib/credit-note-input.ts). Only what changed is saved, and recorded as
 * typed in by hand.
 */
function CreditCorrectionForm({
  id,
  note,
  onCancel,
  onSaved,
  onStale,
}: {
  id: string;
  note: CreditDetail;
  onCancel: () => void;
  onSaved: (note: CreditDetail) => void;
  /** Read again or corrected by someone else since the form opened. */
  onStale: (note: CreditDetail | null, message: string) => void;
}) {
  /** The note as the form opened on it: what was read (or typed) before. */
  const [initial] = useState<DetailsDraft>(() => draftOf(note));
  const [draft, setDraft] = useState<DetailsDraft>(initial);
  const [basedOn] = useState(note.version ?? "");
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<{ text: string; field?: string; line?: number } | null>(null);

  const changes = changesOfDraft(initial, draft);
  const dirty = Object.keys(changes).length > 0;
  const check = readCreditDetails(changes);
  // A note whose PDF could not be read is saved as it stands too: that is the
  // office confirming the details shown are right.
  const canSave = check.ok && (dirty || !!note.readError);
  const problem = check.ok ? null : check;
  const shown = serverError ?? (problem ? { text: problem.error, field: problem.field, line: problem.line } : null);

  const set = (k: HeaderKey, v: string) => {
    setServerError(null);
    setDraft((d) => ({ ...d, [k]: v }));
  };
  const setLine = (key: number, patch: Partial<LineDraft>) => {
    setServerError(null);
    setDraft((d) => ({ ...d, lines: d.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) }));
  };
  const removeLine = (key: number) =>
    setDraft((d) => {
      const lines = d.lines.filter((l) => l.key !== key);
      return { ...d, lines: lines.length > 0 ? lines : [blankLine()] };
    });

  const lineSum = draft.lines.reduce((sum, l) => {
    const n = readAmount(l.nett);
    return Number.isFinite(n) ? sum + n : sum;
  }, 0);
  const anyNett = draft.lines.some((l) => Number.isFinite(readAmount(l.nett)));

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setServerError(null);
    try {
      const res = await fetch(`/api/credit-notes/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "correct", basedOn, details: changes, ...(note.readError ? { confirm: true } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) onSaved(data.creditNote);
      else if (data.code === "NOTE_CHANGED") onStale(data.creditNote ?? null, data.error);
      else setServerError({ text: data.error || "The details could not be saved", field: data.field, line: data.line });
    } catch {
      setServerError({ text: "Network error" });
    } finally {
      setSaving(false);
    }
  };

  const inputClass = (field: CreditField, value: string, wasRead: boolean) =>
    `mt-1 w-full px-3 py-2 text-sm bg-ink-surface border rounded focus:outline-none focus:border-ink-green ${
      shown?.field === field ? "border-ink-red" : !wasRead && !value.trim() ? "border-ink-amber" : "border-ink-border"
    }`;

  const field = (
    k: HeaderKey,
    label: string,
    opts: { type?: string; max?: number; placeholder?: string; mono?: boolean; inputMode?: "decimal"; optional?: boolean } = {}
  ) => {
    // An optional field (most notes name no collection) is never "not read".
    const original = opts.optional ? "-" : initial[k];
    return (
      <label className="block">
        <span className="text-[11px] font-mono text-ink-muted uppercase tracking-wide">
          {label}
          {!original && <span className="ml-1 normal-case tracking-normal text-[color:var(--tone-amber-fg)]">· not read</span>}
        </span>
        <input
          type={opts.type ?? "text"}
          value={draft[k]}
          onChange={(e) => set(k, e.target.value)}
          maxLength={opts.max}
          placeholder={opts.placeholder}
          inputMode={opts.inputMode}
          className={`${inputClass(k, draft[k], !!original)}${opts.mono ? " font-mono" : ""}`}
        />
      </label>
    );
  };

  const L = CREDIT_TEXT_LIMITS;
  const cell = "w-full px-2 py-1.5 text-sm bg-ink-surface border border-ink-border rounded focus:outline-none focus:border-ink-green";

  return (
    <div className="space-y-5 border border-ink-border rounded p-4">
      <div>
        <h3 className="font-mono text-xs text-ink-muted uppercase tracking-wide">Correct details</h3>
        <p className="text-xs text-ink-muted mt-1">
          Type in what could not be read off the PDF, or put right what was misread — open the PDF beside this to copy from
          it. What you change is marked as typed in by hand, kept if the file is re-saved, and shown on the sign-off page.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
        {field("creditNo", "Credit note no", { max: L.creditNo, placeholder: "e.g. 407712", mono: true })}
        {field("creditDate", "Credit date", { type: "date" })}
        {field("invoiceNo", "Invoice no (credited)", { max: L.invoiceNo, placeholder: "e.g. 384281", mono: true })}
        {field("collectionRef", "Collection ref", { max: L.collectionRef, placeholder: "e.g. CRC-23328 (if printed)", mono: true, optional: true })}
        {field("deliverToName", "Deliver to (customer)", { max: L.deliverToName })}
        {field("billToName", "Invoice to", { max: L.billToName })}
        {field("accountNo", "Account no", { max: L.accountNo, mono: true })}
      </div>

      {/* Lines */}
      <div>
        <h4 className="text-[11px] font-mono text-ink-muted uppercase tracking-wide mb-2">
          Lines{note.lines.length === 0 && <span className="ml-1 normal-case tracking-normal text-[color:var(--tone-amber-fg)]">· none read</span>}
        </h4>
        <div className={`border rounded overflow-x-auto ${shown?.field === "lines" ? "border-ink-red" : "border-ink-border"}`}>
          <table className="w-full text-sm min-w-[40rem]">
            <thead>
              <tr className="text-left text-[11px] font-mono text-ink-muted uppercase tracking-wide border-b border-ink-border">
                <th className="px-2 py-2 w-28">Product</th>
                <th className="px-2 py-2">Description</th>
                <th className="px-2 py-2 w-20 text-right">Qty</th>
                <th className="px-2 py-2 w-24 text-right">Unit price</th>
                <th className="px-2 py-2 w-16 text-right">Disc %</th>
                <th className="px-2 py-2 w-24 text-right">Nett</th>
                <th className="px-1 py-2 w-8" />
              </tr>
            </thead>
            <tbody>
              {draft.lines.map((l, i) => (
                <tr
                  key={l.key}
                  className={`border-b border-ink-border last:border-0 align-top ${shown?.line === i + 1 ? "bg-ink-red-dim" : ""}`}
                >
                  <td className="px-2 py-1.5">
                    <input value={l.productCode} onChange={(e) => setLine(l.key, { productCode: e.target.value })} maxLength={L.productCode} className={`${cell} font-mono`} aria-label={`Line ${i + 1} product`} />
                  </td>
                  <td className="px-2 py-1.5">
                    <input value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} maxLength={L.description} className={cell} aria-label={`Line ${i + 1} description`} />
                  </td>
                  <td className="px-2 py-1.5">
                    <input value={l.qty} onChange={(e) => setLine(l.key, { qty: e.target.value })} inputMode="decimal" className={`${cell} font-mono text-right`} aria-label={`Line ${i + 1} quantity`} />
                  </td>
                  <td className="px-2 py-1.5">
                    <input value={l.unitPrice} onChange={(e) => setLine(l.key, { unitPrice: e.target.value })} inputMode="decimal" className={`${cell} font-mono text-right`} aria-label={`Line ${i + 1} unit price`} />
                  </td>
                  <td className="px-2 py-1.5">
                    <input value={l.discountPct} onChange={(e) => setLine(l.key, { discountPct: e.target.value })} inputMode="decimal" className={`${cell} font-mono text-right`} aria-label={`Line ${i + 1} discount`} />
                  </td>
                  <td className="px-2 py-1.5">
                    <input value={l.nett} onChange={(e) => setLine(l.key, { nett: e.target.value })} inputMode="decimal" className={`${cell} font-mono text-right`} aria-label={`Line ${i + 1} nett`} />
                  </td>
                  <td className="px-1 py-1.5 text-center">
                    <button onClick={() => removeLine(l.key)} className="act act-icon" aria-label={`Remove line ${i + 1}`} title="Remove line">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button onClick={() => setDraft((d) => ({ ...d, lines: [...d.lines, blankLine()] }))} className="act">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            Add line
          </button>
          <span className="text-[11px] text-ink-muted">Prices are optional — a line without them is not checked against the totals.</span>
        </div>
      </div>

      {/* Totals */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-x-4 gap-y-3">
        {field("subtotal", "Sub total", { inputMode: "decimal", mono: true, placeholder: "0.00" })}
        {field("vatAmount", "VAT", { inputMode: "decimal", mono: true, placeholder: "0.00" })}
        {field("total", "Total", { inputMode: "decimal", mono: true, placeholder: "0.00" })}
      </div>
      {anyNett && (
        <p className="text-[11px] text-ink-muted font-mono -mt-2 flex flex-wrap items-center gap-2">
          The lines&apos; nett add up to {money(Math.round(lineSum * 100) / 100)}
          {!(Math.abs(readAmount(draft.subtotal) - lineSum) <= 0.005) && (
            <button onClick={() => set("subtotal", (Math.round(lineSum * 100) / 100).toFixed(2))} className="act">
              Use as sub total
            </button>
          )}
        </p>
      )}

      {shown && <p className="text-xs font-mono text-ink-red">{shown.text}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={save} disabled={!canSave || saving} className="act act-primary">
          {saving ? "Saving…" : !dirty && note.readError ? "These details are right" : "Save details"}
        </button>
        <button onClick={onCancel} disabled={saving} className="act">
          Cancel
        </button>
      </div>
    </div>
  );
}

// ─── The customer's email ───────────────────────────────────────────────

/**
 * Where the customer's copy of a signed note stands, and the office's Send /
 * Resend. The email goes by itself when the note is signed; this is the
 * fallback for one that failed or had no address.
 */
function CustomerEmail({ id, note, onSent }: { id: string; note: CreditDetail; onSent: () => void }) {
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const status = note.emailStatus ?? "NOT_SENT";

  const send = async () => {
    setSending(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/credit-notes/${id}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: status === "SENT" }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.outcome === "sent") setMessage({ tone: "ok", text: `Emailed to ${data.recipient}.` });
      else setMessage({ tone: "error", text: data.error || "The email could not be sent" });
      onSent();
    } catch {
      setMessage({ tone: "error", text: "Network error" });
    } finally {
      setSending(false);
    }
  };

  // Nothing to send until the signed copy it carries is filed.
  if (!note.signedFilename) {
    return <p className="text-xs text-ink-muted">The customer is emailed the signed copy once it is filed.</p>;
  }

  const problem = status === "FAILED" || status === "NO_EMAIL";
  return (
    <div
      className={`px-3 py-2 rounded border text-xs flex flex-wrap items-center gap-2 ${
        problem ? "bg-ink-amber-dim border-ink-amber/20 text-ink-black" : "border-ink-border text-ink-muted"
      }`}
    >
      <span className="flex-1 min-w-[12rem]">
        {status === "SENT"
          ? `Emailed to ${note.emailRecipient}${note.emailSentAt ? ` · ${ago(note.emailSentAt)}` : ""}`
          : status === "SENDING"
            ? "Emailing the customer…"
            : status === "NO_EMAIL"
              ? `Not emailed: ${note.emailError || "no contact with an email address"}. Add the address to the customer's contact, then send.`
              : status === "FAILED"
                ? `The email to the customer failed: ${note.emailError || "the mail server rejected it"}`
                : "Not emailed to the customer yet."}
        {message && (
          <span className={`block mt-0.5 font-mono ${message.tone === "ok" ? "text-ink-green" : "text-ink-red"}`}>{message.text}</span>
        )}
      </span>
      {/* Shown while SENDING too: a stale claim is re-claimable, a live one answers "being sent". */}
      <button onClick={send} disabled={sending} className={`act ${problem ? "act-amber" : ""}`}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="m22 7-10 5L2 7" />
        </svg>
        {sending ? "Sending…" : status === "SENT" ? "Resend email" : "Send email"}
      </button>
    </div>
  );
}

// ─── Signing off ─────────────────────────────────────────────────────────

/**
 * The dispatcher's sign-off: their typed name and drawn signature, under their
 * own office login. Whatever the check found has to be accepted with a reason
 * — it is printed on the sign-off page with the signature. Or the note is
 * rejected, with a reason, and moved to Rejected/.
 */
function SignOffForm({
  id,
  version,
  issues,
  canSign,
  canCorrect,
  onCorrect,
  onDone,
  onReject,
  busy,
  onStale,
}: {
  id: string;
  /** The note's version this screen shows; a re-read or a correction since is 409 NOTE_CHANGED. */
  version?: string;
  issues: Issue[];
  canSign: boolean;
  canCorrect?: boolean;
  onCorrect?: () => void;
  onDone: () => void;
  onReject: (reason: string) => void;
  busy: boolean;
  /** Reload the note: its invoice warnings changed before it was signed. */
  onStale?: () => void;
}) {
  const padRef = useRef<SignaturePadHandle>(null);
  const [name, setName] = useState("");
  const [ack, setAck] = useState("");
  const [hasSignature, setHasSignature] = useState(false);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  // Only the note's own issues need a reason; the invoice warnings are
  // recorded with the sign-off, never in the way.
  const needReason = issuesNeedingReason(issues);
  const chainWarnings = issues.filter(isChainWarning);
  const ready = canSign && name.trim().length >= 2 && hasSignature && (needReason.length === 0 || ack.trim().length >= 5);

  const sign = async () => {
    const signatureImage = padRef.current?.toDataURL();
    if (!signatureImage) {
      setError("Draw your signature to sign.");
      return;
    }
    setSigning(true);
    setError(null);
    try {
      const res = await fetch(`/api/credit-notes/${id}/sign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          signedByName: name.trim(),
          signatureImage,
          acknowledgement: ack.trim(),
          // What this screen listed: a warning that appeared since is shown
          // before it is recorded as acknowledged (409 WARNINGS_CHANGED).
          shownWarnings: chainWarnings.map((w) => w.message),
          ...(version ? { version } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "The credit note could not be signed");
        if (data.code === "WARNINGS_CHANGED" || data.code === "NOTE_CHANGED") onStale?.();
      } else onDone();
    } catch {
      setError("Network error");
    } finally {
      setSigning(false);
    }
  };

  return (
    <div className="border-t border-ink-border pt-4 space-y-3">
      <h3 className="font-mono text-xs text-ink-muted uppercase tracking-wide">Sign off</h3>
      {!canSign ? (
        <div className="text-sm text-ink-amber space-y-2">
          <p>
            {canCorrect
              ? "This note was not read properly, so it cannot be signed yet. Type in its credit note number (and whatever else is missing), read it again, or reject it."
              : "This note was not read properly, so it cannot be signed. Read it again, or reject it."}
          </p>
          {canCorrect && onCorrect && (
            <button onClick={onCorrect} disabled={busy} className="act act-amber">
              Fill in the details
            </button>
          )}
        </div>
      ) : (
        <>
          {chainWarnings.length > 0 && (
            <div className="text-xs text-ink-black">
              <p className="text-[color:var(--tone-amber-fg)]">Signing records what is known about the invoice now:</p>
              <ul className="list-disc pl-5 mt-0.5 space-y-0.5">
                {chainWarnings.map((w, n) => <li key={n}>{w.message}</li>)}
              </ul>
            </div>
          )}
          {needReason.length > 0 && (
            <label className="block">
              <span className="text-xs text-ink-black">
                The check above found {needReason.length} thing{needReason.length === 1 ? "" : "s"} on the note. Why is it fine to sign anyway?
              </span>
              <textarea
                value={ack}
                onChange={(e) => setAck(e.target.value)}
                rows={2}
                maxLength={600}
                placeholder="e.g. Customer kept one unit; credit agreed with accounts"
                className="mt-1 w-full px-3 py-2 text-sm bg-ink-surface border border-ink-border rounded focus:outline-none focus:border-ink-green resize-y"
              />
            </label>
          )}
          <label className="block">
            <span className="text-xs text-ink-black">Your name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={80}
              placeholder="As it should appear on the sign-off page"
              className="mt-1 w-full sm:w-80 px-3 py-2 text-sm bg-ink-surface border border-ink-border rounded focus:outline-none focus:border-ink-green"
            />
          </label>
          <div className="max-w-md">
            <SignaturePad ref={padRef} onChange={setHasSignature} label="Your signature" placeholder="Sign here" height={130} />
          </div>
          <p className="text-[11px] text-ink-muted">
            Signed under your office login. A sign-off page is added to the credit note, the signed copy is filed in
            Signed/, the original is removed from Originals/ and the customer is emailed the signed copy.
          </p>
          {error && <p className="text-xs font-mono text-ink-red">{error}</p>}
        </>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {canSign && (
          <button
            onClick={sign}
            disabled={!ready || signing || busy}
            className="act act-primary"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
            {signing ? "Signing…" : "Sign credit note"}
          </button>
        )}
        {!rejecting ? (
          <button
            onClick={() => setRejecting(true)}
            disabled={signing || busy}
            className="act act-danger"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
            </svg>
            Reject…
          </button>
        ) : (
          <div className="w-full flex flex-wrap items-center gap-2">
            <input
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              maxLength={600}
              placeholder="Why it will not be signed (moved to Rejected/)"
              className="flex-1 min-w-[14rem] px-3 py-2 text-sm bg-ink-surface border border-ink-border rounded focus:outline-none focus:border-ink-red"
            />
            <button
              onClick={() => onReject(rejectReason.trim())}
              disabled={rejectReason.trim().length < 3 || busy}
              className="act act-red"
            >
              Reject credit note
            </button>
            <button onClick={() => setRejecting(false)} className="act">
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
