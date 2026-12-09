-- Credit note details typed in by the office (2026-12-09): whatever the reader
-- could not get off the PDF — the invoice it credits, the customer, the
-- number, date, totals, lines. Purely additive: the previous bundle neither
-- reads nor writes these columns.
--
-- Rollback note: the new AuditAction value is not in the previous bundle's
-- Prisma client. Once a correction has been audited, an older bundle (a
-- rollback, or another branch's preview on the shared database) that reads
-- that scope's AuditLog fails on the unknown value until this bundle is
-- back. As with every earlier ADD VALUE here; nothing is lost.

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'CREDIT_NOTE_CORRECT';

-- AlterTable
ALTER TABLE "CreditNote" ADD COLUMN     "correctedAt" TIMESTAMP(3),
ADD COLUMN     "correctedBy" TEXT,
ADD COLUMN     "correctedFieldBy" JSONB,
ADD COLUMN     "correctedFields" TEXT[] DEFAULT ARRAY[]::TEXT[];
