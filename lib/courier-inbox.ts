/**
 * courier-inbox.ts
 * Courier trip sheets arriving by folder: the Trip application saves each one
 * straight into the courier folder (lib/courier-folder.ts), and Signex
 * imports it as if it had been uploaded, then files it in {YYYY}/{MM}/.
 *
 * No scheduler, as with credit notes: opening the Courier tab schedules a look
 * after the response, throttled per scope to once a minute by a claim on
 * CloudAccount.courierCheckedAt; "Check folder" forces one (5s lease).
 *
 * A look is bounded twice: at most INBOX_PER_LOOK files, and no file is
 * started after INBOX_BUDGET_MS — the route has 60 s, and a look killed by the
 * limit answers the office's "Check folder" with no reply at all. What is
 * left is reported (`remaining`) and done by the next look. New files are
 * read before files that failed earlier, and those least recently tried
 * first, so a pile of failures can never starve a new sheet — nor one failure
 * that keeps timing out starve the rest (it is moved to the back before it is
 * read). The invoice folder is listed once per look, not once per file.
 *
 * Importing needs no one to review it first: it only creates the sheet —
 * nothing reaches a customer or a courier, and the checks that block the
 * handover still run. A file that cannot be imported stays where it is and
 * is listed with its reason (CourierImportFailure); it is read again when it
 * changes, after a cool-down, or on "Check folder" — not on every look.
 *
 * A file whose sheet is already imported (the same sheet number — uploaded by
 * hand, or saved twice) is not a failure: the copy is filed beside the
 * original in {YYYY}/{MM}/ and leaves the list.
 */

import { after } from "next/server";
import { scopedPrisma } from "./db-scoped";
import { downloadFileById, listFolderById } from "./microsoft-graph";
import { fileCourierOriginal, resolveCourierFolder, type CourierFolder } from "./courier-folder";
import { CourierError, importCourierSheet, storeCourierOriginal, type SharedInvoiceListing } from "./courier-import";
import { listInvoiceFiles } from "./invoices";
import { readSheetFilename } from "./sheet-filename";
import { logAudit } from "./audit";

export const INBOX_INTERVAL_MS = 60_000;
export const INBOX_FORCED_INTERVAL_MS = 5_000;
export const INBOX_FAILURE_RETRY_MS = 15 * 60_000;
export const INBOX_PER_LOOK = 25;
/** No file is started after this much of a look (the route allows 60 s). */
export const INBOX_BUDGET_MS = 35_000;

/** A copy of an imported sheet whose move out of the folder failed — listed, unlike DUPLICATE. */
export const COPY_NOT_FILED = "COPY_NOT_FILED";

/** Who an import from the folder is recorded as. */
export const FOLDER_IMPORTER = { id: "courier-folder", name: "Courier Trip Sheets folder" };

export interface InboxFile {
  id: string;
  name: string;
  lastModified: string;
}

/**
 * An Excel file the Trip application saved. Not Excel's own lock file
 * ("~$cts-200189-p5.xlsx", synced while someone has the sheet open), not a
 * hidden file, not a folder (the {YYYY} folders live here too).
 */
export function isCourierSheetFile(name: string): boolean {
  return /\.xlsx?$/i.test(name) && !name.startsWith("~$") && !name.startsWith(".");
}

/**
 * The courier sheet number a file name states, when it says plainly that it
 * is a courier sheet ("cts-200189-p5.xlsx", "Courier Trip Sheet 200189").
 * Only then: a bare number could be anything, and this decides that a file
 * is a copy of a sheet already imported without reading it.
 */
export function courierSheetNoOf(fileName: string): string | null {
  const read = readSheetFilename(fileName);
  return read?.kind === "COURIER_TRIP_SHEET" ? read.number : null;
}

export interface InboxPlan {
  /** Already imported, but its move into {YYYY}/{MM} did not finish. */
  refile: InboxFile[];
  /** A copy of a sheet already imported (same sheet number): file it beside the original. */
  copies: { file: InboxFile; sheetId: string }[];
  /** To read and import: new files oldest first, then earlier failures least recently tried first. */
  read: InboxFile[];
  /** Waiting to be read, past this look's INBOX_PER_LOOK. */
  later: number;
  /** Failures whose file is no longer in the folder. */
  gone: string[];
}

/** What one look should do. Pure, so the rules are tested on their own. */
export function planInboxLook(input: {
  files: InboxFile[];
  /** Item ids of files already imported (a sheet's sourceFileId). */
  imported: Set<string>;
  /** Sheet numbers already imported in this scope, to the sheet's id. */
  sheetNos?: Map<string, string>;
  failures: Map<string, { lastModified: Date | null; updatedAt: Date }>;
  now: Date;
  force: boolean;
}): InboxPlan {
  const sheets = input.files.filter((f) => isCourierSheetFile(f.name));
  const refile = sheets.filter((f) => input.imported.has(f.id));
  // A file that failed (a read, or a copy's move) is tried again when it
  // changes, after the cool-down, or on "Check folder" — not on every look.
  const isDue = (f: InboxFile) => {
    const failure = input.failures.get(f.id);
    if (!failure || input.force) return true;
    const changed = !failure.lastModified || new Date(f.lastModified).getTime() > failure.lastModified.getTime();
    return changed || input.now.getTime() - failure.updatedAt.getTime() >= INBOX_FAILURE_RETRY_MS;
  };
  const copies: InboxPlan["copies"] = [];
  const waiting: InboxFile[] = [];
  for (const f of sheets) {
    if (input.imported.has(f.id)) continue;
    const no = courierSheetNoOf(f.name);
    const sheetId = no ? input.sheetNos?.get(no) : undefined;
    if (sheetId) {
      if (isDue(f)) copies.push({ file: f, sheetId });
    } else waiting.push(f);
  }
  const due = waiting.filter(isDue);
  const fresh = due
    .filter((f) => !input.failures.has(f.id))
    .sort((a, b) => a.lastModified.localeCompare(b.lastModified));
  const retried = due
    .filter((f) => input.failures.has(f.id))
    .sort((a, b) => input.failures.get(a.id)!.updatedAt.getTime() - input.failures.get(b.id)!.updatedAt.getTime());
  const ordered = [...fresh, ...retried];
  const present = new Set(input.files.map((f) => f.id));
  const gone = [...input.failures.keys()].filter((id) => !present.has(id));
  return {
    refile,
    copies,
    read: ordered.slice(0, INBOX_PER_LOOK),
    later: Math.max(0, ordered.length - INBOX_PER_LOOK),
    gone,
  };
}

export type InboxResult =
  | { outcome: "not_configured" }
  | { outcome: "throttled" }
  | { outcome: "error"; error: string }
  | {
      outcome: "checked";
      imported: number;
      failed: number;
      refiled: number;
      /** Copies of sheets already imported, filed beside the original. */
      alreadyImported: number;
      /** Left for the next look: this one ran out of time or reached INBOX_PER_LOOK. */
      remaining: number;
      waiting: number;
    };

/** Look in the courier folder once — see the module comment. */
export async function checkCourierInbox(
  tenantId: string,
  { force = false, budgetMs = INBOX_BUDGET_MS }: { force?: boolean; budgetMs?: number } = {}
): Promise<InboxResult> {
  const startedAt = Date.now();
  const outOfTime = () => Date.now() - startedAt > budgetMs;
  const db = scopedPrisma(tenantId);
  const account = await db.cloudAccount.findFirst({
    where: { provider: "onedrive" },
    select: { id: true, courierCheckedAt: true },
  });
  if (!account) return { outcome: "not_configured" };

  const minInterval = force ? INBOX_FORCED_INTERVAL_MS : INBOX_INTERVAL_MS;
  if (account.courierCheckedAt && Date.now() - account.courierCheckedAt.getTime() < minInterval) {
    return { outcome: "throttled" };
  }
  // Two looks at once: one claims, the other stands down.
  const claim = await db.cloudAccount.updateMany({
    where: { id: account.id, courierCheckedAt: account.courierCheckedAt },
    data: { courierCheckedAt: new Date() },
  });
  if (claim.count === 0) return { outcome: "throttled" };

  let folder: CourierFolder | null;
  let files: InboxFile[];
  try {
    folder = await resolveCourierFolder(tenantId, { create: false });
    if (!folder) return { outcome: "not_configured" };
    files = (await listFolderById(tenantId, folder.itemId))
      .filter((item) => item.file)
      .map((item) => ({ id: item.id, name: item.name, lastModified: item.lastModifiedDateTime }));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await db.cloudAccount.updateMany({ where: { id: account.id }, data: { courierError: error.slice(0, 500) } });
    return { outcome: "error", error };
  }
  await db.cloudAccount.updateMany({ where: { id: account.id, courierError: { not: null } }, data: { courierError: null } });

  const numbers = [...new Set(files.map((f) => courierSheetNoOf(f.name)).filter((n): n is string => !!n))];
  const [sheets, numbered, failureRows] = await Promise.all([
    db.courierTripSheet.findMany({
      where: { sourceFileId: { in: files.map((f) => f.id) } },
      select: { id: true, sourceFileId: true },
    }),
    numbers.length
      ? db.courierTripSheet.findMany({ where: { courierSheetNo: { in: numbers } }, select: { id: true, courierSheetNo: true } })
      : Promise.resolve([]),
    db.courierImportFailure.findMany({ select: { itemId: true, lastModified: true, updatedAt: true } }),
  ]);
  const sheetByItem = new Map(sheets.map((s) => [s.sourceFileId!, s.id]));
  const plan = planInboxLook({
    files,
    imported: new Set(sheetByItem.keys()),
    sheetNos: new Map(numbered.map((s) => [s.courierSheetNo, s.id])),
    failures: new Map(failureRows.map((f) => [f.itemId, f])),
    now: new Date(),
    force,
  });

  let remaining = plan.later;
  let refiled = 0;
  let imported = 0;
  let failed = 0;
  for (const file of plan.refile) {
    if (outOfTime()) {
      remaining++;
      continue;
    }
    if ((await storeCourierOriginal(tenantId, sheetByItem.get(file.id)!, FOLDER_IMPORTER.name)).ok) refiled++;
  }

  let alreadyImported = 0;
  for (const { file, sheetId } of plan.copies) {
    if (outOfTime()) {
      remaining++;
      continue;
    }
    if (await fileCopy(tenantId, folder, sheetId, file)) alreadyImported++;
    else failed++;
  }

  // Listed on the first file that needs it, then shared by the rest.
  let invoiceFiles: SharedInvoiceListing | undefined;
  for (const file of plan.read) {
    if (outOfTime()) {
      remaining++;
      continue;
    }
    // To the back of the queue before it is read: a file that runs a look
    // out of time must not be first again on every look after it.
    await db.courierImportFailure.updateMany({ where: { itemId: file.id }, data: { updatedAt: new Date() } });
    try {
      const buffer = await downloadFileById(tenantId, file.id);
      invoiceFiles ??= listInvoiceFiles(tenantId);
      await importCourierSheet(
        tenantId,
        { buffer, filename: file.name, templateId: null, prompts: {} },
        FOLDER_IMPORTER,
        { originalItemId: file.id, invoiceFiles }
      );
      await db.courierImportFailure.deleteMany({ where: { itemId: file.id } });
      imported++;
    } catch (err) {
      // Its sheet number, read by the template, is already imported: a copy, not a failure.
      const existingId = err instanceof CourierError && err.code === "DUPLICATE" ? (err.extra.existingId as string | undefined) : undefined;
      if (existingId) {
        // A look running at the same moment imported this very file (its
        // sheet's original): that look files it — never moved here as a copy.
        const own = await db.courierTripSheet.count({ where: { id: existingId, sourceFileId: file.id } });
        if (own) {
          await db.courierImportFailure.deleteMany({ where: { itemId: file.id } });
          continue;
        }
        if (await fileCopy(tenantId, folder, existingId, file)) {
          alreadyImported++;
          continue;
        }
        failed++;
        continue;
      }
      failed++;
      const code = err instanceof CourierError ? err.code : "ERROR";
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
      await recordFailure(tenantId, file, code, error);
    }
  }

  if (plan.gone.length) await db.courierImportFailure.deleteMany({ where: { itemId: { in: plan.gone } } });

  const waiting =
    files.filter((f) => isCourierSheetFile(f.name) && !sheetByItem.has(f.id)).length - imported - alreadyImported;
  return { outcome: "checked", imported, failed, refiled, alreadyImported, remaining, waiting: Math.max(0, waiting) };
}

async function recordFailure(tenantId: string, file: InboxFile, code: string, error: string): Promise<void> {
  const db = scopedPrisma(tenantId);
  const existing = await db.courierImportFailure.findFirst({ where: { itemId: file.id }, select: { id: true } });
  const data = { fileName: file.name, lastModified: new Date(file.lastModified), code, error };
  if (existing) {
    await db.courierImportFailure.updateMany({ where: { id: existing.id }, data: { ...data, attempts: { increment: 1 } } });
  } else {
    await db.courierImportFailure.create({ data: { itemId: file.id, ...data } });
  }
}

/**
 * A second copy of a sheet already imported: moved beside the sheet's own
 * original in {YYYY}/{MM}/ (CTS{no}_{CUSTOMER}_2.xlsx — never replacing a
 * file), so the folder root again holds only what waits. Nothing is deleted.
 * False when the move failed — the file stays, recorded, for the next look.
 */
async function fileCopy(tenantId: string, folder: CourierFolder, sheetId: string, file: InboxFile): Promise<boolean> {
  const db = scopedPrisma(tenantId);
  const sheet = await db.courierTripSheet.findFirst({
    where: { id: sheetId },
    select: {
      courierSheetNo: true,
      customerName: true,
      sheetDate: true,
      customers: { orderBy: { position: "asc" }, select: { customerName: true } },
    },
  });
  if (!sheet) return false;
  try {
    const filed = await fileCourierOriginal(
      tenantId,
      folder,
      {
        courierSheetNo: sheet.courierSheetNo,
        customerName: sheet.customers.length ? sheet.customers.map((c) => c.customerName) : sheet.customerName,
        sheetDate: sheet.sheetDate.toISOString().slice(0, 10),
        sourceFileName: file.name,
      },
      { move: { itemId: file.id } }
    );
    await db.courierImportFailure.deleteMany({ where: { itemId: file.id } });
    await logAudit({
      action: "CONFIG_UPDATE",
      entity: "courier_sheet",
      entityId: sheetId,
      userName: FOLDER_IMPORTER.name,
      details: `${file.name} in the courier folder is a copy of courier trip sheet ${sheet.courierSheetNo}, already imported — filed at ${filed.path}`,
      tenantId,
    });
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Its own code, and listed: the office must hear why the file is still
    // in the folder (DUPLICATE rows are hidden — there is nothing to do).
    await recordFailure(
      tenantId,
      file,
      COPY_NOT_FILED,
      `Courier trip sheet ${sheet.courierSheetNo} is already imported, but this copy could not be moved out of the folder: ${reason}`.slice(0, 1000)
    );
    return false;
  }
}

/** Look at the courier folder after the response — the Courier tab calls this on open. */
export function scheduleCourierInbox(tenantId: string): void {
  try {
    after(() =>
      checkCourierInbox(tenantId).catch((err) => console.error(`Courier folder check failed for scope ${tenantId}:`, err))
    );
  } catch {
    // No request scope.
  }
}

export interface InboxState {
  /** OneDrive is connected (the folder only exists there). */
  connected: boolean;
  /** The folder, when one is known; null until chosen or first created. */
  folderPath: string | null;
  checkedAt: string | null;
  error: string | null;
  failures: { itemId: string; fileName: string; code: string; error: string; updatedAt: string }[];
}

/**
 * What the Courier tab shows about the folder. Database only — no OneDrive
 * call. A failed file whose sheet has been imported since (uploaded by hand,
 * or a copy) is not listed: there is nothing left to do about it, and the
 * next look files the copy away.
 */
export async function courierInboxState(tenantId: string): Promise<InboxState> {
  const db = scopedPrisma(tenantId);
  const [account, failures] = await Promise.all([
    db.cloudAccount.findFirst({
      where: { provider: "onedrive" },
      select: { courierFolderPath: true, courierCheckedAt: true, courierError: true },
    }),
    db.courierImportFailure.findMany({
      orderBy: { updatedAt: "desc" },
      select: { itemId: true, fileName: true, code: true, error: true, updatedAt: true },
    }),
  ]);
  const numbers = [...new Set(failures.map((f) => courierSheetNoOf(f.fileName)).filter((n): n is string => !!n))];
  const imported = new Set(
    numbers.length
      ? (await db.courierTripSheet.findMany({ where: { courierSheetNo: { in: numbers } }, select: { courierSheetNo: true } })).map(
          (s) => s.courierSheetNo
        )
      : []
  );
  const open = failures.filter((f) => {
    // A copy that could not be moved is still the office's to sort out.
    if (f.code === COPY_NOT_FILED) return true;
    if (f.code === "DUPLICATE") return false;
    const no = courierSheetNoOf(f.fileName);
    return !no || !imported.has(no);
  });
  return {
    connected: !!account,
    folderPath: account?.courierFolderPath ?? null,
    checkedAt: account?.courierCheckedAt?.toISOString() ?? null,
    error: account?.courierError ?? null,
    failures: open.map((f) => ({ ...f, updatedAt: f.updatedAt.toISOString() })),
  };
}
