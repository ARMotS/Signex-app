/**
 * Collection file utilities and the record-an-outcome path.
 *
 * A collection is the mirror image of a delivery: the driver takes goods AWAY
 * from the customer and captures a signature for it. This module is to
 * collections what lib/invoices.ts is to invoices, and deliberately mirrors it —
 * same folder-resolution order, same OneDrive-first/local-fallback structure,
 * same traversal guards, same filename sanitising.
 *
 * Every function takes `tenantId` first and it is REQUIRED. The folder path is
 * read from that scope's AppConfig and any OneDrive access uses that scope's own
 * connection, so one ADMIN can neither list, read, sign nor download another's
 * collection documents.
 *
 * ── The folder is a SIBLING of the invoice folder ─────────────────────────
 * Not a subfolder. `listInvoiceFiles` enumerates the invoice folder and treats
 * every PDF in it as an invoice, so a Collections folder nested inside it would
 * turn every collection document into a phantom invoice — and the reverse for a
 * nested invoice folder. `assertCollectionsFolderIsSibling` refuses both
 * arrangements at configuration time rather than leaving them to be discovered
 * as mismatched paperwork at a customer's door.
 *
 *   /Signex/{Tenant}/Invoices      ← invoices + invoices/signed
 *   /Signex/{Tenant}/Collections   ← Pending/ + Signed/
 */

import fs from "fs";
import path from "path";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import type { CollectionStatus, CollectionType, UpliftSubtype } from "@prisma/client";
import { readConfig } from "./config";
import { scopedPrisma } from "./db-scoped";
import { formatSaDateTime } from "./sa-time";
import {
  getOneDriveCollectionsSource,
  listOneDriveCollectionDocuments,
  listOneDriveSignedCollections,
  downloadCollectionByName,
  downloadSignedCollectionByName,
  uploadSignedCollectionToOneDrive,
  getCollectionItemByName,
  deleteFileById,
  uploadPendingCollectionToOneDrive,
} from "./microsoft-graph";

/** Default fallback folder (relative to project root), as invoices does. */
const DEFAULT_FOLDER = path.join(process.cwd(), "collections");

/**
 * Subfolders of the collections folder.
 *
 * Pending holds documents the office has produced and the driver has not yet
 * actioned; an original is removed once a completed trip has fully superseded
 * it (removeSettledOriginals). Signed holds the stamped output and is
 * permanent — nothing is deleted or moved out of it when a trip is closed,
 * because it is the physical record behind a credit note.
 */
export const PENDING_SUBFOLDER = "Pending";
export const SIGNED_SUBFOLDER = "Signed";

/** Get this scope's collections folder path (config DB → env var → default). */
export async function getCollectionsFolderPath(tenantId: string): Promise<string> {
  const config = await readConfig(tenantId);
  if (config.collectionsFolderPath && config.collectionsFolderPath.trim() !== "") {
    return config.collectionsFolderPath;
  }
  return process.env.COLLECTIONS_FOLDER_PATH || DEFAULT_FOLDER;
}

// ─── Sibling check ────────────────────────────────────────────────────────

/** Normalise a path for containment comparison. Windows paths are case-blind. */
function normalizeForCompare(p: string): string {
  return path
    .resolve(p)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

/** True when `child` is `parent` or sits underneath it. */
function isWithin(parent: string, child: string): boolean {
  const a = normalizeForCompare(parent);
  const b = normalizeForCompare(child);
  if (a === b) return true;
  return b.startsWith(a + path.sep) || b.startsWith(a + "/");
}

export interface SiblingCheck {
  ok: boolean;
  error?: string;
}

/**
 * Refuse a collections folder that overlaps the invoice folder, in either
 * direction.
 *
 * The two listings are extension-based — every PDF in the invoice folder is an
 * invoice, every PDF in Collections/Pending is a collection document. Nesting
 * one inside the other silently cross-contaminates both, and the failure shows
 * up as a driver holding the wrong paperwork rather than as an error. Cheaper to
 * refuse the configuration.
 */
export function assertCollectionsFolderIsSibling(
  invoiceFolderPath: string | null | undefined,
  collectionsFolderPath: string | null | undefined
): SiblingCheck {
  const inv = (invoiceFolderPath ?? "").trim();
  const col = (collectionsFolderPath ?? "").trim();
  if (!inv || !col) return { ok: true };

  if (isWithin(inv, col)) {
    return {
      ok: false,
      error:
        "The collections folder is inside the invoice folder. Every PDF in the invoice folder is treated as an invoice, so collection documents would be matched to stops as invoices. Put Collections alongside Invoices, not inside it.",
    };
  }

  if (isWithin(col, inv)) {
    return {
      ok: false,
      error:
        "The invoice folder is inside the collections folder. Invoices would be picked up as pending collection documents. Put Collections alongside Invoices, not around it.",
    };
  }

  return { ok: true };
}

/** True when either folder is, or sits inside, the other. Blank never overlaps. */
export function foldersOverlap(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? "").trim();
  const y = (b ?? "").trim();
  if (!x || !y) return false;
  return isWithin(x, y) || isWithin(y, x);
}

// ─── Collection number normalisation ──────────────────────────────────────

/**
 * Whatever an office writes in front of a collection number, on the trip
 * sheet or in the document's filename: Collection # 001, Col 001, COLL-001,
 * CO 001, C001, CR-001, UPL-001, CRCOL-1797, CR COL 1797, "Credit Collection
 * Sheet No. 1797". Any run of up to five lettered words, stripped only when a
 * digit follows — so the number itself is never touched, and letters AFTER it
 * still count: C001A stays 001A and never answers to C001.
 *
 * Deliberately wide (the client asked for it): the sheet writes 1797, the
 * file is CRCOL-1797, the printed sheet says 001797, and other offices will
 * write it their own way. The cost is that two numbers differing only in a
 * letter PREFIX (AB12 / CD12) read as one — acceptable for numbered sheets.
 */
const COLLECTION_PREFIX = /^(?:[A-Z]+[\s\-_.#:/]*){1,5}(?=\d)/;

/** Marks a duplicated file rather than a different collection: "C001 (1)", "C001 copy". */
const COPY_SUFFIX = /(?:\s*\(\d+\)|[\s_\-]*COPY(?:\s*\d+)?)$/;

/**
 * The keys a collection number is matched on, strongest first. Same scheme as
 * invoiceMatchKeys in lib/trip-parser.ts, run on both the COLLECTNO cell and
 * the document's filename stem:
 *
 *   0. exact     — prefix and separators removed   CO-001 → 001, C001A → 001A
 *   1. digits    — every non-digit removed         C001A  → 001
 *   2. unpadded  — leading zeros dropped           CO-001 → 1  (numeric only)
 *
 * So Col 001, 001, C001, CO-001 and CO 001 all find one another, and a sheet
 * that writes 1 still finds C001.pdf.
 */
export function collectionMatchKeys(raw: string): [string, string | null, string | null] {
  let value = String(raw ?? "").trim().toUpperCase();
  value = value.replace(/\.PDF$/, "").trim();
  value = value.replace(COPY_SUFFIX, "").trim();
  value = value.replace(COLLECTION_PREFIX, "").trim();

  const exact = value.replace(/[\s\-_./]/g, "");
  const digits = exact.replace(/\D/g, "") || null;
  // Only a purely numeric number is unpadded: C001A must not answer to "1",
  // which belongs to C001.
  const unpadded = /^\d+$/.test(exact) ? exact.replace(/^0+(?=\d)/, "") : null;

  return [exact, digits, unpadded];
}

/**
 * Whether two writings name the same collection — strictly: exact key or
 * zero-stripped number, never the digits-only fallback. That fallback is fine
 * for finding a document when nothing closer exists, but too loose for
 * confirming a sheet IS this row's collection: C001A is not C001.
 */
export function sameCollectionNumber(a: string, b: string): boolean {
  const [exactA, , unpaddedA] = collectionMatchKeys(a);
  const [exactB, , unpaddedB] = collectionMatchKeys(b);
  return (!!exactA && exactA === exactB) || (!!unpaddedA && unpaddedA === unpaddedB);
}

/** Normalise a collection number for filename matching (its exact key). */
export function normalizeCollectionNumber(raw: string): string {
  return collectionMatchKeys(raw)[0];
}

/** Characters Windows refuses in a filename, plus the path separators. */
const ILLEGAL_FILENAME_CHARS = /[<>:"|?*\\/]/g;

/**
 * Reduce a caller-supplied name to a safe collection filename, or null.
 *
 * Identical treatment to sanitizeInvoiceFilename: these names reach Graph path
 * addressing, which reads "/" as a separator and ".." as a parent.
 */
export function sanitizeCollectionFilename(raw: string): string | null {
  const base = String(raw ?? "")
    .split(/[\\/]/)
    .pop() ?? "";

  const stripped = Array.from(base.trim())
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join("")
    .replace(ILLEGAL_FILENAME_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped || stripped === "." || stripped === "..") return null;

  const withoutExt = stripped.replace(/\.pdf$/i, "").replace(/\.+$/, "").trim();
  if (!withoutExt) return null;

  return `${withoutExt.slice(0, 180)}.pdf`;
}

/**
 * The name a stamped collection document is filed under.
 *
 * The original filename pattern plus a status suffix, so Signed/ sorts next to
 * the paperwork it came from and accounts can see the outcome without opening
 * the file. A collection with no source document is named from its number, which
 * is the same thing the source document would have been named.
 */
export function signedCollectionFilename(
  sourceFilename: string | null | undefined,
  collectionNo: string,
  status: CollectionStatus
): string | null {
  const base = sourceFilename
    ? sourceFilename.replace(/\.pdf$/i, "")
    : String(collectionNo ?? "").trim();

  return sanitizeCollectionFilename(`${base}_${status}`);
}

// ─── Listing pending / signed documents ───────────────────────────────────

export interface CollectionDocument {
  /** Filename without extension */
  name: string;
  /** Full filename with extension */
  filename: string;
  sizeBytes: number;
  lastModified: string;
  /** Collection number extracted from the filename */
  collectionNo: string;
  /** OneDrive item id, when the source is OneDrive */
  itemId?: string;
}

/** Where a scope's collection documents were read from, and what was found. */
export interface CollectionsFolderListing {
  /** "onedrive" when a OneDrive collections folder is chosen, else "local" */
  source: "onedrive" | "local";
  /** The configured folder, as the admin chose it */
  folderPath: string | null;
  documents: CollectionDocument[];
  /**
   * Why the listing could not be trusted, if it could not. Reported rather than
   * swallowed: an unreadable folder used to come back as an empty one, so every
   * collection on a sheet read as "no document" with nothing to say why.
   */
  error?: string;
}

/**
 * List the pending collection documents for this scope, saying where it looked.
 *
 * Reads Collections/Pending and PDFs directly in the collections folder — see
 * listOneDriveCollectionDocuments for why both. Signed/ is never included: a
 * stamped document is no longer outstanding work. Uses OneDrive when a
 * collections folder is chosen there, otherwise the configured local folder,
 * exactly as listInvoiceFiles resolves.
 */
export async function listCollectionFolder(
  tenantId: string
): Promise<CollectionsFolderListing> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    const folderPath = onedrive.folderPath ?? null;
    try {
      const items = await listOneDriveCollectionDocuments(tenantId);
      const documents = items.map((item) => {
        const name = item.name.replace(/\.pdf$/i, "");
        return {
          name,
          filename: item.name,
          sizeBytes: item.size,
          lastModified: item.lastModifiedDateTime,
          collectionNo: name.toUpperCase(),
          itemId: item.id,
        };
      });
      return { source: "onedrive", folderPath, documents };
    } catch (err) {
      console.error("Failed to list OneDrive collection documents:", err);
      return {
        source: "onedrive",
        folderPath,
        documents: [],
        error: `Could not read the OneDrive collections folder: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const folderPath = await getCollectionsFolderPath(tenantId);
  if (!fs.existsSync(folderPath)) {
    // The usual cause on the hosted app: a local path was chosen in Settings,
    // and the server has no such disk. Only a OneDrive folder is reachable there.
    return {
      source: "local",
      folderPath,
      documents: [],
      error: `The collections folder "${folderPath}" does not exist on the server. Choose a OneDrive collections folder in Settings.`,
    };
  }
  return { source: "local", folderPath, documents: listCollectionDocumentsFromLocal(folderPath) };
}

/** The pending documents alone, for callers that only match against them. */
export async function listCollectionDocuments(
  tenantId: string
): Promise<CollectionDocument[]> {
  return (await listCollectionFolder(tenantId)).documents;
}

function readPdfDir(folder: string): CollectionDocument[] {
  if (!fs.existsSync(folder)) return [];

  const results: CollectionDocument[] = [];
  for (const filename of fs.readdirSync(folder)) {
    if (!filename.toLowerCase().endsWith(".pdf")) continue;
    try {
      const stats = fs.statSync(path.join(folder, filename));
      if (!stats.isFile()) continue;
      const name = path.parse(filename).name;
      results.push({
        name,
        filename,
        sizeBytes: stats.size,
        lastModified: stats.mtime.toISOString(),
        collectionNo: name.toUpperCase(),
      });
    } catch {
      // skip files we can't stat
    }
  }
  return results;
}

/** Pending/ first, then the folder root; on a name clash Pending/ wins. */
function listCollectionDocumentsFromLocal(folderPath: string): CollectionDocument[] {
  const pending = readPdfDir(path.join(folderPath, PENDING_SUBFOLDER));
  const seen = new Set(pending.map((d) => d.filename.toLowerCase()));
  const root = readPdfDir(folderPath).filter((d) => !seen.has(d.filename.toLowerCase()));
  return [...pending, ...root];
}

/** List the stamped documents in Collections/Signed for this scope. */
export async function listSignedCollectionDocuments(
  tenantId: string
): Promise<CollectionDocument[]> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    try {
      const items = await listOneDriveSignedCollections(tenantId);
      return items.map((item) => {
        const name = item.name.replace(/\.pdf$/i, "");
        return {
          name,
          filename: item.name,
          sizeBytes: item.size,
          lastModified: item.lastModifiedDateTime,
          collectionNo: name.toUpperCase(),
          itemId: item.id,
        };
      });
    } catch (err) {
      console.error("Failed to list OneDrive signed collections:", err);
      return [];
    }
  }

  const folderPath = await getCollectionsFolderPath(tenantId);
  return readPdfDir(path.join(folderPath, SIGNED_SUBFOLDER));
}

/**
 * Build the collection-number → document lookup used when a trip sheet is
 * parsed.
 *
 * Every key tier (collectionMatchKeys) is registered for all documents before
 * the next, so an exact name is never shadowed by another document's looser
 * key: "CR-00412" on the sheet still finds "412.pdf", but C001 and C001A each
 * keep their own document.
 */
export function buildCollectionLookup(
  documents: CollectionDocument[]
): Map<string, CollectionDocument> {
  const lookup = new Map<string, CollectionDocument>();
  const keyed = documents.map((doc) => ({ doc, keys: collectionMatchKeys(doc.collectionNo) }));
  for (let tier = 0; tier < 3; tier++) {
    for (const { doc, keys } of keyed) {
      const key = keys[tier];
      if (key && !lookup.has(key)) lookup.set(key, doc);
    }
  }
  return lookup;
}

/**
 * The source document for a live collection: the one matched at import, or —
 * when nothing matched then — whatever now matches its number in the folder.
 *
 * A collection's document is matched once, when the trip sheet is imported.
 * One with no document at that moment (the office had not papered it yet, or
 * the folder could not be read) stayed unmatched for good: no Original link
 * for the office, no document for the driver, and a receipt with nothing
 * behind it — even after the PDF arrived. This re-checks, and records a match
 * so the folder is listed once per collection, not on every view.
 *
 * Returns the filename, or null if there is still nothing to show.
 *
 * A DATA collection (entered in Signex) never has a document: its number is
 * the trip's ({tripNumber}-C{n}), and a loose match onto an office sheet would
 * put someone else's paperwork in front of the driver and into the receipt.
 */
export async function resolveCollectionSource(
  tenantId: string,
  collection: { id: string; collectionNo: string; sourceFilePath: string | null; collectionSource: "PDF" | "DATA" }
): Promise<string | null> {
  if (collection.sourceFilePath) return collection.sourceFilePath;
  if (collection.collectionSource === "DATA") return null;

  const listing = await listCollectionFolder(tenantId);
  if (listing.error) return null;

  const doc = matchCollectionDocument(
    buildCollectionLookup(await withoutSettledSheets(tenantId, listing.documents)),
    collection.collectionNo
  );
  if (!doc) return null;

  // Conditional on still being unmatched, so a concurrent office edit wins.
  await scopedPrisma(tenantId).collection.updateMany({
    where: { id: collection.id, sourceFilePath: null, collectionSource: "PDF" },
    data: { sourceFilePath: doc.filename, sourceFileId: doc.itemId ?? null },
  });
  return doc.filename;
}

/**
 * The folder's documents less any sheet a COLLECTED collection already used:
 * a sheet left in Pending/ after its collection was done must never be picked
 * up by a later collection of the same number (numbers may recur per scope).
 * A NOT_AVAILABLE / PARTIAL one may be rebooked against its sheet, so those
 * do not count.
 */
export async function withoutSettledSheets(
  tenantId: string,
  documents: CollectionDocument[]
): Promise<CollectionDocument[]> {
  if (documents.length === 0) return documents;
  const used = await scopedPrisma(tenantId).collection.findMany({
    where: {
      status: "COLLECTED",
      sourceFilePath: { in: documents.map((d) => d.filename), mode: "insensitive" },
    },
    select: { sourceFilePath: true },
  });
  if (used.length === 0) return documents;
  const settled = new Set(used.map((u) => u.sourceFilePath!.toLowerCase()));
  return documents.filter((d) => !settled.has(d.filename.toLowerCase()));
}

/** Look one collection number up in a lookup built above. */
export function matchCollectionDocument(
  lookup: Map<string, CollectionDocument>,
  collectionNo: string
): CollectionDocument | undefined {
  for (const key of collectionMatchKeys(collectionNo)) {
    const hit = key ? lookup.get(key) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

// ─── Reading a document ───────────────────────────────────────────────────

function resolveWithinFolder(folderPath: string, ...segments: string[]): string {
  const target = path.join(folderPath, ...segments);
  const resolved = path.resolve(target);
  const resolvedFolder = path.resolve(folderPath);
  if (!resolved.startsWith(resolvedFolder)) {
    throw new Error("Invalid filename — directory traversal detected");
  }
  return resolved;
}

/** Read a pending collection document as a Buffer, or null if it isn't there. */
export async function readCollectionDocument(
  tenantId: string,
  filename: string
): Promise<Buffer | null> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    try {
      return await downloadCollectionByName(tenantId, filename);
    } catch (err) {
      console.error(`Failed to read collection ${filename} from OneDrive:`, err);
      return null;
    }
  }

  // Pending/ first, then the folder root, as listCollectionFolder lists them.
  const folderPath = await getCollectionsFolderPath(tenantId);
  for (const resolved of [
    resolveWithinFolder(folderPath, PENDING_SUBFOLDER, filename),
    resolveWithinFolder(folderPath, filename),
  ]) {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return fs.readFileSync(resolved);
    }
  }
  return null;
}

/** Read a stamped collection document from Signed/. */
export async function readSignedCollectionDocument(
  tenantId: string,
  filename: string
): Promise<Buffer | null> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    try {
      return await downloadSignedCollectionByName(tenantId, filename);
    } catch (err) {
      console.error(`Failed to read signed collection ${filename} from OneDrive:`, err);
      return null;
    }
  }

  const folderPath = await getCollectionsFolderPath(tenantId);
  const resolved = resolveWithinFolder(folderPath, SIGNED_SUBFOLDER, filename);
  if (!fs.existsSync(resolved)) return null;
  return fs.readFileSync(resolved);
}

export interface SavedCollectionFile {
  /** Where it landed — a OneDrive marker or an absolute local path */
  filePath: string;
  /** OneDrive item id, when the destination was OneDrive */
  fileId?: string;
}

/**
 * Write a stamped collection document into Collections/Signed.
 *
 * Overwrites on purpose, unlike an invoice upload: this is output we produced
 * from a record we hold, so re-running it must converge rather than 409. A
 * collection can only be re-stamped by a deliberate ADMIN correction, and the
 * corrected document is the one that should be on file.
 */
export async function saveSignedCollection(
  tenantId: string,
  filename: string,
  pdfBuffer: Buffer
): Promise<SavedCollectionFile> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    const item = await uploadSignedCollectionToOneDrive(tenantId, filename, pdfBuffer);
    return {
      filePath: `${onedrive.folderPath || "Collections"}/${SIGNED_SUBFOLDER}/${filename}`,
      fileId: item.id,
    };
  }

  const folderPath = await getCollectionsFolderPath(tenantId);
  const signedFolder = path.join(folderPath, SIGNED_SUBFOLDER);
  if (!fs.existsSync(signedFolder)) {
    fs.mkdirSync(signedFolder, { recursive: true });
  }

  const resolved = resolveWithinFolder(folderPath, SIGNED_SUBFOLDER, filename);
  fs.writeFileSync(resolved, pdfBuffer);
  return { filePath: resolved };
}

/**
 * Store an office collection sheet in Pending/ — the "Attach collection sheet"
 * fallback. Like saveInvoiceFile and unlike saveSignedCollection, it never
 * replaces a document silently: the office's sheet is the source of truth for
 * what the driver brings back, so swapping it is a deliberate act (overwrite).
 */
export async function saveCollectionDocument(
  tenantId: string,
  filename: string,
  pdfBuffer: Buffer,
  { overwrite = false }: { overwrite?: boolean } = {}
): Promise<{ success: true; fileId?: string } | { success: false; conflict: true }> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    if (!overwrite && (await getCollectionItemByName(tenantId, filename))?.id) {
      return { success: false, conflict: true };
    }
    const item = await uploadPendingCollectionToOneDrive(tenantId, filename, pdfBuffer);
    return { success: true, fileId: item.id };
  }

  const folderPath = await getCollectionsFolderPath(tenantId);
  const pendingFolder = path.join(folderPath, PENDING_SUBFOLDER);
  if (!fs.existsSync(pendingFolder)) fs.mkdirSync(pendingFolder, { recursive: true });
  const resolved = resolveWithinFolder(folderPath, PENDING_SUBFOLDER, filename);
  if (!overwrite && fs.existsSync(resolved)) return { success: false, conflict: true };
  fs.writeFileSync(resolved, pdfBuffer);
  return { success: true };
}

/** Resolve the id of a pending document, for recording on the Collection row. */
export async function getCollectionDocumentId(
  tenantId: string,
  filename: string
): Promise<string | undefined> {
  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (!onedrive) return undefined;
  try {
    const item = await getCollectionItemByName(tenantId, filename);
    return item?.id;
  } catch {
    return undefined;
  }
}

// ─── Settled originals ────────────────────────────────────────────────────

/**
 * Remove the office's original collection sheets that a completed trip has
 * fully superseded. Run after the trip is archived; best-effort and silent on
 * failure — a leftover original costs nothing, a wrongly removed one is lost.
 *
 * An original is removed only when ALL of these hold:
 *   • the collection was COLLECTED — a PARTIAL or NOT_AVAILABLE one may be
 *     rebooked on a later trip under the same number, against the same sheet;
 *   • its signed PDF is filed AND contains the original's pages
 *     (signedIncludesSource — false when the original could not be read at
 *     signing, so the receipt page stands alone);
 *   • no collection still on a live trip points at the same document.
 *
 * The file is resolved by NAME in Pending/ and then the folder root, never by
 * a stored item id and never in Signed/, which nothing ever deletes from.
 */
export async function removeSettledOriginals(
  tenantId: string,
  collectionIds: string[]
): Promise<{ removed: string[] }> {
  const removed: string[] = [];
  if (collectionIds.length === 0) return { removed };
  const db = scopedPrisma(tenantId);

  const settled = await db.collection.findMany({
    where: {
      id: { in: collectionIds },
      status: "COLLECTED",
      signedIncludesSource: true,
      signedFilePath: { not: null },
      sourceFilePath: { not: null },
    },
    select: { sourceFilePath: true },
  });

  for (const filename of new Set(settled.map((c) => c.sourceFilePath!))) {
    try {
      const stillNeeded = await db.collection.count({
        where: { sourceFilePath: filename, tripSheetId: { not: null } },
      });
      if (stillNeeded > 0) continue;

      const onedrive = await getOneDriveCollectionsSource(tenantId);
      if (onedrive) {
        const item = await getCollectionItemByName(tenantId, filename);
        if (!item?.id) continue;
        await deleteFileById(tenantId, item.id);
      } else {
        const folderPath = await getCollectionsFolderPath(tenantId);
        const target = [
          resolveWithinFolder(folderPath, PENDING_SUBFOLDER, filename),
          resolveWithinFolder(folderPath, filename),
        ].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
        if (!target) continue;
        fs.unlinkSync(target);
      }
      removed.push(filename);
    } catch (err) {
      console.error(`Could not remove the settled original ${filename}:`, err);
    }
  }

  return { removed };
}

/**
 * The office deletes an unsigned sheet from the collections folder (the
 * Collections tab). Resolved by name in Pending/ then the folder root, never in
 * Signed/, which nothing ever deletes from.
 *
 * Refused while a collection depends on it: anything still on a live trip (a
 * driver may be reading it), or one signed before 2026-12-07 whose receipt
 * could not embed the original, which makes this file the only copy of what
 * was listed. An Excel collection signed with a Collection Receipt
 * (sheetSource RECEIPT) does not depend on it once its trip is done.
 */
export async function deleteCollectionDocument(
  tenantId: string,
  rawName: string
): Promise<{ outcome: "deleted" | "not_found" } | { outcome: "in_use"; collectionNos: string[] }> {
  // A name that sanitising would change never came from the folder listing.
  const filename = sanitizeCollectionFilename(rawName);
  if (!filename || filename !== rawName) return { outcome: "not_found" };

  const needing = await scopedPrisma(tenantId).collection.findMany({
    where: {
      sourceFilePath: { equals: filename, mode: "insensitive" },
      OR: [
        { tripSheetId: { not: null } },
        {
          status: { in: ["COLLECTED", "PARTIAL"] },
          signedIncludesSource: false,
          // Null-safe "not a Collection Receipt": `not` alone skips nulls.
          OR: [{ sheetSource: null }, { sheetSource: { not: "RECEIPT" } }],
        },
      ],
    },
    select: { collectionNo: true },
  });
  if (needing.length > 0) {
    return { outcome: "in_use", collectionNos: [...new Set(needing.map((c) => c.collectionNo))] };
  }

  const onedrive = await getOneDriveCollectionsSource(tenantId);
  if (onedrive) {
    const item = await getCollectionItemByName(tenantId, filename);
    if (!item?.id) return { outcome: "not_found" };
    await deleteFileById(tenantId, item.id);
    return { outcome: "deleted" };
  }
  const folderPath = await getCollectionsFolderPath(tenantId);
  const target = [
    resolveWithinFolder(folderPath, PENDING_SUBFOLDER, filename),
    resolveWithinFolder(folderPath, filename),
  ].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!target) return { outcome: "not_found" };
  fs.unlinkSync(target);
  return { outcome: "deleted" };
}

// ─── Outcome validation ───────────────────────────────────────────────────

/** Statuses that close a collection out. Everything else is still outstanding. */
export const TERMINAL_STATUSES: CollectionStatus[] = [
  "COLLECTED",
  "PARTIAL",
  "NOT_AVAILABLE",
  "REFUSED",
];

/** Statuses that require the driver to say what went wrong. */
export const EXCEPTION_STATUSES: CollectionStatus[] = [
  "PARTIAL",
  "NOT_AVAILABLE",
  "REFUSED",
];

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_STATUSES as string[]).includes(status);
}

export function isExceptionStatus(status: string): boolean {
  return (EXCEPTION_STATUSES as string[]).includes(status);
}

export interface CollectionOutcomeInput {
  status: CollectionStatus;
  exceptionReason?: string | null;
  collectedQty?: number | null;
  expectedQty?: number | null;
  signedByName?: string | null;
  signatureImage?: string | null;
}

export interface OutcomeValidation {
  ok: boolean;
  error?: string;
}

/**
 * Check an outcome the driver is about to submit.
 *
 * The exception reason is mandatory on PARTIAL / NOT_AVAILABLE / REFUSED because
 * the whole point of the three separate states is that accounts acts on them
 * differently — an unexplained PARTIAL tells them a credit is wrong without
 * telling them what to raise it for.
 *
 * A signature is required whenever anything actually changed hands (COLLECTED,
 * PARTIAL) and deliberately NOT required for NOT_AVAILABLE or REFUSED: there is
 * nothing for the customer to sign for, and demanding one would leave a driver
 * unable to close out a stop the customer has turned away.
 */
export function validateCollectionOutcome(
  input: CollectionOutcomeInput
): OutcomeValidation {
  if (!isTerminalStatus(input.status)) {
    return {
      ok: false,
      error: `Invalid outcome. Use one of: ${TERMINAL_STATUSES.join(", ")}`,
    };
  }

  if (isExceptionStatus(input.status) && !input.exceptionReason?.trim()) {
    return {
      ok: false,
      error: "A reason is required when a collection is partial, unavailable or refused",
    };
  }

  const tookSomething = input.status === "COLLECTED" || input.status === "PARTIAL";

  if (tookSomething && !input.signatureImage) {
    return { ok: false, error: "A customer signature is required for a collection" };
  }

  if (tookSomething && !input.signedByName?.trim()) {
    return { ok: false, error: "The name of the person signing is required" };
  }

  if (
    input.collectedQty !== undefined &&
    input.collectedQty !== null &&
    (!Number.isInteger(input.collectedQty) || input.collectedQty < 0)
  ) {
    return { ok: false, error: "Collected quantity must be a whole number of 0 or more" };
  }

  if (
    input.status === "PARTIAL" &&
    input.expectedQty != null &&
    input.collectedQty != null &&
    input.collectedQty >= input.expectedQty
  ) {
    return {
      ok: false,
      error: "A partial collection must be fewer than the expected quantity",
    };
  }

  return { ok: true };
}

/**
 * Check the type/subtype pairing.
 *
 * NON_CREDIT_UPLIFT without a subtype is meaningless to whoever books it in, and
 * SPECIAL_REQUEST without a note is a subtype that says only "something else".
 */
export function validateCollectionType(
  type: CollectionType,
  upliftSubtype: UpliftSubtype | null | undefined,
  notes: string | null | undefined
): OutcomeValidation {
  if (type === "NON_CREDIT_UPLIFT") {
    if (!upliftSubtype) {
      return { ok: false, error: "An uplift needs a subtype" };
    }
    if (upliftSubtype === "SPECIAL_REQUEST" && !notes?.trim()) {
      return { ok: false, error: "A special request needs a note describing it" };
    }
  }
  return { ok: true };
}

// ─── Stamping ─────────────────────────────────────────────────────────────

export interface CollectionReceiptData {
  collectionNo: string;
  type: CollectionType;
  upliftSubtype?: UpliftSubtype | null;
  originalInvoiceNo?: string | null;
  status: CollectionStatus;
  expectedQty?: number | null;
  collectedQty?: number | null;
  exceptionReason?: string | null;
  notes?: string | null;
  customerName: string;
  signedByName?: string | null;
  driverName?: string | null;
  collectedAt: Date;
  /**
   * The office's sheet, line by line, with what came back. Absent for a
   * collection whose sheet was never read — the receipt then shows the box
   * count, as it always has.
   */
  lines?: ReceiptLine[];
  /** Printed above the customer's signature (Settings → collection receipt). */
  declaration?: string | null;
}

export interface ReceiptLine {
  itemCode: string | null;
  description: string;
  qtyListed: number;
  qtyCollected: number | null;
  /** Already a label: "Damaged", "Short"… */
  diffReason: string | null;
  diffNote: string | null;
  isExtra: boolean;
  /** The sheet's Reason cell: why the office is bringing it back. */
  reasonCode?: string | null;
}

export const COLLECTION_TYPE_LABEL: Record<CollectionType, string> = {
  CREDIT_RETURN: "Credit Return",
  NON_CREDIT_UPLIFT: "Uplift (non-credit)",
};

export const UPLIFT_SUBTYPE_LABEL: Record<UpliftSubtype, string> = {
  COMPANY_PARCEL: "Company parcel",
  EQUIPMENT_OR_CRATES: "Equipment / crates",
  DOCUMENTS: "Documents",
  SPECIAL_REQUEST: "Special request",
};

export const COLLECTION_STATUS_LABEL: Record<CollectionStatus, string> = {
  PENDING: "Pending",
  COLLECTED: "Collected",
  PARTIAL: "Partially collected",
  NOT_AVAILABLE: "Not available",
  REFUSED: "Refused",
};

/** A4 in PDF points, for the generated receipt page. */
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;

/**
 * Build the signed collection document.
 *
 * The record is drawn on its own appended page rather than stamped over the
 * source document. An invoice has a known layout and a configured signature
 * box; a collection document is whatever the office printed, and a collection
 * record is a dozen fields rather than a signature and a date. Overlaying that
 * on an unknown layout would sooner or later obscure the very line-items the
 * credit is raised against, so the source pages are left exactly as they were
 * and the receipt follows them.
 *
 * When there is no source document the output is the receipt page alone, which
 * is why NOT_AVAILABLE and REFUSED still produce a filed PDF: "we went and it
 * was not there" is a result accounts needs on paper too.
 */
/**
 * Text the receipt font can draw. Helvetica is WinAnsi-encoded and pdf-lib
 * THROWS on anything else — an emoji in a note a driver typed would fail the
 * whole receipt. Same rule as invoices.ts latin1, keeping the punctuation the
 * receipt itself uses.
 */
export function pdfText(text: string): string {
  return String(text ?? "")
    .replace(/[^\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function buildSignedCollectionPdf(
  sourcePdf: Buffer | null,
  data: CollectionReceiptData,
  signatureImageBytes?: Uint8Array | null
): Promise<Buffer> {
  const pdfDoc = sourcePdf
    ? await PDFDocument.load(sourcePdf)
    : await PDFDocument.create();

  // `let`: a long sheet's item table continues on a further page.
  let page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const margin = 56;
  let y = PAGE_HEIGHT - margin;

  const ink = rgb(0.06, 0.06, 0.06);
  const muted = rgb(0.45, 0.45, 0.45);
  const rule = rgb(0.8, 0.8, 0.78);

  page.drawText("COLLECTION RECEIPT", {
    x: margin,
    y,
    size: 16,
    font: bold,
    color: ink,
  });
  y -= 10;
  page.drawLine({
    start: { x: margin, y },
    end: { x: PAGE_WIDTH - margin, y },
    thickness: 1,
    color: rule,
  });
  y -= 26;

  const typeLabel =
    data.type === "NON_CREDIT_UPLIFT" && data.upliftSubtype
      ? `${COLLECTION_TYPE_LABEL[data.type]} — ${UPLIFT_SUBTYPE_LABEL[data.upliftSubtype]}`
      : COLLECTION_TYPE_LABEL[data.type];

  const sheetLines = data.lines ?? [];
  const listedItems = sheetLines.filter((l) => !l.isExtra).reduce((n, l) => n + l.qtyListed, 0);
  const qty =
    sheetLines.length > 0
      ? `${sheetLines.reduce((n, l) => n + (l.qtyCollected ?? 0), 0)} item(s) collected of ${listedItems} listed`
      : data.collectedQty != null || data.expectedQty != null
      ? `${data.collectedQty ?? 0} of ${data.expectedQty ?? "—"}`
      : null;

  const rows: [string, string | null][] = [
    ["Collection No", data.collectionNo],
    ["Type", typeLabel],
    ["Original Invoice", data.originalInvoiceNo || null],
    ["Customer", data.customerName],
    ["Outcome", COLLECTION_STATUS_LABEL[data.status]],
    ["Quantity", qty],
    ["Reason", data.exceptionReason || null],
    ["Notes", data.notes || null],
    ["Driver", data.driverName || null],
    ["Date / time", formatSaDateTime(data.collectedAt)],
  ];

  const labelWidth = 120;
  const valueWidth = PAGE_WIDTH - margin * 2 - labelWidth;

  for (const [label, value] of rows) {
    if (!value) continue;

    page.drawText(label.toUpperCase(), {
      x: margin,
      y,
      size: 8,
      font,
      color: muted,
    });

    // Wrap long values (a reason is free text a driver typed on a phone).
    const lines = wrapText(pdfText(value), font, 10, valueWidth);
    for (const [i, line] of lines.entries()) {
      page.drawText(line, {
        x: margin + labelWidth,
        y: y - i * 13,
        size: 10,
        font: i === 0 ? bold : font,
        color: ink,
      });
    }

    y -= Math.max(22, lines.length * 13 + 9);
  }

  // ── Items: the sheet against what came back ──────────────────────────
  // Every variance is spelled out on its own line ("Listed 2 · Collected 1 ·
  // Damaged"), never left for the reader to work out from two columns.
  if (sheetLines.length > 0) {
    y -= 6;
    const cols = { item: margin, desc: margin + 78, listed: PAGE_WIDTH - margin - 118, got: PAGE_WIDTH - margin - 58 };
    // A Reason column only when a line has one, so a sheet without any keeps the
    // description's full width.
    const hasReasons = sheetLines.some((l) => l.reasonCode?.trim());
    const reasonX = hasReasons ? cols.desc + (cols.listed - cols.desc) * 0.52 : cols.listed;
    const header = () => {
      for (const [label, x] of [
        ["ITEM", cols.item],
        ["DESCRIPTION", cols.desc],
        ...(hasReasons ? [["REASON", reasonX] as const] : []),
        ["LISTED", cols.listed],
        ["COLLECTED", cols.got],
      ] as const) {
        page.drawText(label, { x, y, size: 7, font: bold, color: muted });
      }
      y -= 6;
      page.drawLine({ start: { x: margin, y }, end: { x: PAGE_WIDTH - margin, y }, thickness: 0.5, color: rule });
      y -= 12;
    };
    header();

    for (const line of sheetLines) {
      const differs = line.isExtra || line.diffReason !== null || (line.qtyCollected ?? 0) !== line.qtyListed;
      const descLines = wrapText(pdfText(line.description), font, 9, reasonX - cols.desc - 10);
      const reasonLines = hasReasons && line.reasonCode?.trim() ? wrapText(pdfText(line.reasonCode), font, 9, cols.listed - reasonX - 10) : [];
      const textLines = Math.max(descLines.length, reasonLines.length);
      const needed = textLines * 11 + (differs ? 12 : 0) + 6;
      if (y - needed < margin + 200) {
        page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        y = PAGE_HEIGHT - margin;
        header();
      }
      const weight = differs ? bold : font;
      page.drawText(pdfText(line.itemCode ?? "—").slice(0, 14) || "—", { x: cols.item, y, size: 9, font: weight, color: ink });
      descLines.forEach((t, i) => page.drawText(t, { x: cols.desc, y: y - i * 11, size: 9, font, color: ink }));
      reasonLines.forEach((t, i) => page.drawText(t, { x: reasonX, y: y - i * 11, size: 9, font, color: ink }));
      page.drawText(line.isExtra ? "—" : String(line.qtyListed), { x: cols.listed, y, size: 9, font, color: ink });
      page.drawText(String(line.qtyCollected ?? "—"), { x: cols.got, y, size: 9, font: weight, color: ink });
      y -= textLines * 11;
      if (differs) {
        const why = line.isExtra
          ? `Extra — not on the sheet · Collected ${line.qtyCollected ?? 0}`
          : `Listed ${line.qtyListed} · Collected ${line.qtyCollected ?? 0}${line.diffReason ? ` · ${line.diffReason}` : ""}${
              line.diffNote ? ` — ${line.diffNote}` : ""
            }`;
        page.drawText(pdfText(why).slice(0, 110), { x: cols.desc, y: y - 1, size: 8, font: bold, color: rgb(0.65, 0.4, 0.05) });
        y -= 12;
      }
      y -= 6;
    }
  }

  y -= 10;
  page.drawLine({
    start: { x: margin, y },
    end: { x: PAGE_WIDTH - margin, y },
    thickness: 0.5,
    color: rule,
  });
  y -= 22;

  // The declaration the customer signs under — only where something changed hands.
  if (data.declaration && (data.status === "COLLECTED" || data.status === "PARTIAL")) {
    for (const line of wrapText(pdfText(data.declaration), font, 8.5, PAGE_WIDTH - margin * 2)) {
      page.drawText(line, { x: margin, y, size: 8.5, font, color: ink });
      y -= 11;
    }
    y -= 12;
  }

  page.drawText("CUSTOMER SIGNATURE", {
    x: margin,
    y,
    size: 8,
    font,
    color: muted,
  });
  y -= 12;

  if (signatureImageBytes && signatureImageBytes.length > 0) {
    const signatureImage = await pdfDoc.embedPng(signatureImageBytes);
    const maxWidth = 200;
    const maxHeight = 70;
    const dims = signatureImage.scale(1);
    const scale = Math.min(maxWidth / dims.width, maxHeight / dims.height, 1);
    const w = dims.width * scale;
    const h = dims.height * scale;

    page.drawImage(signatureImage, { x: margin, y: y - h, width: w, height: h });
    y -= h + 6;
  } else {
    // NOT_AVAILABLE / REFUSED: say so in the box rather than leaving a blank
    // line that reads as an unsigned document.
    page.drawText(
      data.status === "REFUSED"
        ? "Customer refused the collection — no signature taken"
        : "Nothing collected — no signature taken",
      { x: margin, y: y - 14, size: 9, font, color: muted }
    );
    y -= 26;
  }

  page.drawLine({
    start: { x: margin, y },
    end: { x: margin + 240, y },
    thickness: 0.5,
    color: rule,
  });
  y -= 12;

  page.drawText(data.signedByName ? `Signed by ${pdfText(data.signedByName)}` : "Not signed", {
    x: margin,
    y,
    size: 9,
    font,
    color: muted,
  });

  pdfDoc.setSubject(`Collection:${data.collectionNo}:${data.status}`);

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

/** Greedy word wrap against an embedded font's real metrics. */
export function wrapText(
  text: string,
  font: { widthOfTextAtSize: (t: string, s: number) => number },
  size: number,
  maxWidth: number
): string[] {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];

  const lines: string[] = [];
  let line = "";

  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);

  // Six lines is enough for any reason a driver types; the rest is truncated
  // rather than allowed to run off the page.
  if (lines.length > 6) {
    return [...lines.slice(0, 5), `${lines[5]}…`];
  }
  return lines;
}
