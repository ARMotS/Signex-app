/**
 * The Exceptions screen: everything in the invoice → collection → credit note
 * chain that someone in the office has to act on, in one place, with counts.
 *
 * Each list reads this scope only (the scoped client). A SUPER_ADMIN sees one
 * branch at a time through the scope switcher, as everywhere else — never two
 * scopes mixed in one list.
 *
 * Collections outlive their trips (detached at completion), so every list
 * below covers live AND closed-out collections without reading the archive.
 *
 * A credit note is linked to the invoice it credits, never to a collection, so
 * "credited" is decided by invoice: a credit return counts as credited once a
 * signed note names its invoice.
 */

import { scopedPrisma } from "./db-scoped";
import { returnCredited } from "./invoice-chain";
import { readUncreditedAlertDays } from "./config";

export type ExceptionKey =
  | "uncredited"
  | "note_no_collection"
  | "note_unknown_invoice"
  | "stub_invoice"
  | "not_as_listed"
  | "failed_collection"
  | "notes_to_sign";

export interface ExceptionRow {
  /** A stable key for the row. */
  id: string;
  kind: "collection" | "credit_note";
  /** The record's own number: a collection no or a credit note no. */
  number: string | null;
  collectionType?: string;
  originalInvoiceNo?: string | null;
  invoiceNo?: string | null;
  customer: string | null;
  /** The date the row is about (collected, received…), ISO. */
  date: string | null;
  detail: string;
  /** Where the office acts on it. */
  href: string;
  /** For tinting: the record's own status. */
  status: string;
}

export interface ExceptionList {
  key: ExceptionKey;
  title: string;
  description: string;
  count: number;
  rows: ExceptionRow[];
}

/** Rows shown per list. The count is always the full count. */
const ROWS_PER_LIST = 100;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function loadExceptions(
  tenantId: string,
  { from, to, rowsPerList = ROWS_PER_LIST }: { from?: Date; to?: Date; rowsPerList?: number } = {}
): Promise<{ lists: ExceptionList[]; uncreditedDays: number }> {
  const db = scopedPrisma(tenantId);
  const uncreditedDays = await readUncreditedAlertDays(tenantId);
  const cutoff = new Date(Date.now() - uncreditedDays * 86_400_000);
  const inRange = (d: Date | null) => (!from || (d && d >= from)) && (!to || (d && d <= to));

  const collectionSelect = {
    id: true,
    collectionNo: true,
    type: true,
    status: true,
    originalInvoiceNo: true,
    invoiceId: true,
    invoiceNoNormalized: true,
    customerName: true,
    collectedAt: true,
    createdAt: true,
    hasVariance: true,
    exceptionReason: true,
    failReason: true,
    tripSheetId: true,
    stop: { select: { customerName: true } },
  } as const;

  const [collections, notes, stubInvoices] = await Promise.all([
    db.collection.findMany({
      where: {
        OR: [{ status: { in: ["COLLECTED", "PARTIAL", "NOT_AVAILABLE"] } }, { hasVariance: true }],
      },
      select: collectionSelect,
      orderBy: { createdAt: "desc" },
      take: 2000,
    }),
    db.creditNote.findMany({
      where: { status: { not: "REJECTED" } },
      select: {
        id: true,
        creditNo: true,
        invoiceNo: true,
        invoiceId: true,
        invoiceNoNormalized: true,
        status: true,
        deliverToName: true,
        billToName: true,
        creditDate: true,
        createdAt: true,
        issues: true,
      },
      orderBy: { createdAt: "desc" },
      take: 2000,
    }),
    db.invoice.findMany({ where: { isStub: true }, select: { id: true } }),
  ]);

  // Invoices a signed credit note names, by registry row and by number — for
  // these collections only, read apart from `notes` (capped at the newest
  // 2000): an older signed note must still count as having credited.
  const crIds = [...new Set(collections.map((c) => c.invoiceId).filter((id): id is string => !!id))];
  const crKeys = [...new Set(collections.map((c) => c.invoiceNoNormalized).filter((k): k is string => !!k))];
  const signedNotes =
    crIds.length || crKeys.length
      ? await db.creditNote.findMany({
          where: {
            status: "SIGNED",
            OR: [
              ...(crIds.length ? [{ invoiceId: { in: crIds } }] : []),
              ...(crKeys.length ? [{ invoiceNoNormalized: { in: crKeys } }] : []),
            ],
          },
          select: { invoiceId: true, invoiceNoNormalized: true, signedAt: true },
        })
      : [];
  // The latest signing on each invoice, by registry row and by number.
  const latestById = new Map<string, Date>();
  const latestByKey = new Map<string, Date>();
  const later = (map: Map<string, Date>, k: string | null, at: Date | null) => {
    if (!k || !at) return;
    const was = map.get(k);
    if (!was || at > was) map.set(k, at);
  };
  for (const n of signedNotes) {
    later(latestById, n.invoiceId, n.signedAt);
    later(latestByKey, n.invoiceNoNormalized, n.signedAt);
  }
  const stubIds = new Set(stubInvoices.map((i) => i.id));

  type C = (typeof collections)[number];
  const customerOf = (c: C) => c.stop?.customerName ?? c.customerName ?? null;
  const collectionHref = (c: C) =>
    c.invoiceId ? `/invoices/${c.invoiceId}` : c.tripSheetId ? "/trip-sheet" : "/collections";
  const collectionRow = (c: C, detail: string, href?: string): ExceptionRow => ({
    id: `c-${c.id}`,
    kind: "collection",
    number: c.collectionNo,
    collectionType: c.type,
    originalInvoiceNo: c.originalInvoiceNo,
    customer: customerOf(c),
    date: iso(c.collectedAt ?? c.createdAt),
    detail,
    href: href ?? collectionHref(c),
    status: c.status,
  });
  const isCR = (c: C) => c.type === "CREDIT_RETURN" && !!c.originalInvoiceNo;
  const came = (c: C) => c.status === "COLLECTED" || c.status === "PARTIAL";
  // Covered by a note signed after it came back (returnCredited): a second
  // return on an invoice credited before it is still waiting.
  const credited = (c: C) => {
    const a = c.invoiceId ? latestById.get(c.invoiceId) : undefined;
    const b = c.invoiceNoNormalized ? latestByKey.get(c.invoiceNoNormalized) : undefined;
    const last = a && b ? (a > b ? a : b) : (a ?? b ?? null);
    return returnCredited(c.collectedAt, last);
  };
  const scoped = collections.filter((c) => inRange(c.collectedAt ?? c.createdAt));

  type N = (typeof notes)[number];
  const noteRow = (n: N, detail: string): ExceptionRow => ({
    id: `n-${n.id}`,
    kind: "credit_note",
    number: n.creditNo,
    invoiceNo: n.invoiceNo,
    customer: n.deliverToName ?? n.billToName ?? null,
    date: iso(n.creditDate ?? n.createdAt),
    detail,
    href: `/credits?note=${n.id}`,
    status: n.status,
  });
  const scopedNotes = notes.filter((n) => inRange(n.creditDate ?? n.createdAt));
  const codesOf = (n: N) => new Set(((n.issues as unknown as { code: string }[] | null) ?? []).map((i) => i.code));

  const list = (key: ExceptionKey, title: string, description: string, rows: ExceptionRow[]): ExceptionList => ({
    key,
    title,
    description,
    count: rows.length,
    rows: rows.slice(0, rowsPerList),
  });

  const days = (d: Date | null) => (d ? Math.floor((Date.now() - d.getTime()) / 86_400_000) : 0);

  const lists: ExceptionList[] = [
    list(
      "uncredited",
      `Collected, not credited after ${uncreditedDays} days`,
      "Credit returns that came back, with no signed credit note against their invoice.",
      scoped
        .filter((c) => isCR(c) && came(c) && !credited(c) && c.collectedAt && c.collectedAt < cutoff)
        .map((c) => collectionRow(c, `${days(c.collectedAt)} days since collection`))
    ),
    list(
      "note_no_collection",
      "Credit notes with no collection",
      "No credit return has been recorded against the invoice these notes credit.",
      scopedNotes
        .filter((n) => codesOf(n).has("NO_COLLECTION"))
        .map((n) => noteRow(n, n.status === "SIGNED" ? "Signed with no collection on the invoice" : "No collection on the invoice"))
    ),
    list(
      "note_unknown_invoice",
      "Credit notes: invoice not on record",
      "The invoice these notes credit is not in Signex's invoice register.",
      scopedNotes.filter((n) => !n.invoiceId).map((n) => noteRow(n, n.invoiceNo ? `Invoice ${n.invoiceNo} not on record` : "Invoice number not read"))
    ),
    list(
      "stub_invoice",
      "Collections against invoices with no PDF",
      "The invoice PDF was never received; Signex holds the number only.",
      scoped.filter((c) => c.invoiceId && stubIds.has(c.invoiceId)).map((c) => collectionRow(c, "Invoice PDF never received"))
    ),
    list(
      "not_as_listed",
      "Collections not as listed",
      "The driver recorded something different from the lines booked in Signex.",
      scoped.filter((c) => c.hasVariance).map((c) => collectionRow(c, c.exceptionReason ?? "Not as listed"))
    ),
    list(
      "failed_collection",
      "Failed collections needing rebooking",
      "The goods were not available at the door.",
      scoped.filter((c) => c.status === "NOT_AVAILABLE").map((c) => collectionRow(c, c.exceptionReason ?? c.failReason ?? "Not available"))
    ),
    list(
      "notes_to_sign",
      "Credit notes waiting for signature",
      "Read and checked; waiting for the dispatcher's sign-off.",
      scopedNotes
        .filter((n) => n.status === "RECEIVED" || n.status === "NEEDS_REVIEW")
        .map((n) => noteRow(n, n.status === "NEEDS_REVIEW" ? "Needs review before signing" : "Ready to sign"))
    ),
  ];

  return { lists, uncreditedDays };
}

/** The lists as one CSV for download (header, then a row per exception). */
export function exceptionsCsv(lists: ExceptionList[]): string {
  const cell = (v: string | null | undefined) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [["List", "Kind", "Number", "Invoice", "Customer", "Date", "Detail", "Status"].join(",")];
  for (const l of lists) {
    for (const r of l.rows) {
      lines.push(
        [l.title, r.kind === "collection" ? "Collection" : "Credit note", r.number, r.originalInvoiceNo ?? r.invoiceNo, r.customer, r.date?.slice(0, 10), r.detail, r.status]
          .map(cell)
          .join(",")
      );
    }
  }
  return `﻿${lines.join("\r\n")}\r\n`;
}
