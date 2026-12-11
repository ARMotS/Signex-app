/**
 * courier-dispatch.ts
 * A manual courier dispatch (Courier → New courier dispatch): a courier trip
 * sheet built in Signex from invoices picked out of the invoice folder, for
 * when there is no Trip application export.
 *
 * Its output is an imported sheet's, row for row — CourierTripSheet +
 * customers + invoice rows, AWAITING_COLLECTION — so Collect & Sign, the
 * stamp, filing, the customer's confirmation email, the dashboard and the
 * Invoices chips treat it exactly as one. What differs: `source` MANUAL, an
 * SGX- number instead of a filename's, the courier company picked from
 * Contacts → Courier companies, and no original file.
 *
 * Manual BLOCKS where an import only flags (spec): an invoice that is not
 * AVAILABLE, or that the import's own checks would hold (no PDF, signed
 * in-house, on a run, on another courier sheet), is refused — nothing is
 * saved — instead of becoming a NEEDS_ATTENTION sheet. A missing contact or
 * email is a warning, as on an import (the email waits).
 */
import type { Prisma } from "@prisma/client";
import { isForeignKeyBlock } from "./db-errors";
import { scopedPrisma } from "./db-scoped";
import { logAudit } from "./audit";
import { readInvoiceNoPattern } from "./config";
import { normalizeInvoiceNo } from "./invoice-number";
import { listInvoiceFiles } from "./invoices";
import { ensureInvoices } from "./invoice-registry";
import { ALLOCATION_LABEL, readInvoiceAllocations } from "./invoice-allocation";
import { lockInvoiceKeys } from "./trip-office-edits";
import { issueCourierDispatchNumber } from "./trip-number";
import { contactFacts, gatherFacts } from "./courier-import";
import { assessCourierSheet, blocksHandover, companyKey, customersLabel, todayInJohannesburg } from "./courier-sheet";
import { dispatchCustomers, dispatchTotals, readDispatchInput, type DispatchProblem } from "./courier-dispatch-input";

export type DispatchResult =
  | { ok: true; id: string; courierSheetNo: string }
  | { ok: false; status: number; body: { error: string; code: string; [k: string]: unknown } };

function refuse(status: number, code: string, error: string, extra: Record<string, unknown> = {}): DispatchResult {
  return { ok: false, status, body: { error, code, ...extra } };
}

/**
 * The write's transaction limit. It takes one advisory lock per invoice and
 * writes the sheet, its customers and its lines: at the 200-invoice cap that
 * is a few hundred round trips to the pooler, past Prisma's 5 s default.
 * The route has 60 s.
 */
const DISPATCH_TX = { maxWait: 10_000, timeout: 30_000 } as const;

/** Thrown inside the transaction to roll it back with an answer. */
class DispatchRefused extends Error {
  constructor(public result: DispatchResult) {
    super("refused");
  }
}

export async function createCourierDispatch(
  tenantId: string,
  body: unknown,
  by: { id: string; name: string | null }
): Promise<DispatchResult> {
  const db = scopedPrisma(tenantId);
  const pattern = await readInvoiceNoPattern(tenantId);
  const keyOf = (n: string) => normalizeInvoiceNo(n, pattern);

  const { input, problems } = readDispatchInput(body, keyOf);
  if (problems.length > 0) {
    return refuse(400, "INVALID", problems[0].message, { problems: problems satisfies DispatchProblem[] });
  }

  // Another scope's company is simply not found.
  const company = await db.courierCompany.findFirst({
    where: { id: input.courierCompanyId },
    select: { id: true, name: true, isActive: true },
  });
  if (!company) return refuse(404, "COURIER_COMPANY_NOT_FOUND", "Courier company not found.");
  if (!company.isActive) {
    return refuse(409, "COURIER_COMPANY_INACTIVE", `${company.name} is deactivated — choose another courier company.`);
  }

  // The folder is the authority (the picker reads the index). Read strictly:
  // a folder that could not be read must not turn into "no PDF" for every
  // invoice, nor into "no signed copy".
  let files;
  try {
    files = await listInvoiceFiles(tenantId, { strict: true });
  } catch {
    return refuse(502, "FOLDER_UNREADABLE", "The invoice folder could not be read just now — try again in a moment.");
  }
  const signedKeys = new Set(files.filter((f) => f.isSigned).map((f) => keyOf(f.name)).filter(Boolean));

  const lines = input.lines.map((l, i) => ({ ...l, lineNo: i + 1, key: keyOf(l.invoiceNo) }));
  const keys = lines.map((l) => l.key);

  // Only an AVAILABLE invoice can go — as in the picker and the trip builder.
  const allocations = await readInvoiceAllocations(tenantId, keys, { signedKeys });
  const taken = lines
    .map((l) => ({ l, a: allocations.get(l.key) }))
    .filter(({ a }) => a && !a.selectable)
    .map(({ l, a }) => ({ invoiceNo: l.invoiceNo, state: a!.state, stateLabel: ALLOCATION_LABEL[a!.state] }));
  if (taken.length > 0) {
    return refuse(
      409,
      "INVOICE_NOT_AVAILABLE",
      `${taken.map((t) => `${t.invoiceNo} (${t.stateLabel.toLowerCase()})`).join(", ")} cannot go — already allocated.`,
      { invoices: taken }
    );
  }

  // The import's own checks, on the same facts.
  const customers = dispatchCustomers(lines);
  const { facts, contacts } = await gatherFacts(
    tenantId,
    lines.map((l) => ({ invoiceNo: l.invoiceNo, invoiceNoNormalized: l.key })),
    customers,
    { invoiceFiles: files }
  );
  const issues = assessCourierSheet({ lines: facts, customers: contactFacts(customers, contacts), readWarnings: [] });
  if (blocksHandover(issues)) {
    const blocks = issues.filter((i) => i.level === "block");
    return refuse(409, "NEEDS_ATTENTION", blocks.map((b) => b.message).join(" "), { issues: blocks });
  }

  // The registry first, as an import does: a failure here saves nothing.
  const customerOf = new Map(customers.map((c) => [c.key, c.name]));
  const invoiceIds = await ensureInvoices(
    tenantId,
    lines.map((l, i) => ({ invoiceNo: l.invoiceNo, pdfFilename: facts[i].invoiceFile, customerName: l.customerName })),
    pattern
  );
  const dated = await db.invoice.findMany({
    where: { id: { in: [...invoiceIds.values()] } },
    select: { id: true, invoiceDate: true },
  });
  const dateOf = new Map(dated.map((d) => [d.id, d.invoiceDate]));

  const { waybills, parcels } = dispatchTotals(lines);
  const only = customers.length === 1 ? contacts.get(customers[0].key) ?? null : null;
  const courierSheetNo = await issueCourierDispatchNumber(tenantId);

  let created: { id: string };
  try {
    created = await db.$transaction(async (tx) => {
      // One holder per invoice at a time (runs, drafts and edits take the
      // same lock): a run, draft or dispatch that took one of these since the
      // check above is found here, and nothing is saved.
      await lockInvoiceKeys(tenantId, tx, keys);
      const [onRun, onDraft, onCourier] = await Promise.all([
        tx.stop.findMany({ where: { invoiceNoNormalized: { in: keys } }, select: { invoiceNoNormalized: true } }),
        tx.tripDraftDelivery.findMany({ where: { invoiceNoNormalized: { in: keys } }, select: { invoiceNoNormalized: true } }),
        tx.courierTripSheetInvoice.findMany({ where: { invoiceNoNormalized: { in: keys } }, select: { invoiceNoNormalized: true } }),
      ]);
      // Named as this dispatch spells them, once each, with what holds them,
      // so the screen marks the rows as it does for the check above.
      const holder = new Map<string, "ON_RUN" | "ON_DRAFT" | "ON_COURIER_SHEET">();
      for (const c of onCourier) if (c.invoiceNoNormalized) holder.set(c.invoiceNoNormalized, "ON_COURIER_SHEET");
      for (const d of onDraft) if (d.invoiceNoNormalized) holder.set(d.invoiceNoNormalized, "ON_DRAFT");
      for (const s of onRun) if (s.invoiceNoNormalized) holder.set(s.invoiceNoNormalized, "ON_RUN");
      const held = lines
        .filter((l) => holder.has(l.key))
        .map((l) => {
          const state = holder.get(l.key)!;
          return { invoiceNo: l.invoiceNo, state, stateLabel: ALLOCATION_LABEL[state] };
        });
      if (held.length > 0) {
        throw new DispatchRefused(
          refuse(
            409,
            "INVOICE_NOT_AVAILABLE",
            `${held.map((h) => h.invoiceNo).join(", ")} was just put on a run, a draft or a courier sheet by someone else.`,
            { invoices: held }
          )
        );
      }

      const sheet = await tx.courierTripSheet.create({
        data: {
          source: "MANUAL",
          courierSheetNo,
          sheetDate: new Date(`${todayInJohannesburg()}T00:00:00Z`),
          courierCompany: company.name,
          courierCompanyId: company.id,
          customerName: customersLabel(customers.map((c) => c.name)),
          // The one customer's contact; with several, each customer row has its own.
          contactId: only?.id ?? null,
          customerEmail: only?.email?.trim() || null,
          parcels,
          waybills,
          status: "AWAITING_COLLECTION",
          issues: issues as unknown as Prisma.InputJsonValue,
          checkedAt: new Date(),
          // Nothing was uploaded: there is no original to keep.
          sourceFileName: "",
          importedById: by.id,
          importedByName: by.name,
        },
        select: { id: true },
      });
      // One write for every customer, then their ids by key (unique per sheet).
      await tx.courierTripSheetCustomer.createMany({
        data: customers.map((c, n) => {
          const contact = contacts.get(c.key) ?? null;
          return {
            courierSheetId: sheet.id,
            position: n + 1,
            customerName: c.name,
            customerKey: c.key,
            contactId: contact?.id ?? null,
            customerEmail: contact?.email?.trim() || null,
          };
        }),
      });
      const customerRows = await tx.courierTripSheetCustomer.findMany({
        where: { courierSheetId: sheet.id },
        select: { id: true, customerKey: true },
      });
      const customerIds = new Map(customerRows.map((c) => [c.customerKey, c.id]));
      await tx.courierTripSheetInvoice.createMany({
        data: lines.map((l, i) => {
          const invoiceId = invoiceIds.get(l.key) ?? null;
          return {
            courierSheetId: sheet.id,
            customerId: customerIds.get(companyKey(l.customerName)) ?? null,
            lineNo: l.lineNo,
            invoiceNo: l.invoiceNo,
            invoiceNoNormalized: l.key,
            invoiceId,
            invoiceFile: facts[i].invoiceFile,
            invoiceDate: invoiceId ? dateOf.get(invoiceId) ?? null : null,
            waybillNo: l.waybillNo,
            parcels: l.parcels,
          };
        }),
      });
      return sheet;
    }, DISPATCH_TX);
  } catch (err) {
    if (err instanceof DispatchRefused) return err.result;
    // The courier company was deleted since it was read above.
    if (isForeignKeyBlock(err) && !(await db.courierCompany.findFirst({ where: { id: company.id }, select: { id: true } }))) {
      return refuse(404, "COURIER_COMPANY_NOT_FOUND", `${company.name} was just deleted — choose another courier company.`);
    }
    throw err;
  }

  await logAudit({
    action: "COURIER_DISPATCH_CREATE",
    entity: "courier_sheet",
    entityId: created.id,
    userName: by.name ?? undefined,
    details: `Created courier dispatch ${courierSheetNo} with ${company.name} for ${[...customerOf.values()].join(", ")} (${lines.length} invoice${
      lines.length === 1 ? "" : "s"
    })`,
    tenantId,
  });
  return { ok: true, id: created.id, courierSheetNo };
}
