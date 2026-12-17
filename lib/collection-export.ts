/**
 * The columns a collection is exported with: the Collections tab's CSV and
 * the month-end report's Collections sheet (lib/month-end-report.ts) share
 * them, so a branch's own export and the company's report never disagree.
 */

import { collectionReasonText } from "./collection-confirm";
import type { CollectionRecord } from "./trip-data";

export const COLLECTION_EXPORT_HEADERS = [
  "Collection No", "Type", "Subtype", "Original Invoice", "Customer", "Status", "Expected", "Collected",
  "Not as listed", "Reason", "Driver", "Trip date", "Trip sheet", "Signed By", "Collected At",
  "Signed Document", "Receipt Email",
];

/**
 * One row. `collectedAt` formats the outcome's time: the CSV keeps the ISO
 * instant it always had; the report prints the viewer's local time.
 */
export function collectionExportRow(
  r: CollectionRecord,
  collectedAt: (at: Date) => string = (at) => at.toISOString()
): (string | number)[] {
  return [
    r.collectionNo,
    r.type === "CREDIT_RETURN" ? "Credit Return" : "Uplift",
    r.upliftSubtype ?? "",
    r.originalInvoiceNo ?? "",
    r.customerName,
    r.status,
    r.itemsListed ?? r.expectedQty ?? "",
    r.itemsCollected ?? r.collectedQty ?? "",
    r.hasVariance ? "Yes" : "",
    collectionReasonText(r),
    r.driverName ?? "",
    r.tripDate ?? "",
    r.tripName ?? "",
    r.signedByName ?? "",
    r.collectedAt ? collectedAt(r.collectedAt) : "",
    r.signedFilePath ?? "",
    r.emailStatus ?? "",
  ];
}
