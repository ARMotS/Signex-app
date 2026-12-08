/**
 * courier-customers.ts
 * The customers of a courier trip sheet (several allowed since 2026-12-08),
 * and the sheet's own customer and email columns, which follow them.
 *
 * Each customer is a CourierTripSheetCustomer row with its own contact and
 * its own confirmation email; each invoice row points at its customer. The
 * sheet keeps, for everything that reads only the sheet (the list, the
 * dashboard, a tab on the previous bundle):
 *   - customerName: the one name, or "FIRST + 2 more"
 *   - contactId / customerEmail: the one customer's, null when there are
 *     several — so the previous bundle, should it ever run again, finds no
 *     address for a several-customer sheet rather than mailing one customer
 *     everybody's invoices
 *   - emailStatus & co: a roll-up of the customers' (rollUpEmailStatus)
 *
 * Everything here runs in the caller's scope.
 */

import { scopedPrisma } from "./db-scoped";
import { companyKey, customersLabel, rollUpEmailStatus, type CourierEmailState } from "./courier-sheet";

/** The scoped client, or a transaction on it. */
type Db = Pick<ReturnType<typeof scopedPrisma>, "courierTripSheet" | "courierTripSheetCustomer">;

/**
 * Invoice rows with no customer — written by the previous bundle, should it
 * run after the migration — join the customer named by the sheet, made if
 * missing from the sheet's own contact and email state. A no-op otherwise
 * (one count). Idempotent: the customer is keyed per sheet.
 */
export async function adoptOrphanLines(tenantId: string, sheetId: string): Promise<void> {
  const db = scopedPrisma(tenantId);
  const orphans = await db.courierTripSheetInvoice.count({ where: { courierSheetId: sheetId, customerId: null } });
  if (orphans === 0) return;
  const sheet = await db.courierTripSheet.findFirst({
    where: { id: sheetId },
    select: {
      customerName: true,
      contactId: true,
      customerEmail: true,
      emailStatus: true,
      emailAttempts: true,
      emailLastAttemptAt: true,
      emailSentAt: true,
      emailRecipient: true,
      emailError: true,
    },
  });
  if (!sheet) return;
  const key = companyKey(sheet.customerName) || "customer";
  const find = () =>
    db.courierTripSheetCustomer.findFirst({
      where: { courierSheetId: sheetId, customerKey: key },
      select: { id: true },
    });
  let customer = await find();
  if (!customer) {
    try {
      customer = await db.courierTripSheetCustomer.create({
        data: {
          courierSheetId: sheetId,
          position: (await db.courierTripSheetCustomer.count({ where: { courierSheetId: sheetId } })) + 1,
          customerName: sheet.customerName,
          customerKey: key,
          contactId: sheet.contactId,
          customerEmail: sheet.customerEmail,
          emailStatus: sheet.emailStatus,
          emailAttempts: sheet.emailAttempts,
          emailLastAttemptAt: sheet.emailLastAttemptAt,
          emailSentAt: sheet.emailSentAt,
          emailRecipient: sheet.emailRecipient,
          emailError: sheet.emailError,
        },
        select: { id: true },
      });
    } catch (err) {
      // Two requests adopting at once (two tabs, the daily job): the unique
      // [tenantId, courierSheetId, customerKey] lets one create; the other
      // uses the row it made.
      if ((err as { code?: string }).code !== "P2002") throw err;
      customer = await find();
      if (!customer) throw err;
    }
  }
  await db.courierTripSheetInvoice.updateMany({
    where: { courierSheetId: sheetId, customerId: null },
    data: { customerId: customer.id },
  });
}

/**
 * The sheet's customerName / contactId / customerEmail from its customers, as
 * they stand. Customers left with no invoice (the last one taken off the
 * sheet) are dropped first.
 */
export async function refreshSheetCustomers(tenantId: string, sheetId: string, db: Db = scopedPrisma(tenantId)): Promise<void> {
  await db.courierTripSheetCustomer.deleteMany({ where: { courierSheetId: sheetId, invoices: { none: {} } } });
  const customers = await db.courierTripSheetCustomer.findMany({
    where: { courierSheetId: sheetId },
    orderBy: { position: "asc" },
    select: { customerName: true, contactId: true, customerEmail: true },
  });
  if (customers.length === 0) return;
  const one = customers.length === 1 ? customers[0] : null;
  await db.courierTripSheet.updateMany({
    where: { id: sheetId },
    data: {
      customerName: customersLabel(customers.map((c) => c.customerName)),
      contactId: one?.contactId ?? null,
      customerEmail: one?.customerEmail ?? null,
    },
  });
}

/**
 * The sheet's email columns from its customers' — written after every send
 * attempt, so the list, the dashboard, the daily job's first look and the
 * office's sync cursor move with them.
 */
export async function rollUpCourierEmail(tenantId: string, sheetId: string): Promise<void> {
  // Read and write under the sheet's row lock: two sends finishing at once
  // (the automatic one and an office Send) must not write their roll-ups in
  // the wrong order, which left the sheet on an old status for good.
  await scopedPrisma(tenantId).$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "CourierTripSheet"
      WHERE "id" = ${sheetId} AND "tenantId" = ${tenantId}
      FOR NO KEY UPDATE`;
    if (locked.length === 0) return;
    await writeRollUp(tx, sheetId);
  });
}

async function writeRollUp(db: Db, sheetId: string): Promise<void> {
  const customers = await db.courierTripSheetCustomer.findMany({
    where: { courierSheetId: sheetId },
    orderBy: { position: "asc" },
    select: {
      customerName: true,
      emailStatus: true,
      emailAttempts: true,
      emailLastAttemptAt: true,
      emailSentAt: true,
      emailRecipient: true,
      emailError: true,
    },
  });
  if (customers.length === 0) return;
  const status = rollUpEmailStatus(customers.map((c) => c.emailStatus as CourierEmailState));
  const latest = (dates: (Date | null)[]) =>
    dates.reduce<Date | null>((max, d) => (d && (!max || d > max) ? d : max), null);
  const several = customers.length > 1;
  const failed = customers.find((c) => c.emailStatus === "FAILED");
  const recipients = [...new Set(customers.map((c) => c.emailRecipient).filter((r): r is string => !!r))];
  await db.courierTripSheet.updateMany({
    where: { id: sheetId },
    data: {
      emailStatus: status,
      emailAttempts: Math.max(...customers.map((c) => c.emailAttempts)),
      emailLastAttemptAt: latest(customers.map((c) => c.emailLastAttemptAt)),
      emailSentAt: latest(customers.map((c) => c.emailSentAt)),
      emailRecipient: recipients.length ? recipients.join(", ").slice(0, 500) : null,
      emailError: failed
        ? `${several ? `${failed.customerName}: ` : ""}${failed.emailError ?? "the mail server rejected it"}`.slice(0, 2000)
        : null,
    },
  });
}

/**
 * A send the previous bundle made after the migration (a rollback, then
 * forward again): it wrote SENT on the sheet only, leaving the sheet's one
 * customer at NOT_SENT / NO_EMAIL / FAILED — which would send it again. That
 * customer takes the sheet's send. Only a one-customer sheet: the previous
 * bundle finds no address for a several-customer one (no sheet contact). A
 * no-op otherwise; this bundle never leaves the two apart (the roll-up copies
 * a lone customer's status to the sheet).
 */
export async function adoptSheetSend(tenantId: string, sheetId: string): Promise<void> {
  const db = scopedPrisma(tenantId);
  const sheet = await db.courierTripSheet.findFirst({
    where: { id: sheetId, emailStatus: "SENT", emailSentAt: { not: null } },
    select: {
      emailAttempts: true,
      emailLastAttemptAt: true,
      emailSentAt: true,
      emailRecipient: true,
      customers: { select: { id: true, emailStatus: true, emailSentAt: true, emailAttempts: true } },
    },
  });
  if (!sheet || sheet.customers.length !== 1) return;
  const [c] = sheet.customers;
  if (c.emailStatus === "SENT" || c.emailStatus === "SENDING") return;
  if (c.emailSentAt && sheet.emailSentAt && c.emailSentAt >= sheet.emailSentAt) return;
  await db.courierTripSheetCustomer.updateMany({
    where: { id: c.id, emailStatus: c.emailStatus },
    data: {
      emailStatus: "SENT",
      emailSentAt: sheet.emailSentAt,
      emailLastAttemptAt: sheet.emailLastAttemptAt,
      emailRecipient: sheet.emailRecipient,
      emailAttempts: Math.max(c.emailAttempts, sheet.emailAttempts),
      emailError: null,
    },
  });
}
