-- Manual courier dispatch (Courier → New courier dispatch): a courier sheet
-- built in Signex from picked invoices instead of imported from the Trip
-- application's Excel.
--
-- Purely additive. Every existing sheet reads source EXCEL (the default) and
-- has no courier company row (courierCompanyId null) — its company stays the
-- text the sheet's Courier column gave. RESTRICT, so nothing drops the link by
-- accident: deleting a courier company a dispatch names first detaches its
-- dispatches (deleteCourierCompany), which keep the company's name as text.
-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'COURIER_DISPATCH_CREATE';

-- AlterTable
ALTER TABLE "CourierTripSheet" ADD COLUMN     "courierCompanyId" TEXT,
ADD COLUMN     "source" "TripSource" NOT NULL DEFAULT 'EXCEL';

-- CreateIndex
CREATE INDEX "CourierTripSheet_tenantId_courierCompanyId_idx" ON "CourierTripSheet"("tenantId", "courierCompanyId");

-- AddForeignKey
ALTER TABLE "CourierTripSheet" ADD CONSTRAINT "CourierTripSheet_tenantId_courierCompanyId_fkey" FOREIGN KEY ("tenantId", "courierCompanyId") REFERENCES "CourierCompany"("tenantId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

