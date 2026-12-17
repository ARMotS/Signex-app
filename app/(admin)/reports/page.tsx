"use client";

import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import PageHeader from "@/components/ui/PageHeader";
import { currentMonth, parseReportMonth, previousMonth } from "@/lib/report-month";

/**
 * Month-end report: invoices, collections, courier sheets and credit notes for
 * one month across branches, read from each branch's own records (never its
 * folders), downloaded as one Excel workbook. A COMPANY_ADMIN sees its
 * allocated branches; the SUPER_ADMIN every branch, grouped by company.
 * Read-only: anything that needs fixing is fixed inside the branch.
 */

interface BranchMonthSummary {
  tenantId: string;
  name: string;
  companyName: string | null;
  /** Could not be read: every figure is unknown (n/a), not zero. */
  failed?: boolean;
  invoices: { total: number; signed: number | null; byCourier: number; credited: number; undated: number };
  collections: { total: number; collected: number; partial: number; notCollected: number; creditReturns: number; uplifts: number };
  courier: { sheets: number; invoices: number; parcels: number; confirmed: number; awaitingConfirmation: number };
  credits: {
    total: number;
    signed: number;
    awaitingSignOff: number;
    rejected: number;
    value: number;
    invoiceNotInSignex: number;
    undated: number;
  };
  notes: string[];
}

/** A branch the caller may report on, labelled as the report labels it. */
interface BranchOption {
  tenantId: string;
  name: string;
  companyName: string | null;
}

interface Column {
  group: string;
  header: string;
  get: (s: BranchMonthSummary) => number | null;
  money?: boolean;
}

// The same figures as the workbook's Summary sheet (lib/month-end-report.ts).
const RAW_COLUMNS: Column[] = [
  { group: "Invoices", header: "Total", get: (s) => s.invoices.total },
  { group: "Invoices", header: "Signed", get: (s) => s.invoices.signed },
  { group: "Invoices", header: "Courier", get: (s) => s.invoices.byCourier },
  { group: "Invoices", header: "Credited", get: (s) => s.invoices.credited },
  { group: "Collections", header: "Total", get: (s) => s.collections.total },
  { group: "Collections", header: "Collected", get: (s) => s.collections.collected },
  { group: "Collections", header: "Partial", get: (s) => s.collections.partial },
  { group: "Collections", header: "Not coll.", get: (s) => s.collections.notCollected },
  { group: "Courier", header: "Sheets", get: (s) => s.courier.sheets },
  { group: "Courier", header: "Invoices", get: (s) => s.courier.invoices },
  { group: "Courier", header: "Parcels", get: (s) => s.courier.parcels },
  { group: "Courier", header: "Confirmed", get: (s) => s.courier.confirmed },
  { group: "Credit notes", header: "Total", get: (s) => s.credits.total },
  { group: "Credit notes", header: "Signed", get: (s) => s.credits.signed },
  { group: "Credit notes", header: "To sign", get: (s) => s.credits.awaitingSignOff },
  { group: "Credit notes", header: "Value", get: (s) => s.credits.value, money: true },
];

/** A branch that could not be read gives no figure: n/a, never 0. */
const COLUMNS: Column[] = RAW_COLUMNS.map((c) => ({ ...c, get: (s) => (s.failed ? null : c.get(s)) }));

const GROUPS = [...new Set(COLUMNS.map((c) => c.group))];

const th = "px-1.5 py-2 text-[11px] font-mono font-normal text-ink-muted uppercase tracking-wide";
const td = "px-1.5 py-2.5 text-sm font-mono";

// Amounts as the Credits page writes them (115.00), with a thousands space for
// big totals — non-breaking, so a figure never wraps onto two lines.
const withSpaces = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");

function show(v: number | null, isMoney?: boolean): string {
  if (v === null) return "n/a";
  if (!isMoney) return withSpaces(String(v));
  const [whole, cents] = v.toFixed(2).split(".");
  return `${withSpaces(whole)}.${cents}`;
}

/** n/a when any branch cannot give the figure: a total of the others would read as fact. */
function sum(rows: BranchMonthSummary[], get: (s: BranchMonthSummary) => number | null): number | null {
  let total = 0;
  for (const r of rows) {
    const v = get(r);
    if (v === null) return null;
    total += v;
  }
  return Math.round(total * 100) / 100;
}

/** False on the server and while hydrating, true after: the calendar month is the browser's to decide. */
const noSubscribe = () => () => {};
const useMounted = () => useSyncExternalStore(noSubscribe, () => true, () => false);

/** This month, on this device's calendar: the latest that can be reported on. */
const thisMonth = () => currentMonth(new Date(), new Date().getTimezoneOffset());
/** The month just closed, on this device's calendar. */
const lastMonth = () => previousMonth(new Date(), new Date().getTimezoneOffset());

/**
 * The answer's JSON, or a plain error when it is not JSON: a request the
 * platform cut off (504) answers with an HTML page, not our error body.
 */
async function answerOf(res: Response, fallback: string): Promise<Record<string, unknown>> {
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.ok && data) return data;
  const message = typeof data?.error === "string" ? data.error : null;
  if (message) throw new Error(message);
  throw new Error(res.status === 504 ? "The report took too long. Choose fewer branches and try again." : fallback);
}

/** fetch rejects with a TypeError when no answer came, in the browser's own words ("Failed to fetch"). */
const messageOf = (e: unknown) =>
  e instanceof Error && !(e instanceof TypeError) ? e.message : "Could not reach Signex. Check your connection and try again.";

/**
 * The viewer's clock, for the request: the zone by name, so a month on the
 * other side of a clock change is cut at its own midnight, and today's offset
 * for a browser that cannot name its zone.
 */
function clockParams(): Record<string, string> {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { tzOffset: String(new Date().getTimezoneOffset()), ...(tz && { tz }) };
}

const BRANCH_GONE = "A branch you picked is no longer yours to report on. Showing every branch again.";

export default function MonthEndReportPage() {
  const mounted = useMounted();
  // Until someone picks, the month just closed — worked out in the browser
  // (the server's clock is UTC, and near midnight at a month's turn the two
  // would disagree while hydrating).
  const [picked, setPicked] = useState<string | null>(null);
  const month = picked ?? (mounted ? lastMonth() : "");
  const [label, setLabel] = useState("");
  /** Every branch the caller may report on (the chips), whichever were read. */
  const [available, setAvailable] = useState<BranchOption[] | null>(null);
  /** The branches read for the figures on screen: the chosen ones, or all. */
  const [branches, setBranches] = useState<BranchMonthSummary[] | null>(null);
  /** The month + branches the figures on screen are for: Download follows them, never a request still loading. */
  const [loadedKey, setLoadedKey] = useState("");
  /** Only the latest request may set the screen: an earlier one answering late is ignored. */
  const latest = useRef(0);
  /** After the first load, a change waits a moment: a run of clicks, or a year being typed, is one read. */
  const asked = useRef(false);
  /** Null: every branch. */
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");
  /** Why the picked branches changed by themselves. Kept apart from `error`, which the reload that follows clears. */
  const [notice, setNotice] = useState("");

  const chosenKey = chosen ? [...chosen].sort().join(",") : "";
  const key = `${month}|${chosenKey}`;

  const load = useCallback(
    (m: string, ids: string) => {
      // Loading is set by whoever changed the month or branches, not here: no
      // state is set synchronously inside the effect that calls this.
      // A year half typed ("0002-11") is not asked for: the server's own rule.
      if (!parseReportMonth(m)) return;
      asked.current = true;
      const mine = ++latest.current;
      let reloading = false;
      const params = new URLSearchParams({ month: m, ...clockParams() });
      // Only the chosen branches are read: "Choose fewer branches" has to mean fewer reads.
      if (ids) params.set("branches", ids);
      fetch(`/api/reports/month-end?${params}`)
        .then(async (res) => {
          if (mine !== latest.current) return;
          if (res.status === 404 && ids) {
            // A branch picked earlier is no longer the caller's: back to every
            // branch, which loads again by itself.
            reloading = true;
            setNotice(BRANCH_GONE);
            setChosen(null);
            return;
          }
          const data = await answerOf(res, "Could not load the report");
          if (mine !== latest.current) return;
          const options = data.available as BranchOption[];
          setAvailable(options);
          setBranches(data.branches as BranchMonthSummary[]);
          setLabel(String(data.label ?? ""));
          setLoadedKey(`${m}|${ids}`);
          setError("");
        })
        .catch((e) => {
          if (mine !== latest.current) return;
          // Never leave other figures on screen under this month.
          setBranches(null);
          setLoadedKey("");
          setError(messageOf(e));
        })
        .finally(() => {
          if (mine === latest.current && !reloading) setLoading(false);
        });
    },
    []
  );

  useEffect(() => {
    const timer = setTimeout(() => load(month, chosenKey), asked.current ? 400 : 0);
    return () => clearTimeout(timer);
  }, [month, chosenKey, load]);

  const pick = (next: Set<string> | null) => {
    setLoading(true);
    setNotice("");
    setChosen(next);
  };
  const retry = () => {
    setLoading(true);
    setError("");
    load(month, chosenKey);
  };
  // From "All branches", a branch picks just that one; after that each click
  // adds or drops one. None left, or every one picked, is "All branches" again.
  const toggle = (id: string) => {
    const next = new Set(chosen ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    pick(next.size === 0 || next.size === (available ?? []).length ? null : next);
  };

  // Grouped by company (one group for a company admin); no company last.
  const groups = new Map<string, BranchOption[]>();
  for (const b of available ?? []) {
    const group = b.companyName ?? "";
    groups.set(group, [...(groups.get(group) ?? []), b]);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const showCompany = groups.size > 1;

  // Rows in the chips' order: company, then branch.
  const position = new Map(ordered.flatMap(([, list]) => list).map((b, i) => [b.tenantId, i]));
  const shown = [...(branches ?? [])].sort((a, b) => (position.get(a.tenantId) ?? 0) - (position.get(b.tenantId) ?? 0));

  // The same note in several branches is one line naming them all.
  const noteBranches = new Map<string, string[]>();
  for (const b of shown) for (const n of b.notes) noteBranches.set(n, [...(noteBranches.get(n) ?? []), b.name]);
  const notes = [...noteBranches.entries()].map(([note, names]) => ({ note, branches: names }));

  const download = async () => {
    setDownloading(true);
    setError("");
    setNotice("");
    try {
      const params = new URLSearchParams({ month, ...clockParams(), format: "xlsx" });
      if (chosenKey) params.set("branches", chosenKey);
      const res = await fetch(`/api/reports/month-end?${params}`);
      if (res.status === 404 && chosenKey) {
        pick(null);
        setNotice(BRANCH_GONE);
        return;
      }
      if (!res.ok) await answerOf(res, "Could not build the workbook");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `signex-month-end-${month}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="max-w-7xl">
      <PageHeader
        title="Month-end report"
        description="Invoices, collections, courier sheets and credit notes for one month, across your branches, as one Excel workbook. Read from each branch's records; no folder is touched."
        actions={
          <>
            <label className="sr-only" htmlFor="report-month">
              Month
            </label>
            <input
              id="report-month"
              type="month"
              value={month}
              max={mounted ? thisMonth() : undefined}
              onChange={(e) => {
                if (!e.target.value) return;
                // A year half typed loads nothing, so nothing is loading.
                setLoading(parseReportMonth(e.target.value) !== null);
                setNotice("");
                setPicked(e.target.value);
              }}
              className="h-6 px-2 text-[11px] font-mono border border-ink-border rounded-md bg-white"
            />
            <button
              type="button"
              className="act act-primary"
              onClick={download}
              disabled={downloading || loading || loadedKey !== key || shown.length === 0}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
              </svg>
              {downloading ? "Preparing…" : "Download Excel"}
            </button>
          </>
        }
      />

      {error && <p role="alert" className="text-sm font-mono text-ink-red mb-3">{error}</p>}
      {notice && <p role="status" className="text-sm font-mono text-ink-black mb-3">{notice}</p>}
      {/* Nothing loaded, or a branch that could not be read: the same month again. */}
      {!loading && parseReportMonth(month) && ((error && !branches) || shown.some((b) => b.failed)) && (
        <button type="button" className="act mb-3" onClick={retry}>
          Try again
        </button>
      )}

      {available && available.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5" aria-label="Branches in the report">
          <button type="button" className={`act ${chosen === null ? "act-on" : ""}`} onClick={() => chosen !== null && pick(null)}>
            All branches
          </button>
          {ordered.map(([company, list]) => (
            <Fragment key={company || "none"}>
              {showCompany && <span className="text-[11px] font-mono text-ink-muted uppercase tracking-wide ml-2">{company || "No company"}</span>}
              {list.map((b) => (
                <button
                  key={b.tenantId}
                  type="button"
                  aria-pressed={chosen !== null && chosen.has(b.tenantId)}
                  className={`act ${chosen !== null && chosen.has(b.tenantId) ? "act-on" : ""}`}
                  onClick={() => toggle(b.tenantId)}
                >
                  {b.name}
                </button>
              ))}
            </Fragment>
          ))}
        </div>
      )}

      {!branches ? (
        <p className="text-sm font-mono text-ink-muted py-8 text-center">{loading ? "Loading…" : ""}</p>
      ) : (available ?? []).length === 0 ? (
        <div className="bg-ink-card border border-ink-border rounded px-5 py-8 text-center">
          <p className="text-sm font-mono text-ink-black">No branches to report on yet.</p>
        </div>
      ) : (
        <div className={loading ? "opacity-60" : ""}>
          <p className="text-[11px] font-mono text-ink-muted uppercase tracking-wide mb-2">
            {label} · {shown.length} branch{shown.length === 1 ? "" : "es"}
          </p>
          {/* The table needs about 1400px of window beside the sidebar; below that (laptops, small windows, phones) the same figures as cards, never a sideways scroll. */}
          <div className="min-[1400px]:hidden grid gap-3 md:grid-cols-2">
            {/* The total first: on a phone it would otherwise sit under every branch. */}
            {shown.length > 1 && <BranchCard title="Total" strong value={(c) => sum(shown, c.get)} />}
            {shown.map((b) => (
              <BranchCard key={b.tenantId} title={b.name} subtitle={showCompany ? b.companyName : null} value={(c) => c.get(b)} />
            ))}
          </div>
          <div className="hidden min-[1400px]:block bg-ink-card border border-ink-border rounded">
            <table className="w-full">
              <thead>
                <tr className="text-left">
                  <th className={th} />
                  {GROUPS.map((g) => (
                    <th key={g} colSpan={COLUMNS.filter((c) => c.group === g).length} className={`${th} text-center border-l border-ink-border`}>
                      {g}
                    </th>
                  ))}
                </tr>
                <tr className="border-b border-ink-border text-left">
                  <th className={th}>Branch</th>
                  {COLUMNS.map((c, i) => (
                    <th
                      key={`${c.group}-${c.header}`}
                      className={`${th} text-right ${i === 0 || COLUMNS[i - 1].group !== c.group ? "border-l border-ink-border" : ""}`}
                    >
                      {c.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((b) => (
                  <tr key={b.tenantId} className="border-b border-ink-border">
                    <td className={`${td} text-ink-black whitespace-nowrap`}>
                      {b.name}
                      {showCompany && b.companyName && <span className="block text-[11px] text-ink-muted">{b.companyName}</span>}
                    </td>
                    {COLUMNS.map((c, i) => (
                      <td
                        key={`${c.group}-${c.header}`}
                        className={`${td} text-right ${i === 0 || COLUMNS[i - 1].group !== c.group ? "border-l border-ink-border" : ""} ${c.get(b) === null ? "text-ink-muted" : ""}`}
                      >
                        {show(c.get(b), c.money)}
                      </td>
                    ))}
                  </tr>
                ))}
                {shown.length > 1 && (
                  <tr className="bg-ink-surface/50">
                    <td className={`${td} text-ink-black font-medium`}>Total</td>
                    {COLUMNS.map((c, i) => (
                      <td
                        key={`${c.group}-${c.header}`}
                        className={`${td} text-right font-medium ${i === 0 || COLUMNS[i - 1].group !== c.group ? "border-l border-ink-border" : ""}`}
                      >
                        {show(sum(shown, c.get), c.money)}
                      </td>
                    ))}
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-xs font-mono text-ink-muted mt-2">
            Each record counts in the month of its own date: invoice date, the day it was collected, the courier handover, the credit date.
            Credit value includes VAT and leaves out rejected notes.
          </p>
          {notes.length > 0 && (
            <div className="mt-4 bg-ink-card border border-ink-border rounded px-4 py-3">
              <p className="text-[11px] font-mono text-ink-muted uppercase tracking-wide mb-1.5">To know</p>
              <ul className="space-y-1">
                {notes.map((n) => (
                  <li key={n.note} className="text-xs font-mono text-ink-black">
                    <span className="text-ink-muted">
                      {n.branches.length === shown.length && shown.length > 1 ? "Every branch" : n.branches.join(", ")}:
                    </span>{" "}
                    {n.note}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** One branch (or the total) as a card: the table's four groups, each a row of figures. */
function BranchCard({
  title,
  subtitle,
  strong,
  value,
}: {
  title: string;
  subtitle?: string | null;
  strong?: boolean;
  value: (c: Column) => number | null;
}) {
  return (
    <div className={`border border-ink-border rounded px-4 py-3 ${strong ? "bg-ink-surface/50" : "bg-ink-card"}`}>
      <p className={`text-sm font-mono text-ink-black ${strong ? "font-medium" : ""}`}>
        {title}
        {subtitle && <span className="text-[11px] text-ink-muted ml-2">{subtitle}</span>}
      </p>
      <dl className="mt-2 space-y-2">
        {GROUPS.map((g) => (
          <div key={g}>
            <dt className="text-[11px] font-mono text-ink-muted uppercase tracking-wide">{g}</dt>
            <dd className="grid grid-cols-4 gap-2 mt-0.5">
              {COLUMNS.filter((c) => c.group === g).map((c) => {
                const v = value(c);
                return (
                  <span key={c.header} className="min-w-0">
                    <span className="block text-[10px] font-mono text-ink-muted truncate">{c.header}</span>
                    <span className={`block text-sm font-mono ${v === null ? "text-ink-muted" : "text-ink-black"} ${strong ? "font-medium" : ""}`}>
                      {show(v, c.money)}
                    </span>
                  </span>
                );
              })}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
