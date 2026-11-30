-- Trip drafts: a manual trip being built (Trip Sheets → Build trip) before
-- it is deployed through the existing preview → deploy.
--
-- Purely additive. Drafts live in their own tables, never as a TripSheet
-- status, so the driver's run, the sync cursor, the badges and completion
-- can never see one. The unique [tenantId, invoiceNoNormalized] on
-- TripDraftDelivery is the "on a draft" allocation: an invoice can sit on
-- one draft at most. Composite FKs keep every row in its draft's scope and a
-- delivery's stop on the delivery's own draft. Driver/Vehicle are RESTRICT
-- (a composite SET NULL would null tenantId); deleting either first clears
-- it from drafts in code.
-- AlterEnum


ALTER TYPE "AuditAction" ADD VALUE 'TRIP_DRAFT_CREATE';
ALTER TYPE "AuditAction" ADD VALUE 'TRIP_DRAFT_DELETE';

-- CreateTable
CREATE TABLE "TripDraft" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '',
    "tripNumber" TEXT NOT NULL,
    "tripDate" DATE NOT NULL,
    "driverId" TEXT,
    "vehicleId" TEXT,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "deployClaimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TripDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TripDraftStop" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '',
    "draftId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "customerName" TEXT NOT NULL,

    CONSTRAINT "TripDraftStop_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TripDraftDelivery" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '',
    "draftId" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "invoiceNo" TEXT NOT NULL,
    "invoiceNoNormalized" TEXT NOT NULL,
    "pdfFilename" TEXT NOT NULL,
    "nop" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "TripDraftDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TripDraft_tenantId_idx" ON "TripDraft"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraft_tenantId_tripNumber_key" ON "TripDraft"("tenantId", "tripNumber");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraft_tenantId_id_key" ON "TripDraft"("tenantId", "id");

-- CreateIndex
CREATE INDEX "TripDraftStop_tenantId_draftId_idx" ON "TripDraftStop"("tenantId", "draftId");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraftStop_tenantId_draftId_id_key" ON "TripDraftStop"("tenantId", "draftId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraftStop_tenantId_id_key" ON "TripDraftStop"("tenantId", "id");

-- CreateIndex
CREATE INDEX "TripDraftDelivery_tenantId_draftId_idx" ON "TripDraftDelivery"("tenantId", "draftId");

-- CreateIndex
CREATE INDEX "TripDraftDelivery_stopId_idx" ON "TripDraftDelivery"("stopId");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraftDelivery_tenantId_invoiceNoNormalized_key" ON "TripDraftDelivery"("tenantId", "invoiceNoNormalized");

-- AddForeignKey
ALTER TABLE "TripDraft" ADD CONSTRAINT "TripDraft_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripDraft" ADD CONSTRAINT "TripDraft_tenantId_driverId_fkey" FOREIGN KEY ("tenantId", "driverId") REFERENCES "Driver"("tenantId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TripDraft" ADD CONSTRAINT "TripDraft_tenantId_vehicleId_fkey" FOREIGN KEY ("tenantId", "vehicleId") REFERENCES "Vehicle"("tenantId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TripDraftStop" ADD CONSTRAINT "TripDraftStop_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripDraftStop" ADD CONSTRAINT "TripDraftStop_tenantId_draftId_fkey" FOREIGN KEY ("tenantId", "draftId") REFERENCES "TripDraft"("tenantId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TripDraftDelivery" ADD CONSTRAINT "TripDraftDelivery_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripDraftDelivery" ADD CONSTRAINT "TripDraftDelivery_tenantId_draftId_fkey" FOREIGN KEY ("tenantId", "draftId") REFERENCES "TripDraft"("tenantId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TripDraftDelivery" ADD CONSTRAINT "TripDraftDelivery_tenantId_draftId_stopId_fkey" FOREIGN KEY ("tenantId", "draftId", "stopId") REFERENCES "TripDraftStop"("tenantId", "draftId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

