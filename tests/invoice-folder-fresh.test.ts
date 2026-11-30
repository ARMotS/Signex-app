import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const deferred: (() => unknown)[] = [];
const findAccount = vi.fn();
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void deferred.push(fn) }));
vi.mock("@/lib/db-scoped", () => ({ scopedPrisma: () => ({ cloudAccount: { findFirst: findAccount } }) }));
vi.mock("@/lib/invoice-index-sync", () => ({
  INVOICE_INDEX_SYNC_LEASE_MS: 5_000,
  syncInvoiceIndex: vi.fn(),
  scheduleInvoiceIndexSync: vi.fn(),
}));
vi.mock("@/lib/microsoft-graph", () => ({
  getCloudAccountStatus: vi.fn(async () => ({ invoiceFolderItemId: "folder", invoiceFolderPath: "/Invoices" })),
}));
vi.mock("@/lib/invoice-index", () => ({
  readInvoiceIndex: vi.fn(async () => ({ files: [], status: { state: "ready", syncedAt: null, error: null } })),
}));
vi.mock("@/lib/invoices", () => ({
  getInvoiceFolderPath: vi.fn(async () => "./invoices"),
  listInvoiceFiles: vi.fn(async () => []),
  InvoiceFolderUnreadable: class extends Error {},
}));
vi.mock("@/lib/config", () => ({ readInvoiceNoPattern: vi.fn(async () => null) }));
vi.mock("@/lib/invoice-registry", () => ({ ensureInvoices: vi.fn(), scheduleInvoiceHeaders: vi.fn() }));

import { FRESH_CHECK_WAIT_MS, readInvoiceFolderListing } from "@/lib/invoice-folder-listing";
import { readInvoiceIndex } from "@/lib/invoice-index";
import { syncInvoiceIndex } from "@/lib/invoice-index-sync";

const ready = { invoiceFolderItemId: "folder", invoiceIndexFolderId: "folder", invoiceIndexReadyAt: new Date() };

beforeEach(() => {
  deferred.length = 0;
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

describe("a fresh listing (the picker, the Invoices tab opening)", () => {
  it("asks OneDrive what changed before reading the index, with the short lease", async () => {
    findAccount.mockResolvedValue(ready);
    const order: string[] = [];
    vi.mocked(syncInvoiceIndex).mockImplementation(async () => {
      order.push("check");
      return { outcome: "synced", ready: true, changed: 1 };
    });
    vi.mocked(readInvoiceIndex).mockImplementation(async () => {
      order.push("read");
      return { files: [], status: { state: "ready", syncedAt: null, error: null } };
    });
    await readInvoiceFolderListing("scope-x", Date.now(), { fresh: true });
    expect(order).toEqual(["check", "read"]);
    expect(syncInvoiceIndex).toHaveBeenCalledWith("scope-x", { minIntervalMs: 5_000, budgetMs: FRESH_CHECK_WAIT_MS });
  });

  it("does not check without being asked, nor while the first pass is still running", async () => {
    findAccount.mockResolvedValue(ready);
    await readInvoiceFolderListing("scope-x");
    findAccount.mockResolvedValue({ ...ready, invoiceIndexReadyAt: null });
    await readInvoiceFolderListing("scope-x", Date.now(), { fresh: true });
    findAccount.mockResolvedValue({ ...ready, invoiceIndexFolderId: "another-folder" });
    await readInvoiceFolderListing("scope-x", Date.now(), { fresh: true });
    expect(syncInvoiceIndex).not.toHaveBeenCalled();
  });

  it("answers from the index as it stands when OneDrive is slow, and lets the check finish", async () => {
    vi.useFakeTimers();
    findAccount.mockResolvedValue(ready);
    vi.mocked(syncInvoiceIndex).mockImplementation(() => new Promise(() => {})); // never answers
    const listing = readInvoiceFolderListing("scope-x", Date.now(), { fresh: true });
    await vi.advanceTimersByTimeAsync(FRESH_CHECK_WAIT_MS);
    await expect(listing).resolves.toMatchObject({ isOneDrive: true });
    expect(deferred.length).toBeGreaterThan(0);
  });

  it("still serves the list when the check fails", async () => {
    findAccount.mockResolvedValue(ready);
    vi.mocked(syncInvoiceIndex).mockRejectedValue(new Error("Graph 503"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(readInvoiceFolderListing("scope-x", Date.now(), { fresh: true })).resolves.toMatchObject({ files: [] });
    quiet.mockRestore();
  });
});
