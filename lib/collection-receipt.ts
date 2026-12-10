/**
 * The receipt for a collection booked on an Excel trip sheet (COLLECTNO).
 *
 * Signex no longer checks the office's collection sheet: the client validates
 * it by hand. At the door the driver views the sheet read-only, the customer
 * signs, and this receipt is the one document Signex keeps — titled
 * "Collection Receipt", carrying the collection sheet number for reference.
 *
 * The items are read off the sheet at the moment of signing and printed on the
 * receipt — never stored, never compared with anything. The read is the PDF's
 * text layer only (no Claude: it costs money and the driver would wait), under
 * a time cap. Anything that goes wrong prints "Items as per collection sheet
 * {no}" instead: **signing never fails because the items could not be read.**
 *
 * Everything about the office's sheet lives here and in the driver's sheet
 * view, so dropping sheets later (collections only through the trip builder)
 * is deleting this file and its callers. Builder (DATA) collections have their
 * own document, the Signex collection slip (lib/collection-slip.ts).
 */

import { PDFDocument, rgb, StandardFonts, type PDFPage } from "pdf-lib";
import type { CollectionType, UpliftSubtype } from "@prisma/client";
import { extractPageItems } from "./invoice-header";
import { readSheetFromPages } from "./collection-sheet";
import { COLLECTION_TYPE_LABEL, UPLIFT_SUBTYPE_LABEL, pdfText, wrapText } from "./collections";
import { formatSaDateTime } from "./sa-time";
import { drawnWidth } from "./pdf-measure";

/** One item as the office's sheet lists it. */
export interface ReceiptItem {
  itemCode: string | null;
  description: string;
  qty: number;
  /** The sheet's typed Reason cell, as printed. */
  reason: string | null;
}

/**
 * `Collection.sheetSource` on an Excel collection signed with this receipt:
 * the receipt is Signex's record of it, so the office's sheet in Pending/ is
 * the office's to delete (lib/collections.ts deleteCollectionDocument). A
 * collection signed before 2026-12-07 whose receipt could not embed the
 * sheet has no such mark, and its sheet stays protected.
 */
export const SHEET_SOURCE_RECEIPT = "RECEIPT";

/** How long signing waits for the sheet's items before printing the fallback line. */
export const RECEIPT_ITEMS_TIMEOUT_MS = 5000;

/**
 * The sheet's items, or null when they cannot be read (no PDF, a scan, a
 * layout we do not know, a read that outlasts the cap). Never throws.
 */
export async function readReceiptItems(
  pdf: Buffer | null,
  timeoutMs = RECEIPT_ITEMS_TIMEOUT_MS
): Promise<ReceiptItem[] | null> {
  if (!pdf) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = (async () => {
      const pages = await extractPageItems(pdf, 10);
      const sheet = readSheetFromPages(pages);
      const items = sheet.lines
        .filter((l) => l.description.trim() && l.qtyListed > 0)
        .map((l) => ({
          itemCode: l.itemCode,
          description: l.description,
          qty: l.qtyListed,
          reason: l.reasonCode,
        }));
      return items.length > 0 ? items : null;
    })();
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    return await Promise.race([read, timeout]);
  } catch (err) {
    console.error("Could not read the collection sheet's items for the receipt:", err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CollectionReceiptInput {
  collectionNo: string;
  type: CollectionType;
  upliftSubtype?: UpliftSubtype | null;
  customerName: string;
  /** The invoice this collection is credited against (the row's INVOICENO). */
  creditsInvoiceNo: string | null;
  /** Invoices delivered at the same stop. */
  stopInvoiceNos: string[];
  notes?: string | null;
  driverName: string | null;
  regNo: string | null;
  signedByName: string;
  collectedAt: Date;
  /** Null: "Items as per collection sheet {no}". */
  items: ReceiptItem[] | null;
  /** Printed above the customer's signature (Settings → Collection Receipt). */
  declaration?: string | null;
}

/** The line printed when the sheet's items could not be read. */
export function itemsFallbackText(collectionNo: string): string {
  return `Items as per collection sheet ${collectionNo}`;
}

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 56;

/** The receipt alone — the office's sheet is not copied into it. */
export async function buildCollectionReceiptPdf(
  data: CollectionReceiptInput,
  signatureImageBytes: Uint8Array | null
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.06, 0.06, 0.06);
  const muted = rgb(0.45, 0.45, 0.45);
  // Wrapped by what drawText actually draws (lib/pdf-measure.ts): pdf-lib's
  // own measure subtracts kerning drawText never applies, and runs over.
  const measured = { widthOfTextAtSize: (t: string, size: number) => drawnWidth(font, t, size) };
  const rule = rgb(0.8, 0.8, 0.78);

  let page: PDFPage = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;
  const hr = (thickness = 0.5) => {
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness, color: rule });
  };

  page.drawText("Collection Receipt", { x: MARGIN, y, size: 18, font: bold, color: ink });
  y -= 30;

  // The number the office files and looks the collection up by — printed
  // large, so it is read at a glance.
  page.drawText("COLLECTION SHEET NO", { x: MARGIN, y, size: 8, font, color: muted });
  y -= 22;
  page.drawText(pdfText(data.collectionNo) || "—", { x: MARGIN, y, size: 22, font: bold, color: ink });
  y -= 14;
  hr(1);
  y -= 24;

  const typeLabel =
    data.type === "NON_CREDIT_UPLIFT" && data.upliftSubtype
      ? `${COLLECTION_TYPE_LABEL[data.type]} — ${UPLIFT_SUBTYPE_LABEL[data.upliftSubtype]}`
      : COLLECTION_TYPE_LABEL[data.type];
  const stopInvoices = data.stopInvoiceNos.filter((n) => n && n !== data.creditsInvoiceNo);

  const rows: [string, string | null][] = [
    ["Customer", data.customerName],
    ["Credits invoice", data.creditsInvoiceNo],
    ["Invoices at this stop", stopInvoices.length > 0 ? stopInvoices.join(", ") : null],
    ["Type", typeLabel],
    ["Date / time", formatSaDateTime(data.collectedAt)],
    ["Driver", data.driverName],
    ["Vehicle reg", data.regNo],
    ["Notes", data.notes ?? null],
  ];
  // A further page, headed so it is never mistaken for another receipt.
  const continuePage = () => {
    page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    y = PAGE_HEIGHT - MARGIN;
    page.drawText(pdfText(`Collection Receipt · ${data.collectionNo} (continued)`), { x: MARGIN, y, size: 9, font: bold, color: muted });
    y -= 20;
  };
  /** Start a further page unless `needed` points still fit above the margin. */
  const ensureRoom = (needed: number): boolean => {
    if (y - needed >= MARGIN) return false;
    continuePage();
    return true;
  };

  const labelWidth = 130;
  const valueWidth = PAGE_WIDTH - MARGIN * 2 - labelWidth;
  for (const [label, value] of rows) {
    if (!value || !value.trim()) continue;
    const lines = wrapText(pdfText(value), measured, 10, valueWidth);
    ensureRoom(Math.max(22, lines.length * 13 + 9));
    page.drawText(label.toUpperCase(), { x: MARGIN, y, size: 8, font, color: muted });
    lines.forEach((t, i) =>
      page.drawText(t, { x: MARGIN + labelWidth, y: y - i * 13, size: 10, font: i === 0 ? bold : font, color: ink })
    );
    y -= Math.max(22, lines.length * 13 + 9);
  }

  // ── Items, as the sheet lists them ────────────────────────────────────
  y -= 4;
  ensureRoom(16 + 22);
  page.drawText("ITEMS COLLECTED", { x: MARGIN, y, size: 8, font: bold, color: muted });
  y -= 16;

  if (!data.items || data.items.length === 0) {
    page.drawText(pdfText(itemsFallbackText(data.collectionNo)), { x: MARGIN, y, size: 10, font: bold, color: ink });
    y -= 22;
  } else {
    const hasReasons = data.items.some((i) => i.reason?.trim());
    const cols = {
      item: MARGIN,
      desc: MARGIN + 78,
      reason: hasReasons ? MARGIN + 78 + (PAGE_WIDTH - MARGIN * 2 - 78 - 50) * 0.6 : PAGE_WIDTH - MARGIN - 50,
      qty: PAGE_WIDTH - MARGIN - 40,
    };
    const header = () => {
      const heads: [string, number][] = [
        ["ITEM", cols.item],
        ["DESCRIPTION", cols.desc],
        ...(hasReasons ? ([["REASON", cols.reason]] as [string, number][]) : []),
        ["QTY", cols.qty],
      ];
      for (const [label, x] of heads) page.drawText(label, { x, y, size: 7, font: bold, color: muted });
      y -= 6;
      hr();
      y -= 12;
    };
    header();
    for (const item of data.items) {
      const desc = wrapText(pdfText(item.description), measured, 9, cols.reason - cols.desc - 10);
      const reason = hasReasons && item.reason?.trim() ? wrapText(pdfText(item.reason), measured, 9, cols.qty - cols.reason - 10) : [];
      const lines = Math.max(desc.length, reason.length, 1);
      // Room for the signature block below the last row, else a new page.
      if (y - lines * 11 < MARGIN + 200) {
        continuePage();
        header();
      }
      page.drawText(pdfText(item.itemCode ?? "").slice(0, 14) || "—", { x: cols.item, y, size: 9, font, color: ink });
      desc.forEach((t, i) => page.drawText(t, { x: cols.desc, y: y - i * 11, size: 9, font, color: ink }));
      reason.forEach((t, i) => page.drawText(t, { x: cols.reason, y: y - i * 11, size: 9, font, color: ink }));
      page.drawText(String(item.qty), { x: cols.qty, y, size: 9, font: bold, color: ink });
      y -= lines * 11 + 6;
    }
  }

  // The declaration and the signature stay together, whole, on one page:
  // measured first, so a long declaration never pushes the signature off it.
  const declaration = data.declaration?.trim()
    ? wrapText(pdfText(data.declaration), measured, 8.5, PAGE_WIDTH - MARGIN * 2)
    : [];
  const signatureBlock = 12 + 76 + 12 + 12; // label, image, rule, "Signed by"
  const declarationBlock = declaration.length ? declaration.length * 11 + 12 : 0;
  if (!ensureRoom(6 + 22 + declarationBlock + signatureBlock)) {
    y -= 6;
    hr();
    y -= 22;
  }

  if (declaration.length) {
    for (const line of declaration) {
      ensureRoom(11); // only a declaration longer than a page breaks
      page.drawText(line, { x: MARGIN, y, size: 8.5, font, color: ink });
      y -= 11;
    }
    y -= 12;
  }

  ensureRoom(signatureBlock);
  page.drawText("CUSTOMER SIGNATURE", { x: MARGIN, y, size: 8, font, color: muted });
  y -= 12;
  if (signatureImageBytes && signatureImageBytes.length > 0) {
    const image = await pdfDoc.embedPng(signatureImageBytes);
    const dims = image.scale(1);
    const scale = Math.min(200 / dims.width, 70 / dims.height, 1);
    const w = dims.width * scale;
    const h = dims.height * scale;
    page.drawImage(image, { x: MARGIN, y: y - h, width: w, height: h });
    y -= h + 6;
  } else {
    y -= 26;
  }
  page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + 240, y }, thickness: 0.5, color: rule });
  y -= 12;
  page.drawText(`Signed by ${pdfText(data.signedByName)}`, { x: MARGIN, y, size: 9, font, color: muted });

  pdfDoc.setTitle(`Collection Receipt ${pdfText(data.collectionNo)}`);
  pdfDoc.setSubject(`Collection:${data.collectionNo}:COLLECTED`);
  return Buffer.from(await pdfDoc.save());
}
