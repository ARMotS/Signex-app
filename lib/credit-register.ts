/**
 * The credit register: one row per signed credit note, with the invoice it
 * credits and the credit returns recorded against that invoice — the
 * invoice → collection → credit note chain, as a spreadsheet accounts can
 * reconcile from. Written into a backup beside the signed credit notes.
 *
 * Built from the database (scoped), never from the PDFs. A note is linked to
 * its invoice only; the collections are the invoice's, for reference.
 */

import { scopedPrisma } from "./db-scoped";
import { collectionsAsAtSigning, type CreditIssue } from "./credit-note";

export interface CreditRegisterRow {
  creditNo: string;
  creditDate: string;
  invoiceNo: string;
  invoiceDate: string;
  customer: string;
  accountNo: string;
  collections: string;
  collectedOn: string;
  itemsCredited: string;
  subtotal: string;
  vat: string;
  total: string;
  signedBy: string;
  signedByLogin: string;
  signedAt: string;
  acceptedIssues: string;
  reason: string;
  signedFile: string;
}

const COLUMNS: [keyof CreditRegisterRow, string][] = [
  ["creditNo", "Credit note"],
  ["creditDate", "Credit date"],
  ["invoiceNo", "Invoice"],
  ["invoiceDate", "Invoice date"],
  ["customer", "Customer"],
  ["accountNo", "Account"],
  ["collections", "Collections on invoice"],
  ["collectedOn", "Collected on"],
  ["itemsCredited", "Items credited"],
  ["subtotal", "Sub total"],
  ["vat", "VAT"],
  ["total", "Total"],
  ["signedBy", "Signed by"],
  ["signedByLogin", "Office login"],
  ["signedAt", "Signed at"],
  ["acceptedIssues", "Accepted despite"],
  ["reason", "Reason"],
  ["signedFile", "Signed file"],
];

/**
 * CSV with a header row. Every cell is quoted when it holds a comma, quote or
 * line break, and a cell starting with = + - @ is prefixed with ' so a
 * spreadsheet never runs it as a formula (a customer name is free text).
 */
export function creditRegisterCsv(rows: CreditRegisterRow[]): string {
  const cell = (v: string) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [COLUMNS.map(([, h]) => cell(h)).join(",")];
  for (const row of rows) lines.push(COLUMNS.map(([k]) => cell(row[k])).join(","));
  // BOM so Excel opens it as UTF-8 (customer names carry accents).
  return `﻿${lines.join("\r\n")}\r\n`;
}

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "");
const money = (d: unknown) => (d === null || d === undefined ? "" : Number(d).toFixed(2));

/** Register rows for the signed credit notes filed under these names, in this scope only. */
export async function creditRegisterRows(tenantId: string, signedFilenames: string[]): Promise<CreditRegisterRow[]> {
  if (signedFilenames.length === 0) return [];
  const db = scopedPrisma(tenantId);
  const notes = await db.creditNote.findMany({
    where: { status: "SIGNED", signedFilename: { in: signedFilenames } },
    include: {
      invoice: { select: { invoiceDate: true } },
      lines: { orderBy: { lineNo: "asc" } },
    },
    orderBy: [{ creditDate: "asc" }, { creditNo: "asc" }],
  });

  // The credit returns against these notes' invoices — one query — each
  // note then showing them as they stood when it was signed (as its signed
  // copy does), never a return that came back since.
  const invoiceIds = [...new Set(notes.map((n) => n.invoiceId).filter((v): v is string => !!v))];
  const keys = [...new Set(notes.map((n) => n.invoiceNoNormalized).filter((v): v is string => !!v))];
  const collections =
    invoiceIds.length || keys.length
      ? await db.collection.findMany({
          where: {
            type: "CREDIT_RETURN",
            OR: [
              ...(invoiceIds.length ? [{ invoiceId: { in: invoiceIds } }] : []),
              ...(keys.length ? [{ invoiceNoNormalized: { in: keys } }] : []),
            ],
          },
          select: {
            id: true,
            collectionNo: true,
            status: true,
            collectedAt: true,
            createdAt: true,
            updatedAt: true,
            invoiceId: true,
            invoiceNoNormalized: true,
          },
          orderBy: [{ collectedAt: "asc" }, { createdAt: "asc" }],
        })
      : [];
  const againstNote = (n: (typeof notes)[number]) =>
    collectionsAsAtSigning(
      collections.filter(
        (c) =>
          (!!n.invoiceId && c.invoiceId === n.invoiceId) ||
          (!!n.invoiceNoNormalized && c.invoiceNoNormalized === n.invoiceNoNormalized)
      ),
      n.signedAt ?? new Date()
    ).filter((c) => c.status === "COLLECTED" || c.status === "PARTIAL");

  return notes.map((n) => {
    const cols = againstNote(n);
    return {
      creditNo: n.creditNo ?? "",
      creditDate: day(n.creditDate),
      invoiceNo: n.invoiceNo ?? "",
      invoiceDate: day(n.invoice?.invoiceDate),
      customer: n.deliverToName ?? n.billToName ?? "",
      accountNo: n.accountNo ?? "",
      collections: cols.map((c) => c.collectionNo).join("; "),
      collectedOn: cols.map((c) => day(c.collectedAt)).filter(Boolean).join("; "),
      itemsCredited: n.lines
        .map((l) => `${Number(l.qty)} x ${l.productCode ?? l.description}`)
        .join("; "),
      subtotal: money(n.subtotal),
      vat: money(n.vatAmount),
      total: money(n.total),
      signedBy: n.signedByName ?? "",
      signedByLogin: n.signedByLogin ?? "",
      signedAt: n.signedAt?.toISOString() ?? "",
      acceptedIssues: ((n.acknowledgedIssues as unknown as CreditIssue[] | null) ?? []).map((i) => i.message).join(" | "),
      reason: n.acknowledgement ?? "",
      signedFile: n.signedFilename ?? "",
    };
  });
}
