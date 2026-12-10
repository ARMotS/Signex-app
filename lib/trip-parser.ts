/**
 * Trip sheet parser — handles CSV and Excel files.
 * Reads the sheet through an import template (lib/sheet-mapping.ts) and
 * matches invoice numbers to PDF files + driver accounts.
 *
 * Expected columns, on the built-in layout (found by header — the aliases are
 * in lib/import-fields.ts):
 *   1. Date       — trip date for reference
 *   2. Driver     — driver name (used for matching as fallback)
 *   3. REGNO      — vehicle registration (used for matching as priority)
 *   4. Customer   — customer name (displayed on driver app)
 *   5. INVOICENO  — invoice number (matched to PDF files)
 *   6. COLLECTNO  — collection number (matched to collection documents);
 *                   also written COLLECTIONNO, "Collection No", "Coll No"
 *   7. NOP        — number of parcels: to deliver on an invoice row, to
 *                   collect on a collection row
 *
 * A row may carry an invoice, a collection, or both. Sheets written before
 * collections existed have no COLLECTNO column at all and parse unchanged —
 * the column is detected, never required.
 */

import crypto from "crypto";
import { listInvoiceFiles } from "./invoices";
import {
  buildCollectionLookup, withoutSettledSheets,
  listCollectionFolder,
  matchCollectionDocument,
} from "./collections";
import { listDrivers } from "./accounts";
import { scopedPrisma } from "./db-scoped";
import { readInvoiceNoPattern } from "./config";
import {
  buildInvoiceLookup,
  matchInvoiceFile,
  normalizeInvoiceNo as normalizeNo,
  type InvoiceNoPattern,
} from "./invoice-number";
import type { TripCollection, TripStop } from "./trip-data";
import {
  findOnCourierSheet,
  findOnDraft,
  type OnCourierSheetInvoice,
  type OnDraftInvoice,
} from "./invoice-allocation";
import { fieldForHeader } from "./import-fields";
import {
  BUILT_IN_TRIP_SHEET,
  parseWithTemplate,
  readGrid,
  type MappedValue,
  type MissingColumn,
  type SheetTemplate,
} from "./sheet-mapping";

// ─── Types ────────────────────────────────────────────────────────────────

export interface ParsedRow {
  date: string;
  driverName: string;
  regNo: string;
  customerName: string;
  invoiceNumber: string;
  /** COLLECTNO. Empty when the row is a plain delivery. */
  collectionNo: string;
  /** Raw COLLECTTYPE cell, if the sheet carries one. Interpreted below. */
  collectionType: string;
  /** Explicit ORIGINALINVOICENO column, if present. */
  originalInvoiceNo: string;
  /** COLLECTQTY — how many units the office expects back. */
  collectQty: number | null;
  nop: number;
  /**
   * A collection entered in Signex (the trip builder's draft, lib/trip-draft.ts)
   * rather than one the office papers: no document is looked for, and its
   * lines are written at deploy. Never set on a sheet's rows — an Excel
   * collection is always PDF — so a sheet parses exactly as before.
   */
  manual?: ManualCollection;
}

/** What a DATA collection carries beyond the sheet's columns. */
export interface ManualCollection {
  source: "DATA";
  notes: string | null;
  /** The lines to bring back, as the office booked them. Quantities only. */
  lines: { itemCode: string | null; shortName: string | null; description: string; qty: number; uom: string | null; reasonCode: string | null }[];
}

export interface MatchResult {
  driverId: string;
  driverName: string;
  regNo: string;
  stops: TripStop[];
  unmatchedInvoices: string[]; // invoice numbers with no PDF found
  /** Collection numbers with no document in Collections/Pending */
  unmatchedCollections: string[];
}

export interface AlreadySignedInvoice {
  invoiceNumber: string;
  signedAt: string | null;
  driverName: string | null;
  source: "database" | "filesystem";
}

/**
 * An invoice on the sheet that is already a stop on a live (not yet completed)
 * run, unsigned. Deploying it again would put the same delivery on two runs —
 * the double deploy of ts-103573 on 2026-11-13. The preview skips it, the
 * deploy refuses it (ALREADY_ON_RUN); a run left unfinished is moved with
 * Reallocate, which keeps one row per delivery.
 */
export interface AlreadyOnRunInvoice {
  invoiceNumber: string;
  driverName: string;
  sourceFilename: string;
  status: string;
}

/**
 * A row on the sheet whose invoice PDF is not in the invoice folder.
 *
 * Reported flat, alongside the per-driver `unmatchedInvoices`, because the
 * dispatcher resolves these one at a time — upload the PDF or drop the stop —
 * and needs to see which customer and driver each one belongs to without
 * walking the driver groups.
 */
export interface MissingInvoice {
  invoiceNumber: string;
  customerName: string;
  driverName: string;
  /** The preview stop this row became, so the UI can key off it */
  stopId: string;
}

export interface ParseResult {
  success: boolean;
  error?: string;
  /**
   * Why the sheet could not be read, where the office has something to do
   * about it: NEEDS_TEMPLATE (no layout Signex knows reads it) or
   * MISSING_COLUMNS (the template's columns are not all in the file).
   */
  code?: "NEEDS_TEMPLATE" | "MISSING_COLUMNS";
  missingColumns?: MissingColumn[];
  rows: ParsedRow[];
  driverResults: MatchResult[];
  totalRows: number;
  matchedInvoices: number;
  unmatchedInvoices: number;
  /** Collections found on the sheet, across all drivers */
  totalCollections: number;
  /** Collections whose document was found in Collections/Pending */
  matchedCollections: number;
  /**
   * Collections entered in Signex (DATA): no document to find, so neither
   * matched nor unmatched. Present only when there are any, so the golden
   * snapshots of the sheets stay as recorded.
   */
  dataCollections?: number;
  /**
   * Collections with no document yet.
   *
   * Reported, never fatal. A missing INVOICE blocks a deploy because the
   * signature is embedded on the invoice and a delivery without one leaves no
   * physical record; a collection with no document is simply a collection the
   * office has not papered yet, and the driver can still collect the goods and
   * sign for them on a generated receipt.
   */
  unmatchedCollections: number;
  /**
   * Set when the collections folder could not be read. Without it, an
   * unreadable folder made every collection read as "no document yet" — the
   * dispatcher saw a papering gap where there was really a configuration one.
   */
  collectionsFolderError?: string;
  alreadySigned: AlreadySignedInvoice[];
  /** Delivery stops already out, unsigned, on a live run in this scope. */
  alreadyOnRun: AlreadyOnRunInvoice[];
  /**
   * Deliveries a courier sheet in this scope already holds. A warning only —
   * neither skipped nor refused. Absent when there are none.
   */
  onCourierSheet?: OnCourierSheetInvoice[];
  /**
   * Deliveries a draft manual trip in this scope holds. A warning only, like
   * onCourierSheet; absent when there are none.
   */
  onDraft?: OnDraftInvoice[];
  /** Every row with no matching PDF, across all drivers */
  missingInvoices: MissingInvoice[];
}

/** An empty result, so the early returns below stay one line each. */
function emptyResult(
  error?: string,
  why?: Pick<ParseResult, "code" | "missingColumns">
): ParseResult {
  return {
    success: !error,
    ...(error ? { error } : {}),
    ...why,
    rows: [],
    driverResults: [],
    totalRows: 0,
    matchedInvoices: 0,
    unmatchedInvoices: 0,
    totalCollections: 0,
    matchedCollections: 0,
    unmatchedCollections: 0,
    alreadySigned: [],
    alreadyOnRun: [],
    missingInvoices: [],
  };
}

// ─── Column Detection ─────────────────────────────────────────────────────

/**
 * The field a header names on the built-in layout. Exported for tests: the
 * template headers must land on the right fields.
 */
export function detectColumn(header: string): string | null {
  return fieldForHeader(header, "TRIP_SHEET");
}

// Read here before the registry existed; re-exported so callers keep working.
export { isPlaceholderCell } from "./import-fields";

// The matching itself lives in lib/invoice-number.ts, which has no imports so
// the Settings page can preview a tenant pattern with the same code.
export {
  invoiceMatchKeys,
  normalizeInvoiceNo,
  buildInvoiceLookup,
  matchInvoiceFile,
} from "./invoice-number";

// ─── Collection Type ──────────────────────────────────────────────────────

export interface CollectionTyping {
  type: TripCollection["type"];
  upliftSubtype: TripCollection["upliftSubtype"];
}

/**
 * Read a COLLECTTYPE cell into a type and, where it says so, a subtype.
 *
 * The sheet only has to carry COLLECTNO — the type column is optional, and an
 * empty or unrecognised cell means CREDIT_RETURN. That is the right default
 * because a credit return is the case that reconciles against an invoice, and
 * it is the only one that can be inferred from the sheet at all: a row carrying
 * both an invoice and a collection is a return against that invoice. An ADMIN
 * can change the type on the trip view, and the driver sees it before they
 * collect.
 *
 * A bare "uplift" with no subtype becomes COMPANY_PARCEL, the most generic
 * non-creditable item — NON_CREDIT_UPLIFT without a subtype would fail
 * validateCollectionType and reject the whole sheet over a vague cell.
 */
export function parseCollectionTyping(raw: string): CollectionTyping {
  const v = String(raw ?? "").trim().toLowerCase();

  if (!v) return { type: "CREDIT_RETURN", upliftSubtype: null };

  if (/parcel/.test(v)) {
    return { type: "NON_CREDIT_UPLIFT", upliftSubtype: "COMPANY_PARCEL" };
  }
  if (/equip|crate|pallet|cage/.test(v)) {
    return { type: "NON_CREDIT_UPLIFT", upliftSubtype: "EQUIPMENT_OR_CRATES" };
  }
  if (/doc|paperwork|pod/.test(v)) {
    return { type: "NON_CREDIT_UPLIFT", upliftSubtype: "DOCUMENTS" };
  }
  if (/special|request|adhoc|ad hoc/.test(v)) {
    return { type: "NON_CREDIT_UPLIFT", upliftSubtype: "SPECIAL_REQUEST" };
  }
  if (/uplift|non[\s-]?credit|nc/.test(v)) {
    return { type: "NON_CREDIT_UPLIFT", upliftSubtype: "COMPANY_PARCEL" };
  }

  return { type: "CREDIT_RETURN", upliftSubtype: null };
}

// ─── Main Parse Function ──────────────────────────────────────────────────

/** A mapped row as the stop builder reads it. Keys are the TRIP_SHEET fields. */
function toParsedRow(values: Record<string, MappedValue>): ParsedRow {
  const text = (key: string) => String(values[key] ?? "");
  const collectQty = values.collectQty;
  const nop = values.nop;
  return {
    date: text("date"),
    driverName: text("driverName"),
    regNo: text("regNo"),
    customerName: text("customerName"),
    invoiceNumber: text("invoiceNumber"),
    collectionNo: text("collectionNo"),
    collectionType: text("collectionType"),
    originalInvoiceNo: text("originalInvoiceNo"),
    collectQty: typeof collectQty === "number" ? collectQty : null,
    nop: typeof nop === "number" ? nop : 0,
  };
}

/**
 * Parse a trip sheet within ONE scope.
 *
 * The matching rules are unchanged — drivers are matched by name and the sheet's
 * regNo is carried through as trip metadata. What changed is the candidate pool:
 * driver names, invoice files and already-signed history all come from
 * `tenantId` only, so an ADMIN's upload can never bind to another ADMIN's driver
 * or reveal that another ADMIN already signed the same invoice number.
 */
export async function parseTripSheet(
  tenantId: string,
  fileBuffer: Buffer,
  filename: string,
  options: {
    /** Chosen by lib/sheet-templates.ts; the built-in layout when absent. */
    template?: SheetTemplate;
    /** Values typed at import, for fields the template maps `promptAtImport`. */
    prompts?: Record<string, string>;
  } = {}
): Promise<ParseResult> {
  try {
    // 1. Read the file.
    const template = options.template ?? BUILT_IN_TRIP_SHEET;
    const read = readGrid(fileBuffer, filename, template.worksheet);
    if (!read.ok) return emptyResult(read.error);

    if (read.grid.length < template.dataStartRow) {
      return emptyResult(
        "File has no data rows (needs a header row + at least one data row)"
      );
    }

    // 2. Map the columns. "0" / "-" in INVOICENO, COLLECTNO or
    //    ORIGINALINVOICENO read as blank (the "reference" fields): a "0"
    //    COLLECTNO is a plain delivery, and a "0" INVOICENO beside a COLLECTNO
    //    is an ad hoc collection not credited against any invoice.
    const mapped = parseWithTemplate(read.grid, template, { prompts: options.prompts, filename });

    // Chosen templates are checked for this before parsing; kept here so a
    // caller that skipped the check still cannot read a column that is not
    // there as blank.
    if (mapped.missingColumns.length > 0) {
      return emptyResult(
        `This sheet is missing ${mapped.missingColumns.map((m) => `"${m.column}" (${m.label})`).join(", ")}.`,
        { code: "MISSING_COLUMNS", missingColumns: mapped.missingColumns }
      );
    }

    // A sheet needs one or the other, not both: a run can legitimately be
    // nothing but collections. (A saved template cannot be saved without
    // mapping one of them; the built-in layout has to find one.)
    if (
      template.matchAliases &&
      !("invoiceNumber" in mapped.columns) &&
      !("collectionNo" in mapped.columns)
    ) {
      return emptyResult(
        `Could not detect an invoice number or collection number column. Headers found: ${mapped.headers.filter(Boolean).join(", ")}`,
        { code: "NEEDS_TEMPLATE" }
      );
    }

    // 3. Rows
    const parsedRows: ParsedRow[] = mapped.rows
      .map(({ values }) => toParsedRow(values))
      // A row has to carry something. Before collections, a blank invoice cell
      // could only mean a blank row; now it can mean a collection-only visit.
      .filter((row) => row.invoiceNumber !== "" || row.collectionNo !== "")
      // On a collection row, INVOICENO is the invoice the collection is
      // credited against — not a delivery. A delivery to the same customer
      // arrives on its own row. So the row's invoice moves to
      // originalInvoiceNo (an explicit ORIGINALINVOICENO column still wins)
      // and the row is from here on a collection-only row: it needs no
      // invoice PDF to deploy and is not checked as an already-signed delivery.
      //
      // NOP on a collection row is the number of packages to collect, not to
      // deliver. It becomes the collection's expected quantity (an explicit
      // COLLECTQTY still wins) and is not counted as parcels on the stop —
      // otherwise the driver's run sheet listed goods going back as goods to
      // hand over.
      .map((row) =>
        row.collectionNo
          ? {
              ...row,
              originalInvoiceNo: row.originalInvoiceNo || row.invoiceNumber,
              invoiceNumber: "",
              collectQty: row.collectQty ?? (row.nop || null),
              nop: 0,
            }
          : row
      );

    return await buildTripPreview(tenantId, parsedRows);
  } catch (err) {
    return emptyResult(
      `Failed to parse file: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Rows → the preview: drivers matched by name, invoices and collection
 * documents matched by filename, stops grouped, and the already-signed,
 * already-on-a-run and courier checks. Everything after the sheet is read.
 *
 * Shared by the Excel routes (through parseTripSheet) and a manual trip's
 * draft (lib/trip-draft.ts), which turns itself into the same rows — so a
 * manual trip is matched, grouped, checked and deployed exactly as a sheet
 * with those rows would be.
 */
export async function buildTripPreview(
  tenantId: string,
  parsedRows: ParsedRow[],
  options: {
    /** A draft previewing itself: its own invoices are not "on a draft". */
    exceptDraftId?: string;
  } = {}
): Promise<ParseResult> {
  try {
    // 4. Get this scope's existing invoices, collection documents and drivers.
    //    All three are scoped, and the two folder listings go over Graph, so
    //    they are fetched together rather than one after the other.
    const [invoiceFiles, collectionFolder, drivers, pattern] = await Promise.all([
      listInvoiceFiles(tenantId),
      listCollectionFolder(tenantId),
      listDrivers(tenantId),
      readInvoiceNoPattern(tenantId),
    ]);

    // A sheet a COLLECTED collection already used is never matched again: a
    // later trip reusing the number must not get last time's sheet.
    const collectionLookup = buildCollectionLookup(await withoutSettledSheets(tenantId, collectionFolder.documents));

    // Invoice lookup: every match key → filename (see invoiceMatchKeys). The
    // tenant's pattern runs on both sides — the filenames here and each
    // INVOICENO cell below.
    const invoiceLookup = buildInvoiceLookup(invoiceFiles, 3, pattern);

    // Build driver lookup by name
    const driverByName = new Map<string, { id: string; name: string }>();

    for (const d of drivers) {
      driverByName.set(d.name.toLowerCase(), { id: d.id, name: d.name });
    }

    // 5. Group rows by driver and match invoices
    //    Match by driver name; regNo from the sheet is carried as trip metadata
    const driverGroupMap = new Map<string, {
      driver: { id: string; name: string };
      rows: ParsedRow[];
    }>();
    const unassignedRows: ParsedRow[] = [];

    for (const row of parsedRows) {
      let driverInfo: { id: string; name: string } | undefined;

      if (row.driverName) {
        driverInfo = driverByName.get(row.driverName.toLowerCase());
      }

      if (driverInfo) {
        const existing = driverGroupMap.get(driverInfo.id);
        if (existing) {
          existing.rows.push(row);
        } else {
          driverGroupMap.set(driverInfo.id, { driver: driverInfo, rows: [row] });
        }
      } else {
        unassignedRows.push(row);
      }
    }

    // 6. Build match results per driver
    let totalMatched = 0;
    let totalUnmatched = 0;
    let totalCollections = 0;
    let matchedCollections = 0;
    let unmatchedCollectionCount = 0;
    let dataCollectionCount = 0;

    const driverResults: MatchResult[] = [];
    const missingInvoices: MissingInvoice[] = [];

    /**
     * Turn one driver's rows into stops.
     *
     * Invoice rows become stops exactly as they always have — one row, one
     * stop, in sheet order. What is new is where a COLLECTNO goes:
     *
     *   (A row with both INVOICENO and COLLECTNO arrives here as a
     *   collection-only row: its invoice is the credited one, already moved
     *   to originalInvoiceNo.)
     *
     *   • collection, customer has an invoice row anywhere in this group
     *     → it joins that customer's stop, even if the invoice row is further
     *     down the sheet;
     *   • collection, customer has no invoice row → its own stop, with a
     *     blank invoice number.
     *
     * The driver therefore sees one visit per customer address carrying both
     * lists, rather than a delivery and a collection listed as unrelated jobs
     * at the same place. Invoice rows are never merged with each other: two
     * invoices for one customer are still two stops, as before.
     *
     * @param labelFor Which driver name to record against a missing invoice.
     *                 Per row, because the unassigned group is a mix.
     */
    const buildStops = (
      rows: ParsedRow[],
      labelFor: (row: ParsedRow) => string
    ): Pick<MatchResult, "stops" | "unmatchedInvoices" | "unmatchedCollections"> => {
      const stops: TripStop[] = [];
      const unmatchedInvoices: string[] = [];
      const unmatchedCollections: string[] = [];

      const customerKey = (row: ParsedRow) => row.customerName.trim().toLowerCase();

      // Customers with at least one invoice row somewhere in this group. An
      // unnamed customer is never grouped — every "Unknown" would otherwise
      // collapse into a single stop.
      const invoiceCustomers = new Set(
        rows.filter((r) => r.invoiceNumber && customerKey(r)).map(customerKey)
      );

      const stopByCustomer = new Map<string, TripStop>();
      const deferred = new Map<string, ParsedRow[]>();

      const attach = (row: ParsedRow, stop: TripStop) => {
        // A DATA collection has no document: never matched by filename, so a
        // look-alike office sheet can never be attached to it.
        const doc = row.manual ? null : matchCollectionDocument(collectionLookup, row.collectionNo);
        const typing = parseCollectionTyping(row.collectionType);
        const typeOfLines = typing.type;

        totalCollections++;
        if (row.manual) {
          dataCollectionCount++;
        } else if (doc) {
          matchedCollections++;
        } else {
          unmatchedCollectionCount++;
          unmatchedCollections.push(row.collectionNo);
        }

        stop.collections = stop.collections || [];
        stop.collections.push({
          id: crypto.randomUUID(),
          collectionNo: row.collectionNo,
          type: typing.type,
          upliftSubtype: typing.upliftSubtype,
          notes: row.manual?.notes ?? null,
          ...(row.manual
            ? {
                collectionSource: "DATA" as const,
                lines: row.manual.lines.map((l, idx) => ({
                  lineNo: idx + 1,
                  itemCode: l.itemCode,
                  shortName: l.shortName,
                  description: l.description,
                  qtyListed: l.qty,
                  reasonCode: l.reasonCode,
                  type: typeOfLines,
                })),
              }
            : {}),
          // ORIGINALINVOICENO, else the INVOICENO on the collection's own row
          // (moved here when the rows were parsed).
          originalInvoiceNo: row.originalInvoiceNo || null,
          // Exact and base keys only, as the already-signed check: this
          // decides which invoice a credit is anchored to, so a loose match
          // onto another invoice's PDF would be worse than none.
          originalInvoiceFile: row.originalInvoiceNo
            ? matchInvoiceFile(invoiceLookup, row.originalInvoiceNo, 1, pattern) ?? null
            : null,
          status: "PENDING",
          exceptionReason: null,
          expectedQty: row.collectQty,
          collectedQty: null,
          sourceFileId: doc?.itemId ?? null,
          sourceFilePath: doc?.filename ?? null,
        });
      };

      const makeStop = (row: ParsedRow): TripStop => {
        const stopId = crypto.randomUUID();
        let matchedFile: string | undefined;

        if (row.invoiceNumber) {
          matchedFile = matchInvoiceFile(invoiceLookup, row.invoiceNumber, 3, pattern);

          if (matchedFile) {
            totalMatched++;
          } else {
            totalUnmatched++;
            unmatchedInvoices.push(row.invoiceNumber);
            missingInvoices.push({
              invoiceNumber: row.invoiceNumber,
              customerName: row.customerName || "Unknown",
              driverName: labelFor(row),
              stopId,
            });
          }
        }

        const stop: TripStop = {
          id: stopId,
          // Renumbered once the whole group is built, so a deferred
          // collection-only row cannot leave a gap in the sequence.
          stopNumber: 0,
          invoiceNumber: row.invoiceNumber,
          customerName: row.customerName || "Unknown",
          address: "",
          nop: row.nop,
          invoiceFile: matchedFile,
          status: "PENDING",
          collections: [],
        };

        stops.push(stop);
        return stop;
      };

      for (const row of rows) {
        const key = customerKey(row);

        if (row.invoiceNumber) {
          const stop = makeStop(row);
          if (key && !stopByCustomer.has(key)) {
            stopByCustomer.set(key, stop);
            for (const waiting of deferred.get(key) ?? []) attach(waiting, stop);
            deferred.delete(key);
          }
          continue;
        }

        const existing = key ? stopByCustomer.get(key) : undefined;
        if (existing) {
          attach(row, existing);
        } else if (key && invoiceCustomers.has(key)) {
          // This customer's invoice row is further down the sheet. Hold the
          // collection rather than opening a second stop at the same address.
          const queue = deferred.get(key) ?? [];
          queue.push(row);
          deferred.set(key, queue);
        } else {
          const stop = makeStop(row);
          if (key) stopByCustomer.set(key, stop);
          attach(row, stop);
        }
      }

      // The pass above always drains this. Handled anyway rather than asserted:
      // a dropped collection is invisible until a driver is standing in front of
      // goods that are not on their sheet.
      for (const [key, queue] of deferred) {
        for (const row of queue) {
          const stop = makeStop(row);
          stopByCustomer.set(key, stop);
          attach(row, stop);
        }
      }

      stops.forEach((stop, idx) => {
        stop.stopNumber = idx + 1;
      });

      return { stops, unmatchedInvoices, unmatchedCollections };
    };

    for (const [, group] of driverGroupMap) {
      driverResults.push({
        driverId: group.driver.id,
        driverName: group.driver.name,
        regNo: group.rows[0]?.regNo || "",
        ...buildStops(group.rows, () => group.driver.name),
      });
    }

    // Handle unassigned rows (no driver found)
    if (unassignedRows.length > 0) {
      driverResults.push({
        driverId: "__unassigned__",
        driverName: unassignedRows[0]?.driverName || "Unassigned",
        regNo: unassignedRows[0]?.regNo || "",
        ...buildStops(unassignedRows, (row) => row.driverName || "Unassigned"),
      });
    }

    // 7. Detect invoices that were already signed (DB or filesystem)
    const allInvoiceNumbers = parsedRows.map((r) => r.invoiceNumber).filter(Boolean);
    const alreadySigned = await detectAlreadySignedInvoices(
      tenantId,
      allInvoiceNumbers,
      invoiceFiles,
      pattern
    );

    // 8. Deliveries already out on a live run. Only delivery stops: an invoice
    // on a collection row is the one being credited, not a delivery.
    const deliveryInvoiceNumbers = driverResults
      .flatMap((r) => r.stops.map((s) => s.invoiceNumber))
      .filter(Boolean);
    const alreadyOnRun = await findAlreadyOnRun(scopedPrisma(tenantId), deliveryInvoiceNumbers, pattern);

    // 9. Deliveries a courier sheet already holds — a warning, not a skip.
    const [onCourierSheet, onDraft] = await Promise.all([
      findOnCourierSheet(tenantId, deliveryInvoiceNumbers, pattern),
      // 10. Deliveries a draft manual trip holds — a warning, not a skip.
      findOnDraft(tenantId, deliveryInvoiceNumbers, pattern, options.exceptDraftId),
    ]);

    return {
      success: true,
      rows: parsedRows,
      driverResults,
      totalRows: parsedRows.length,
      matchedInvoices: totalMatched,
      unmatchedInvoices: totalUnmatched,
      totalCollections,
      matchedCollections,
      unmatchedCollections: unmatchedCollectionCount,
      ...(dataCollectionCount > 0 ? { dataCollections: dataCollectionCount } : {}),
      // Only worth saying when the sheet actually carries collections.
      ...(collectionFolder.error && totalCollections > 0
        ? { collectionsFolderError: collectionFolder.error }
        : {}),
      alreadySigned,
      alreadyOnRun,
      // Only when there is something to say, as collectionsFolderError: the
      // golden snapshots hold the whole result, and they stay as recorded.
      ...(onCourierSheet.length > 0 ? { onCourierSheet } : {}),
      ...(onDraft.length > 0 ? { onDraft } : {}),
      missingInvoices,
    };
  } catch (err) {
    return emptyResult(
      `Failed to parse file: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// ─── Already-Signed Invoice Detection ────────────────────────────────────

/**
 * Check if any invoice numbers in the trip sheet have already been signed.
 * Checks two sources:
 *   1. Database: stops with status=SIGNED matching these invoice numbers
 *   2. Filesystem: files in the signed/ subfolder of the invoice folder
 *
 * Both sources are scoped. Invoice numbers are usually sequential per company,
 * so an unscoped query here would very often collide with another ADMIN's rows
 * and disclose their driver's name and signing time.
 */
async function detectAlreadySignedInvoices(
  tenantId: string,
  invoiceNumbers: string[],
  invoiceFiles: { filename: string; invoiceNumber: string; isSigned: boolean; signedAt?: string }[],
  pattern: InvoiceNoPattern
): Promise<AlreadySignedInvoice[]> {
  if (invoiceNumbers.length === 0) return [];

  const results: AlreadySignedInvoice[] = [];
  const seen = new Set<string>();

  // Source 1: Check this scope's database for stops already signed with these
  // invoice numbers
  const signedStops = await scopedPrisma(tenantId).stop.findMany({
    where: {
      invoiceNumber: { in: invoiceNumbers },
      status: "SIGNED",
    },
    select: {
      invoiceNumber: true,
      signedAt: true,
      tripSheet: {
        select: {
          driver: { select: { name: true } },
        },
      },
    },
  });

  for (const stop of signedStops) {
    const key = stop.invoiceNumber.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        invoiceNumber: stop.invoiceNumber,
        signedAt: stop.signedAt?.toISOString() || null,
        driverName: stop.tripSheet?.driver?.name || null,
        source: "database",
      });
    }
  }

  // Source 2: Check filesystem signed/ folder. Exact and base keys only — the
  // preview skips these invoices by default, so the digits-only fallbacks that
  // are fine for finding a PDF are too loose for declaring one already signed.
  const signedFiles = invoiceFiles.filter((f) => f.isSigned);
  const signedLookup = buildInvoiceLookup(signedFiles, 1, pattern);
  const signedByFilename = new Map(signedFiles.map((f) => [f.filename, f]));

  for (const inv of invoiceNumbers) {
    const filename = matchInvoiceFile(signedLookup, inv, 1, pattern);
    const file = filename ? signedByFilename.get(filename) : undefined;
    if (file && !seen.has(inv.toUpperCase())) {
      seen.add(inv.toUpperCase());
      results.push({
        invoiceNumber: inv,
        signedAt: file.signedAt || null,
        driverName: null,
        source: "filesystem",
      });
    }
  }

  return results;
}

// ─── Deploy-time re-check ─────────────────────────────────────────────────

/**
 * The stops that would be deployed with no invoice PDF behind them.
 *
 * Both deploy routes re-parse the sheet before writing, so this runs against a
 * *fresh* listing of the invoice folder — not the one the dispatcher saw in the
 * preview. That is the point: an invoice uploaded (or deleted) between preview
 * and deploy is accounted for, and a stale browser tab cannot push stops the
 * driver has no paperwork for.
 *
 * Rows the sheet left unassigned are only counted once a driver has been chosen
 * for them; otherwise they are not being deployed at all.
 *
 * A collection-only stop carries no invoice number and is skipped: there is no
 * invoice for it to be missing. The rule is about DELIVERIES — a stop that
 * claims to deliver an invoice must have that invoice's PDF, because the
 * signature is embedded on it. Nothing is being delivered at a collection-only
 * stop, and its own paperwork is produced at signing time (the Collection
 * Receipt, or a builder collection's signed slip). This is not an override: the exemption keys on the
 * stop having no invoice number at all, and a row with a blank invoice cell and
 * no collection number never became a stop in the first place.
 */
/**
 * Live, unsigned stops already holding any of these delivery invoices, by the
 * number as written (case aside) or by its normalized number — "365" on a run
 * and "IV-365" on a sheet are one invoice, as Add invoices and allocation
 * already read them. Each result carries the CALLER's spelling, which is what
 * a skip is keyed on. A SIGNED stop is the already-signed check's.
 *
 * Until 2026-12-04 this matched the number exactly (case aside) only, so a
 * different invoice sharing its digits was never refused. The normalized
 * number is now the identity everywhere an invoice is held (the registry,
 * allocation, drafts, Add invoices); two invoices that differ only by
 * letters share it, as they share a registry row (a custom pattern decides).
 *
 * Shared by the preview (the ALREADY_ON_RUN gate) and `saveTripSheet`'s
 * re-check under the invoice's lock, so the two can never disagree.
 * `exceptTripIds`: runs this same deploy has just saved — a sheet may list
 * one invoice under two drivers, as it always could.
 */
export async function findAlreadyOnRun(
  client: Pick<ReturnType<typeof scopedPrisma>, "stop">,
  invoiceNumbers: string[],
  pattern: InvoiceNoPattern,
  opts: { exceptTripIds?: string[] } = {}
): Promise<AlreadyOnRunInvoice[]> {
  const wanted = [...new Set(invoiceNumbers.filter(Boolean))];
  if (wanted.length === 0) return [];
  const keyOf = new Map(wanted.map((n) => [n, normalizeNo(n, pattern) || null]));
  const keys = [...new Set([...keyOf.values()].filter((k): k is string => !!k))];
  const stops = await client.stop.findMany({
    where: {
      status: { not: "SIGNED" },
      ...(opts.exceptTripIds?.length ? { tripSheetId: { notIn: opts.exceptTripIds } } : {}),
      OR: [
        ...wanted.map((n) => ({ invoiceNumber: { equals: n, mode: "insensitive" as const } })),
        ...(keys.length > 0 ? [{ invoiceNoNormalized: { in: keys } }] : []),
      ],
    },
    select: {
      invoiceNumber: true,
      invoiceNoNormalized: true,
      status: true,
      tripSheet: { select: { sourceFilename: true, driver: { select: { name: true } } } },
    },
  });

  const seen = new Set<string>();
  const results: AlreadyOnRunInvoice[] = [];
  for (const n of wanted) {
    const upper = n.toUpperCase();
    if (seen.has(upper)) continue;
    const key = keyOf.get(n);
    const hit = stops.find(
      (s) => s.invoiceNumber.toUpperCase() === upper || (!!key && s.invoiceNoNormalized === key)
    );
    if (!hit) continue;
    seen.add(upper);
    results.push({
      invoiceNumber: n,
      driverName: hit.tripSheet?.driver?.name ?? "another driver",
      sourceFilename: hit.tripSheet?.sourceFilename ?? "",
      status: hit.status,
    });
  }
  return results;
}

/**
 * The deploy-time half of `alreadyOnRun`: the flagged invoices the dispatcher
 * did not skip. Run against the deploy's own re-parse, so a run deployed from
 * another tab since the preview is seen too.
 */
export function collectAlreadyOnRun(
  parseResult: Pick<ParseResult, "alreadyOnRun" | "driverResults">,
  skipInvoices: ReadonlySet<string>,
  options: { includeUnassigned?: boolean } = {}
): AlreadyOnRunInvoice[] {
  // Only stops this deploy would write: an unassigned row with no driver
  // chosen is not being deployed, so it cannot double anything.
  const deploying = new Set<string>();
  for (const result of parseResult.driverResults) {
    if (result.driverId === "__unassigned__" && !options.includeUnassigned) continue;
    for (const stop of result.stops) {
      const key = stop.invoiceNumber.toUpperCase();
      if (key && !skipInvoices.has(key)) deploying.add(key);
    }
  }
  return parseResult.alreadyOnRun.filter((i) => deploying.has(i.invoiceNumber.toUpperCase()));
}

/** The 409 body both deploy routes answer with. */
export function alreadyOnRunRefusal(invoices: AlreadyOnRunInvoice[]) {
  const n = invoices.length;
  const first = invoices[0];
  return {
    error:
      n === 1
        ? `Invoice ${first.invoiceNumber} is already on ${first.driverName}'s live run. Skip it, or reallocate that run instead.`
        : `${n} invoices are already on a live run (${first.invoiceNumber} on ${first.driverName}'s, and ${n - 1} more). Skip them, or reallocate those runs instead.`,
    code: "ALREADY_ON_RUN" as const,
    alreadyOnRun: invoices,
  };
}

export function collectMissingInvoices(
  driverResults: MatchResult[],
  skipInvoices: ReadonlySet<string>,
  options: { includeUnassigned?: boolean } = {}
): MissingInvoice[] {
  const missing: MissingInvoice[] = [];

  for (const result of driverResults) {
    if (result.driverId === "__unassigned__" && !options.includeUnassigned) {
      continue;
    }

    for (const stop of result.stops) {
      if (!stop.invoiceNumber) continue; // collection-only stop — see above
      if (stop.invoiceFile) continue;
      if (skipInvoices.has(stop.invoiceNumber.toUpperCase())) continue;

      missing.push({
        invoiceNumber: stop.invoiceNumber,
        customerName: stop.customerName,
        driverName: result.driverName,
        stopId: stop.id,
      });
    }
  }

  return missing;
}
