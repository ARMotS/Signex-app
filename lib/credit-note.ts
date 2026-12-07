/**
 * Read a credit note off its PDF, check its figures, and say what Signex knows
 * about the invoice it credits (lib/credit-warnings.ts). A note is linked to
 * its invoice only — never to a collection.
 *
 * The client's credit notes come out of the same accounting system as its
 * invoices (CR-407712-C007H014), so they carry a text layer and are read by
 * POSITION, with no AI call:
 *
 *   Inv No. 384281
 *   CR NOTE 407712
 *   Account no   Order no   Order date   Branch   Invoice date
 *   C007H014     SCR        19/07/2024   C1       16/10/2026      ← the credit's date
 *
 * The later layout (CR-407710) drops "Inv No." and prints the invoice as a
 * column of that heading row instead — "Invoice no" over 130522, between
 * Order date and Branch. Both are read (readInvoiceRef).
 *   Product no · (short name) · Bin · Description · Qty · Unit Price · Disc % · Nett
 *   618ABG   BATTERY   FLOOR   BATT BM-618B41LB1 41AH 360CCA   1   720.00   0   720.00
 *   Other: 618AB,,,,               Brand: UNITECH 12M WO        Uom: EACH   ← ignored
 *                                                 SUB TOTAL   720.00
 *                                                 TOTAL VAT   108.00
 *                                                 TOTAL     R 828.00
 *
 * Some notes carry no labelled invoice at all and name what they credit in a
 * free-text line instead — "RFC INV 639568 CRC-23328" beside the totals. That
 * gives the invoice and, there, the collection sheet (readReferences). The
 * collection is kept as printed (collectionRef), for reference only. The
 * amounts are checked against the note's own totals, which is what proves
 * every line was read.
 *
 * Pure apart from the PDF extraction and the Claude call — the tests drive
 * readCreditNoteFromPages, checkCreditFigures and assessCreditNote directly.
 */

import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import {
  extractPageItems,
  firstLineUnder,
  parseInvoiceDate,
  readHeaderFromItems,
  segmentLines,
  textBeside,
  valueUnder,
  type TextItem,
} from "./invoice-header";
import { toCells, toRows } from "./collection-sheet";
import {
  LINE_REACH_DOWN,
  LINE_REACH_UP,
  findColumns,
  readTable,
  readTotals,
  round2,
  tableBody,
} from "./document-table";
import { customerMismatch } from "./invoice-registry";

export interface CreditLineRead {
  lineNo: number;
  productCode: string | null;
  shortName: string | null;
  bin: string | null;
  description: string;
  qty: number;
  unitPrice: number | null;
  discountPct: number | null;
  nett: number | null;
}

export interface ParsedCreditNote {
  creditNo: string | null;
  /** The invoice credited, as printed. */
  invoiceNo: string | null;
  /** The collection sheet the note itself names ("CRC-23328"), as printed. Most notes name none. */
  collectionRef: string | null;
  /** YYYY-MM-DD — the note's own date, never the Order date beside it. */
  creditDate: string | null;
  accountNo: string | null;
  deliverToName: string | null;
  billToName: string | null;
  lines: CreditLineRead[];
  subtotal: number | null;
  vatAmount: number | null;
  total: number | null;
}

export interface CreditIssue {
  code: string;
  /** "review" puts the note in NEEDS_REVIEW; "warning" is shown but it stays RECEIVED. */
  level: "review" | "warning";
  message: string;
}

// ─── Numbers ──────────────────────────────────────────────────────────────

export { parseAmount } from "./document-table";

// ─── Header ───────────────────────────────────────────────────────────────

const INVOICE_REF_LABELS = [
  "inv no",
  "inv. no",
  "invoice no",
  "invoice number",
  "original invoice",
  "against invoice",
  "invoice ref",
];
const ACCOUNT_LABELS = ["account no", "account number", "acc no"];
const HEADER_LABELS = [
  ...ACCOUNT_LABELS,
  "order no",
  "order date",
  "branch",
  "invoice date",
  "invoice to",
  "deliver to",
  "customer vat no",
];

/** "CR NOTE 407712", "CREDIT NOTE No. CN-407712", "Credit Note: 407712". */
const CREDIT_TITLE = /\b(?:CR|CREDIT)\.?\s*NOTE\b\s*(?:NO\.?|NUMBER|#)?\s*:?\s*([A-Z]{0,4}-?\d[\d-]*)?/i;
const DOC_NUMBER = /^[A-Z]{0,4}-?\d[\d-]*$/i;

function readCreditNumber(items: TextItem[]): string | null {
  const lines = segmentLines(items);
  for (const row of lines) {
    for (const seg of row) {
      const m = seg.text.match(CREDIT_TITLE);
      if (!m) continue;
      if (m[1]) return m[1];
      // The number in its own run beside the title, as on the client's note.
      const beside = row
        .filter((s) => s.x > seg.right && s.x - seg.right < 200 && DOC_NUMBER.test(s.text))
        .sort((a, b) => a.x - b.x)[0];
      if (beside) return beside.text;
    }
  }
  return null;
}

/**
 * The invoice credited. Two layouts: "Inv No. 384281" with the number beside
 * it, above the title (CR-407712); or "Invoice no" as one heading in the
 * Account no / Order no / Branch row with the number under it (CR-407710).
 * Beside that heading sits the next heading, which carries no number — so
 * the beside reading comes up empty there and the column reading answers.
 */
function readInvoiceRef(items: TextItem[]): string | null {
  const lines = segmentLines(items);
  const ref = (value: string | null) => value?.match(/[A-Z]{0,6}[-/]?\d[\d\-/]*/i)?.[0] ?? null;
  return ref(textBeside(lines, INVOICE_REF_LABELS)) ?? ref(valueUnder(lines, INVOICE_REF_LABELS));
}

// ─── References in free text ──────────────────────────────────────────────

const SEP = String.raw`[\s.:#/\-]*`;
const NUMBER_WORD = String.raw`(?:NO|NUM|NUMBER|REF)(?![A-Z])`;
const FIGURES = String.raw`(\d[\d/\-]*\d)(?![A-Z0-9/])`;

/**
 * INV 639568, INV-639568, INV639568, IV 639568, Invoice No: 639568, Inv # 639568.
 * The number must follow the label, so "Invoice date 16/10/2026" and "Invoice
 * to:" are not references. Figures only: in "RFC INV CRC-23328" the invoice is
 * missing, and the collection's number must not be taken for it.
 */
const INVOICE_IN_TEXT = new RegExp(
  `(?<![A-Z0-9])(?:INV(?:OICE)?|SINV|IV)(?![A-Z])${SEP}(?:${NUMBER_WORD}${SEP})?${FIGURES}`,
  "gi"
);

/**
 * CRC-23328, CRC 23328, CRCOL-1797, CR COL 1797, Col 1797, Collection No 1797,
 * Credit Collection Sheet 001797. A bare CR is deliberately not one: CR-407712
 * is the credit note's own number.
 */
const COLLECTION_IN_TEXT = new RegExp(
  `(?<![A-Z0-9])(?:CRC|CR${SEP}COLL?(?:ECT(?:ION)?)?|COLL?(?:ECT(?:ION)?)?)(?![A-Z])` +
    `(?:${SEP}(?:SHEET|SHHET|SHT|NO|NUM|NUMBER|REF)(?![A-Z]))*${SEP}${FIGURES}`,
  "gi"
);

/**
 * The one number these lines give, or null. Two different numbers is no
 * answer: a guess here would link the note to the wrong goods, where null
 * sends it to the office. The same number repeated (a footer on every page)
 * is still one.
 */
function soleReference(lines: string[], pattern: RegExp, printed: (m: RegExpMatchArray) => string): string | null {
  const found = new Map<string, string>();
  for (const line of lines) {
    for (const m of line.matchAll(pattern)) {
      const digits = m[1].replace(/\D/g, "");
      if (digits.length < 3 || parseInvoiceDate(m[1])) continue;
      const key = digits.replace(/^0+(?=\d)/, "");
      if (!found.has(key)) found.set(key, printed(m));
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

/** The invoice and collection a note names in running text. Pure. */
export function readReferences(lines: string[]): { invoiceNo: string | null; collectionRef: string | null } {
  return {
    invoiceNo: soleReference(lines, INVOICE_IN_TEXT, (m) => m[1]),
    collectionRef: soleReference(lines, COLLECTION_IN_TEXT, (m) => m[0].trim()),
  };
}

/**
 * Every line of text on the pages except the product lines. A description is
 * no reference, however much it looks like one: "INV 1000 PURE SINE" is an
 * inverter.
 */
function freeTextLines(pages: TextItem[][]): string[] {
  return pages.flatMap((items) => {
    const cells = toCells(items);
    const cols = findColumns(toRows(cells));
    const lineCys = cols ? tableBody(cells, cols).anchors.map((a) => a.cy) : [];
    const outside = items.filter((item) => {
      const cy = item.y + item.height / 2;
      return !lineCys.some((line) => cy >= line - LINE_REACH_UP && cy <= line + LINE_REACH_DOWN);
    });
    return segmentLines(outside).map((row) => row.map((s) => s.text).join(" "));
  });
}

/** The note from its pages' text items. Pure — see tests/credit-note.test.ts. */
export function readCreditNoteFromPages(pages: TextItem[][]): ParsedCreditNote {
  const first = pages[0] ?? [];
  const header = readHeaderFromItems(first);
  const blank = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);

  const lines: CreditLineRead[] = [];
  // The table reader also reads the follow-on row's Uom, which a credit note does not keep.
  for (const page of pages) {
    for (const { uom, ...line } of readTable(page)) {
      void uom;
      lines.push(line);
    }
  }
  lines.forEach((l, i) => (l.lineNo = i + 1));

  // Totals sit on the last page that prints them.
  const totals = readTotals(pages);

  // A labelled invoice is the stronger reading; free text fills in for it.
  const references = readReferences(freeTextLines(pages));

  return {
    creditNo: readCreditNumber(first),
    invoiceNo: readInvoiceRef(first) ?? references.invoiceNo,
    collectionRef: references.collectionRef,
    creditDate: header.invoiceDate ? header.invoiceDate.toISOString().slice(0, 10) : null,
    accountNo: blank(firstLineUnder(segmentLines(first), ACCOUNT_LABELS, HEADER_LABELS)),
    deliverToName: blank(header.deliverToName),
    billToName: blank(header.billToName),
    lines,
    ...totals,
  };
}

// ─── Scans ────────────────────────────────────────────────────────────────

const NOTE_SCHEMA = {
  type: "object",
  properties: {
    creditNo: { type: "string", description: 'The credit note number, or "".' },
    invoiceNo: {
      type: "string",
      description: 'The invoice number the credit is against, wherever it is printed — including a free-text line such as "RFC INV 639568 CRC-23328" — or "".',
    },
    collectionRef: {
      type: "string",
      description: 'The collection sheet the note names, as printed (e.g. "CRC-23328"), or "". Never the credit note\'s own number.',
    },
    creditDate: { type: "string", description: 'The credit note\'s own date as YYYY-MM-DD (not the order date), or "".' },
    accountNo: { type: "string", description: 'The customer account number, or "".' },
    deliverToName: { type: "string", description: 'First line of the "Deliver to" block, or "".' },
    billToName: { type: "string", description: 'First line of the "Invoice to" block, or "".' },
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          productCode: { type: "string", description: 'The product number, or "".' },
          description: { type: "string" },
          qty: { type: "number" },
          unitPrice: { type: "number" },
          discountPct: { type: "number" },
          nett: { type: "number" },
        },
        required: ["productCode", "description", "qty", "unitPrice", "discountPct", "nett"],
        additionalProperties: false,
      },
    },
    subtotal: { type: "number", description: "The sub total before VAT, or -1 if not printed." },
    vatAmount: { type: "number", description: "The VAT amount, or -1 if not printed." },
    total: { type: "number", description: "The total including VAT, or -1 if not printed." },
  },
  required: ["creditNo", "invoiceNo", "collectionRef", "creditDate", "accountNo", "deliverToName", "billToName", "lines", "subtotal", "vatAmount", "total"],
  additionalProperties: false,
} as const;

/**
 * Read a scanned credit note. Structured output, not a forced tool call: the
 * current model rejects forced tool_choice, and a JSON-schema response gives
 * the same guarantee of well-formed fields.
 */
export async function readCreditNoteWithClaude(pdf: Buffer): Promise<ParsedCreditNote> {
  const client = new Anthropic();
  const response = await client.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 8000,
    output_config: { effort: "low", format: jsonSchemaOutputFormat(NOTE_SCHEMA) },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
          },
          {
            type: "text",
            text:
              "This is a credit note from a South African wholesaler. Read its header and every line " +
              "of its table, on every page, and its totals. Ignore the Other/Brand/Uom row under each " +
              "line. Amounts as positive numbers. Dates are day-first.",
          },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal" || !response.parsed_output) {
    throw new Error(`Credit note not read (${response.stop_reason ?? "no output"})`);
  }
  const out = response.parsed_output;
  console.info(
    `[credit-note] Claude read a scanned credit note: ${response.usage.input_tokens} in / ${response.usage.output_tokens} out`
  );
  const blank = (v: string) => v.trim() || null;
  const amount = (n: number) => (n >= 0 ? round2(n) : null);
  return {
    creditNo: blank(out.creditNo),
    invoiceNo: blank(out.invoiceNo),
    collectionRef: blank(out.collectionRef),
    creditDate: parseInvoiceDate(out.creditDate)?.toISOString().slice(0, 10) ?? null,
    accountNo: blank(out.accountNo),
    deliverToName: blank(out.deliverToName),
    billToName: blank(out.billToName),
    lines: out.lines
      .filter((l) => l.description.trim() && l.qty > 0)
      .map((l, i) => ({
        lineNo: i + 1,
        productCode: blank(l.productCode),
        shortName: null,
        bin: null,
        description: l.description.trim(),
        qty: Math.abs(l.qty),
        unitPrice: amount(l.unitPrice),
        discountPct: amount(l.discountPct),
        nett: amount(l.nett),
      })),
    subtotal: amount(out.subtotal),
    vatAmount: amount(out.vatAmount),
    total: amount(out.total),
  };
}

/** Fewer characters than this on page one: treat the PDF as a scan. */
const MIN_TEXT_LAYER_CHARS = 20;

export async function readCreditNote(
  pdf: Buffer
): Promise<{ note: ParsedCreditNote; source: "TEXT" | "AI" }> {
  const pages = await extractPageItems(pdf, 10);
  const chars = (pages[0] ?? []).reduce((n, i) => n + i.str.trim().length, 0);

  if (chars >= MIN_TEXT_LAYER_CHARS) {
    const note = readCreditNoteFromPages(pages);
    // Lines but no credit number is a document that is not a credit note (an
    // invoice saved into the wrong folder) — review, not a Claude call that
    // cannot find a number that is not there.
    if (note.lines.length > 0) return { note, source: "TEXT" };
    // A text layer with no table we recognise is a layout we do not know,
    // not a scan — Claude reads it rather than leaving it empty.
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("The credit note could not be read, and ANTHROPIC_API_KEY is not set for the scanned-PDF fallback");
  }
  return { note: await readCreditNoteWithClaude(pdf), source: "AI" };
}

// ─── The note's own figures ───────────────────────────────────────────────

/**
 * Do the note's figures add up? A line total off by more than a cent means a
 * line was misread; lines that do not add up to the sub total mean one was
 * missed. Each line is tried both ways the client's system rounds: the
 * discounted unit price rounded first, or the line rounded once.
 */
export function checkCreditFigures(note: ParsedCreditNote, vatRate: number): CreditIssue[] {
  const issues: CreditIssue[] = [];
  const money = (n: number) => n.toFixed(2);

  for (const line of note.lines) {
    if (line.unitPrice === null || line.nett === null) continue;
    const disc = (line.discountPct ?? 0) / 100;
    const perUnit = round2(round2(line.unitPrice * (1 - disc)) * line.qty);
    const once = round2(line.unitPrice * line.qty * (1 - disc));
    if (Math.abs(perUnit - line.nett) > 0.011 && Math.abs(once - line.nett) > 0.011) {
      issues.push({
        code: "LINE_AMOUNT",
        level: "warning",
        message: `Line ${line.lineNo}: ${line.qty} × ${money(line.unitPrice)}${line.discountPct ? ` less ${line.discountPct}%` : ""} is not ${money(line.nett)}.`,
      });
    }
  }

  const lineSum = round2(note.lines.reduce((s, l) => s + (l.nett ?? 0), 0));
  const allPriced = note.lines.length > 0 && note.lines.every((l) => l.nett !== null);

  if (note.subtotal === null && note.total === null) {
    issues.push({
      code: "TOTALS_UNREAD",
      level: "review",
      message: "The note's totals could not be read, so there is no check that every line was read.",
    });
    return issues;
  }

  if (note.subtotal !== null && allPriced && Math.abs(lineSum - note.subtotal) > 0.015) {
    issues.push({
      code: "LINES_TOTAL",
      level: "review",
      message: `The lines add up to ${money(lineSum)}, but the sub total is ${money(note.subtotal)} — a line may have been missed or misread.`,
    });
  }

  const base = note.subtotal ?? (allPriced ? lineSum : null);
  if (base !== null && note.vatAmount !== null) {
    // VAT rounded per line drifts by up to a cent a line.
    const tolerance = Math.max(0.05, note.lines.length * 0.01);
    if (Math.abs(round2(base * vatRate) - note.vatAmount) > tolerance) {
      issues.push({
        code: "VAT_MISMATCH",
        level: "warning",
        message: `VAT of ${money(note.vatAmount)} is not ${Math.round(vatRate * 1000) / 10}% of ${money(base)}.`,
      });
    }
  }
  if (base !== null && note.vatAmount !== null && note.total !== null && Math.abs(round2(base + note.vatAmount) - note.total) > 0.015) {
    issues.push({
      code: "TOTAL_MISMATCH",
      level: "review",
      message: `${money(base)} plus VAT ${money(note.vatAmount)} is not the total of ${money(note.total)}.`,
    });
  }
  return issues;
}

// ─── Checking the note ─────────────────────────────────────────────────

export interface CreditContext {
  vatRate: number;
  /** The registry row for the credited invoice; null when there is none. */
  invoice: { invoiceNo: string; customerName: string | null } | null;
  /**
   * The invoice's delivery: signed (a signed stop, a filed signed copy, a
   * completed courier sheet), or still on a live run. Null when unknown.
   */
  delivery: { signed: boolean; onRun: { driverName: string | null } | null } | null;
  /** Every collection recorded against the invoice, live or archived. */
  collections: { collectionNo: string; status: string }[];
}

export interface CreditAssessment {
  status: "RECEIVED" | "NEEDS_REVIEW";
  issues: CreditIssue[];
}

const COLLECTION_STATUS_TEXT: Record<string, string> = {
  PENDING: "not collected yet",
  NOT_AVAILABLE: "not available at the door",
  REFUSED: "refused at the door",
};

/**
 * Check a note: its own reading and figures, and what Signex knows about the
 * invoice it credits. A credit note is linked to an invoice only — never to a
 * collection — and can be signed against any invoice. What Signex knows about
 * the invoice's delivery and collections is said as a warning (see
 * lib/credit-warnings.ts), never as something to wait for.
 */
export function assessCreditNote(
  note: ParsedCreditNote,
  ctx: CreditContext,
  source: "TEXT" | "AI"
): CreditAssessment {
  const issues: CreditIssue[] = [];
  const review = (code: string, message: string) => issues.push({ code, level: "review", message });
  const warn = (code: string, message: string) => issues.push({ code, level: "warning", message });

  if (!note.creditNo) review("CREDIT_NO_UNREAD", "The credit note number could not be read.");
  if (note.lines.length === 0) review("NO_LINES", "No lines could be read from the credit note.");
  issues.push(...checkCreditFigures(note, ctx.vatRate));

  if (!note.invoiceNo) {
    review("INVOICE_NO_UNREAD", "The invoice this note credits could not be read.");
  } else {
    if (!ctx.invoice) {
      warn("INVOICE_UNKNOWN", `Signex has no record of invoice ${note.invoiceNo}.`);
    } else {
      if (customerMismatch(ctx.invoice.customerName, note.deliverToName, note.billToName)) {
        warn(
          "CUSTOMER_MISMATCH",
          `The note is for ${note.deliverToName ?? note.billToName}; invoice ${ctx.invoice.invoiceNo} is for ${ctx.invoice.customerName}.`
        );
      }
      if (ctx.delivery?.onRun) {
        warn(
          "INVOICE_NOT_SIGNED",
          `Invoice ${ctx.invoice.invoiceNo} is still on a live run${ctx.delivery.onRun.driverName ? ` (${ctx.delivery.onRun.driverName})` : ""} — its delivery has not been signed.`
        );
      } else if (ctx.delivery && !ctx.delivery.signed) {
        warn("INVOICE_NOT_SIGNED", `Invoice ${ctx.invoice.invoiceNo} has no signed delivery in Signex.`);
      }
    }

    const invoiceNo = ctx.invoice?.invoiceNo ?? note.invoiceNo;
    if (ctx.collections.length === 0) {
      warn("NO_COLLECTION", `No collection has been recorded against invoice ${invoiceNo}.`);
    } else {
      const unsigned = ctx.collections.filter((c) => c.status !== "COLLECTED" && c.status !== "PARTIAL");
      for (const c of unsigned) {
        warn(
          "COLLECTION_NOT_SIGNED",
          `Collection ${c.collectionNo} against invoice ${invoiceNo} has not been signed (${COLLECTION_STATUS_TEXT[c.status] ?? c.status.toLowerCase()}).`
        );
      }
    }
  }

  if (source === "AI") warn("READ_FROM_SCAN", "Read from a scan — check the lines against the note.");

  return {
    status: issues.some((i) => i.level === "review") ? "NEEDS_REVIEW" : "RECEIVED",
    issues,
  };
}

/**
 * The invoice's credit returns as they stood when the note was signed, so a
 * filing retried later — and the backup's register — show what the dispatcher
 * signed against, the same moment as the warnings frozen in
 * acknowledgedIssues. A collection booked after signing is left out; one that
 * came back after signing reads PENDING. Rebuilt from the rows' own times (no
 * column holds the list).
 */
export function collectionsAsAtSigning<
  C extends { status: string; collectedAt: Date | null; createdAt: Date; updatedAt: Date },
>(collections: C[], signedAt: Date): (C & { status: string; collectedAt: Date | null })[] {
  return collections
    .filter((c) => c.createdAt <= signedAt)
    .map((c) => {
      if (c.status === "PENDING") return c;
      const outcomeAt = c.collectedAt ?? c.updatedAt;
      return outcomeAt > signedAt ? { ...c, status: "PENDING", collectedAt: null } : c;
    });
}
