-- Several customers on one courier trip sheet (2026-12-08). Each customer gets
-- a row with its own contact and its own confirmation email — one customer is
-- never sent another's invoices — and each invoice row points at its customer.
--
-- Purely additive. The sheet keeps customerName / contactId / customerEmail
-- and its email columns (now a roll-up of the customers'), so the previous
-- bundle keeps reading it. Every existing sheet had exactly one customer: it
-- gets one customer row carrying its contact and email state, and every one of
-- its invoices points at it.
-- AlterTable
ALTER TABLE "CourierTripSheetInvoice" ADD COLUMN     "customerId" TEXT;

-- CreateTable
CREATE TABLE "CourierTripSheetCustomer" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '',
    "courierSheetId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerKey" TEXT NOT NULL,
    "contactId" TEXT,
    "customerEmail" TEXT,
    "emailStatus" "EmailStatus" NOT NULL DEFAULT 'NOT_SENT',
    "emailAttempts" INTEGER NOT NULL DEFAULT 0,
    "emailLastAttemptAt" TIMESTAMP(3),
    "emailSentAt" TIMESTAMP(3),
    "emailRecipient" TEXT,
    "emailError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourierTripSheetCustomer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourierTripSheetCustomer_courierSheetId_idx" ON "CourierTripSheetCustomer"("courierSheetId");

-- CreateIndex
CREATE INDEX "CourierTripSheetCustomer_tenantId_emailStatus_idx" ON "CourierTripSheetCustomer"("tenantId", "emailStatus");

-- CreateIndex
CREATE UNIQUE INDEX "CourierTripSheetCustomer_tenantId_courierSheetId_customerKe_key" ON "CourierTripSheetCustomer"("tenantId", "courierSheetId", "customerKey");

-- CreateIndex
CREATE UNIQUE INDEX "CourierTripSheetCustomer_tenantId_id_key" ON "CourierTripSheetCustomer"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "CourierTripSheetInvoice" ADD CONSTRAINT "CourierTripSheetInvoice_tenantId_customerId_fkey" FOREIGN KEY ("tenantId", "customerId") REFERENCES "CourierTripSheetCustomer"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "CourierTripSheetCustomer" ADD CONSTRAINT "CourierTripSheetCustomer_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierTripSheetCustomer" ADD CONSTRAINT "CourierTripSheetCustomer_tenantId_courierSheetId_fkey" FOREIGN KEY ("tenantId", "courierSheetId") REFERENCES "CourierTripSheet"("tenantId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "CourierTripSheetCustomer" ADD CONSTRAINT "CourierTripSheetCustomer_tenantId_contactId_fkey" FOREIGN KEY ("tenantId", "contactId") REFERENCES "Contact"("tenantId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;


-- Backfill: one customer per existing sheet. customerKey is companyKey()
-- (lib/courier-sheet.ts): lower case, "&" as "and", runs of anything else one
-- space, trimmed.
INSERT INTO "CourierTripSheetCustomer" (
    "id", "tenantId", "courierSheetId", "position", "customerName", "customerKey",
    "contactId", "customerEmail", "emailStatus", "emailAttempts", "emailLastAttemptAt",
    "emailSentAt", "emailRecipient", "emailError", "createdAt", "updatedAt"
)
SELECT
    s."id" || '_c1', s."tenantId", s."id", 1, s."customerName",
    btrim(regexp_replace(replace(lower(s."customerName"), '&', ' and '), '[^a-z0-9]+', ' ', 'g')),
    s."contactId", s."customerEmail", s."emailStatus", s."emailAttempts", s."emailLastAttemptAt",
    s."emailSentAt", s."emailRecipient", s."emailError", s."createdAt", CURRENT_TIMESTAMP
FROM "CourierTripSheet" s;

UPDATE "CourierTripSheetInvoice" SET "customerId" = "courierSheetId" || '_c1' WHERE "customerId" IS NULL;
