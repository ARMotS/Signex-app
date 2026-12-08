/**
 * The Collection Receipt for a collection booked on an Excel trip sheet: the
 * only document Signex keeps for it. The office's sheet is read for its items
 * at the moment of signing and never stored; whatever goes wrong with that
 * read, the receipt still files with "Items as per collection sheet …".
 */

import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { crc32, deflateSync } from "node:zlib";
import { extractPageItems } from "@/lib/invoice-header";
import {
  buildCollectionReceiptPdf,
  itemsFallbackText,
  readReceiptItems,
  type CollectionReceiptInput,
} from "@/lib/collection-receipt";
import { collectionSheetPdf } from "./helpers/collection-sheet-fixture";

async function text(pdf: Buffer): Promise<string> {
  const pages = await extractPageItems(pdf, 10);
  return pages.map((p) => p.map((i) => i.str).join(" ")).join("\n");
}

const base: CollectionReceiptInput = {
  collectionNo: "CRCOL-1797",
  type: "CREDIT_RETURN",
  customerName: "VISA AUTO ELECTRICAL",
  creditsInvoiceNo: "IV-130522",
  stopInvoiceNos: ["IV-130600"],
  driverName: "Sam Driver",
  regNo: "CA 123-456",
  signedByName: "Jo Receiver",
  collectedAt: new Date("2026-12-07T10:30:00Z"),
  items: null,
};

/** A blank white PNG the size of a real signature, so the block is full height. */
function signaturePng(width = 300, height = 100): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth; colour type 0 (grey), no interlace
  const rows = Buffer.alloc((width + 1) * height, 255);
  for (let r = 0; r < height; r++) rows[r * (width + 1)] = 0; // filter: none
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ])
  );
}

describe("the Collection Receipt", () => {
  it("is titled Collection Receipt and carries the collection sheet number", async () => {
    const out = await text(await buildCollectionReceiptPdf(base, null));
    expect(out).toContain("Collection Receipt");
    expect(out).toContain("COLLECTION SHEET NO");
    expect(out).toContain("CRCOL-1797");
  });

  it("shows the customer, the invoice it credits, the stop's invoices, driver, reg and signer", async () => {
    const out = await text(await buildCollectionReceiptPdf(base, null));
    for (const value of ["VISA AUTO ELECTRICAL", "IV-130522", "IV-130600", "Sam Driver", "CA 123-456", "Signed by Jo Receiver"]) {
      expect(out).toContain(value);
    }
  });

  it("leaves out what was not recorded: no reg, no other invoice at the stop", async () => {
    const out = await text(
      await buildCollectionReceiptPdf({ ...base, regNo: null, stopInvoiceNos: ["IV-130522"] }, null)
    );
    expect(out).not.toContain("VEHICLE REG");
    // The credited invoice is not repeated as one delivered at the stop.
    expect(out).not.toContain("INVOICES AT THIS STOP");
  });

  it("says 'Items as per collection sheet' when the items could not be read", async () => {
    const out = await text(await buildCollectionReceiptPdf(base, null));
    expect(out).toContain(itemsFallbackText("CRCOL-1797"));
    expect(itemsFallbackText("CRCOL-1797")).toBe("Items as per collection sheet CRCOL-1797");
  });

  it("lists the items as the sheet lists them when they were read", async () => {
    const out = await text(
      await buildCollectionReceiptPdf(
        {
          ...base,
          items: [
            { itemCode: "REG", description: "12V HYBRID REG (MONARK)", qty: 2, reason: "ORDERED ON THE WRONG ACCOUNT" },
            { itemCode: null, description: "CRATE", qty: 1, reason: null },
          ],
        },
        null
      )
    );
    expect(out).toContain("12V HYBRID REG (MONARK)");
    // The typed reason wraps inside its column.
    expect(out).toContain("ORDERED ON THE");
    expect(out).toContain("ACCOUNT");
    expect(out).toContain("CRATE");
    expect(out).not.toContain("Items as per collection sheet");
  });

  it("keeps the declaration and the signature above the bottom margin, however many items come before", async () => {
    // wrapText caps the declaration at six lines; the block below the last
    // item is still taller than the room the item rows leave for it.
    const declaration = Array.from({ length: 40 }, () => "I confirm the goods listed were handed over in the condition stated.").join(" ");
    for (let count = 8; count <= 40; count++) {
      const items = Array.from({ length: count }, (_, i) => ({ itemCode: `P${i}`, description: `PART NUMBER ${i}`, qty: 1, reason: null }));
      const pdf = await buildCollectionReceiptPdf({ ...base, items, declaration }, signaturePng());
      const height = (await PDFDocument.load(pdf)).getPage(0).getHeight();
      const signedBy = (await extractPageItems(pdf, 10)).flat().filter((i) => i.str.startsWith("Signed by"));
      expect(signedBy, `${count} items`).toHaveLength(1);
      // pdf.js-extract y is measured from the top: the margin is the last 56pt.
      expect(signedBy[0].y, `${count} items`).toBeLessThanOrEqual(height - 56);
    }
  });

  it("draws a typed name with characters Helvetica cannot encode without failing", async () => {
    await expect(buildCollectionReceiptPdf({ ...base, signedByName: "Jo 🚚 Receiver" }, null)).resolves.toBeInstanceOf(Buffer);
  });
});

describe("reading the sheet's items at signing", () => {
  it("reads the items off the office's sheet", async () => {
    const items = await readReceiptItems(await collectionSheetPdf());
    expect(items?.map((i) => [i.description, i.qty])).toEqual([
      ["0.75MM 7COR CABLE P/30MR", 1],
      ["12V HYBRID REG (MONARK)", 1],
      ["12V 5PIN 30A BOSCH RELAY", 2],
    ]);
  });

  it("answers null, never throws, when there is no sheet", async () => {
    await expect(readReceiptItems(null)).resolves.toBeNull();
  });

  it("answers null, never throws, when the sheet cannot be read", async () => {
    await expect(readReceiptItems(Buffer.from("not a pdf at all"))).resolves.toBeNull();
  });

  it("answers null when the read outlasts its time cap", async () => {
    await expect(readReceiptItems(await collectionSheetPdf(), 0)).resolves.toBeNull();
  });
});
