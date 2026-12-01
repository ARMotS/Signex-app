-- Draft collections (manual trip builder, session 8): collection jobs on a
-- draft, deployed as DATA collections — entered in Signex, not read off an
-- office sheet.
--
-- Purely additive. Collection.collectionSource defaults to PDF, which is what
-- every existing collection is. TripDraftCollection hangs off its draft and
-- stop by composite FKs (same scope, same draft) and cascades with them. No
-- unique on the invoice number: an invoice can have several returns; the
-- quantity cap in lib/draft-collections.ts stops a double book.
-- CreateEnum
CREATE TYPE "CollectionSource" AS ENUM ('PDF', 'DATA');

-- AlterTable
ALTER TABLE "TripDraft" ADD COLUMN     "collectionSeq" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Collection" ADD COLUMN     "collectionSource" "CollectionSource" NOT NULL DEFAULT 'PDF';

-- CreateTable
CREATE TABLE "TripDraftCollection" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '',
    "draftId" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "collectionNo" TEXT NOT NULL,
    "type" "CollectionType" NOT NULL,
    "upliftSubtype" "UpliftSubtype",
    "invoiceNo" TEXT,
    "invoiceNoNormalized" TEXT,
    "nop" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "reason" TEXT,
    "reasonNote" TEXT,
    "lines" JSONB NOT NULL,

    CONSTRAINT "TripDraftCollection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TripDraftCollection_tenantId_draftId_idx" ON "TripDraftCollection"("tenantId", "draftId");

-- CreateIndex
CREATE INDEX "TripDraftCollection_tenantId_invoiceNoNormalized_idx" ON "TripDraftCollection"("tenantId", "invoiceNoNormalized");

-- CreateIndex
CREATE INDEX "TripDraftCollection_stopId_idx" ON "TripDraftCollection"("stopId");

-- CreateIndex
CREATE UNIQUE INDEX "TripDraftCollection_tenantId_draftId_collectionNo_key" ON "TripDraftCollection"("tenantId", "draftId", "collectionNo");

-- AddForeignKey
ALTER TABLE "TripDraftCollection" ADD CONSTRAINT "TripDraftCollection_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripDraftCollection" ADD CONSTRAINT "TripDraftCollection_tenantId_draftId_fkey" FOREIGN KEY ("tenantId", "draftId") REFERENCES "TripDraft"("tenantId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TripDraftCollection" ADD CONSTRAINT "TripDraftCollection_tenantId_draftId_stopId_fkey" FOREIGN KEY ("tenantId", "draftId", "stopId") REFERENCES "TripDraftStop"("tenantId", "draftId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

