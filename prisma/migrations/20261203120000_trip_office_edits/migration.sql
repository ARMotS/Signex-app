-- Editing a trip after it went out (Trip Sheets → a live trip card): the
-- notice the driver's run shows, and an audit action for the edits.
--
-- Purely additive. officeEdits is a short JSON list of what the office
-- changed ([{ at, text }], the last 20); null on every existing trip, which
-- reads as "never edited". The audit log stays the record of who did what.
-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'TRIP_EDIT';

-- AlterTable
ALTER TABLE "TripSheet" ADD COLUMN "officeEdits" JSONB;
