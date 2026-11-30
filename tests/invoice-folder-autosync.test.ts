import { describe, it, expect, vi, beforeEach } from "vitest";

const scheduled: (() => unknown)[] = [];
const findAccount = vi.fn();
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void scheduled.push(fn) }));
vi.mock("@/lib/db-scoped", () => ({ scopedPrisma: () => ({ cloudAccount: { findFirst: findAccount } }) }));
vi.mock("@/lib/invoice-index-sync", () => ({ syncInvoiceIndex: vi.fn(), INVOICE_INDEX_RECHECK_MS: 60_000 }));
vi.mock("@/lib/invoice-index", () => ({ readInvoiceIndex: vi.fn() }));
vi.mock("@/lib/invoice-folder-listing", () => ({ registerListedInvoices: vi.fn() }));
vi.mock("@/lib/config", () => ({ readInvoiceNoPattern: vi.fn(async () => null) }));
vi.mock("@/lib/invoice-registry", () => ({ fillInvoiceHeaders: vi.fn(async () => ({ read: 0, failed: 0 })) }));

import {
  AUTO_HEADER_DEADLINE_MS,
  AUTO_HEADER_STOP_MS,
  AUTO_SCHEDULE_MS,
  FIRST_PASS_BUDGET_MS,
  INVOICE_AUTO_LOOK_MS,
  catchUpInvoiceFolder,
  scheduleAutomaticInvoiceLook,
} from "@/lib/invoice-folder-autosync";
import { syncInvoiceIndex } from "@/lib/invoice-index-sync";
import { readInvoiceIndex } from "@/lib/invoice-index";
import { registerListedInvoices } from "@/lib/invoice-folder-listing";
import { fillInvoiceHeaders } from "@/lib/invoice-registry";

const files = [{ filename: "IV-1.pdf" }];
const notStarted = { invoiceFolderItemId: "folder", invoiceIndexFolderId: null, invoiceIndexReadyAt: null };
const firstPass = { invoiceFolderItemId: "folder", invoiceIndexFolderId: "folder", invoiceIndexReadyAt: null };
const ready = { invoiceFolderItemId: "folder", invoiceIndexFolderId: "folder", invoiceIndexReadyAt: new Date() };

beforeEach(() => {
  scheduled.length = 0;
  vi.clearAllMocks();
  vi.mocked(readInvoiceIndex).mockResolvedValue({ files, status: { state: "ready", syncedAt: null, error: null } } as never);
});

describe("scheduling", () => {
  it("is scheduled at most once per interval per scope on an instance", () => {
    const t = 1_000_000_000;
    expect(scheduleAutomaticInvoiceLook("scope-x", t)).toBe(true);
    expect(scheduleAutomaticInvoiceLook("scope-x", t + AUTO_SCHEDULE_MS - 1)).toBe(false);
    // Another scope has its own clock.
    expect(scheduleAutomaticInvoiceLook("scope-y", t + 1)).toBe(true);
    expect(scheduleAutomaticInvoiceLook("scope-x", t + AUTO_SCHEDULE_MS)).toBe(true);
    expect(scheduled).toHaveLength(3);
  });
});

describe("the three stages", () => {
  it("never starts an index: the first read of the Invoices tab does", async () => {
    findAccount.mockResolvedValue(notStarted);
    expect(await catchUpInvoiceFolder("scope-x")).toEqual({ outcome: "not_started" });
    // Another folder chosen in Settings: its pass has not started either.
    findAccount.mockResolvedValue({ ...ready, invoiceIndexFolderId: "old-folder" });
    expect(await catchUpInvoiceFolder("scope-x")).toEqual({ outcome: "not_started" });
    findAccount.mockResolvedValue(null);
    expect(await catchUpInvoiceFolder("scope-x")).toEqual({ outcome: "not_configured" });
    expect(syncInvoiceIndex).not.toHaveBeenCalled();
  });

  it("carries a started first pass on, with no header reads, until it completes", async () => {
    findAccount.mockResolvedValue(firstPass);
    vi.mocked(syncInvoiceIndex).mockResolvedValue({ outcome: "synced", ready: false, changed: 400 });
    await catchUpInvoiceFolder("scope-x");
    expect(syncInvoiceIndex).toHaveBeenCalledWith("scope-x", { minIntervalMs: 60_000, budgetMs: FIRST_PASS_BUDGET_MS });
    expect(registerListedInvoices).not.toHaveBeenCalled();
    expect(fillInvoiceHeaders).not.toHaveBeenCalled();
  });

  it("registers every file when the pass completes, even on a last page with nothing on it", async () => {
    findAccount.mockResolvedValue(firstPass);
    vi.mocked(syncInvoiceIndex).mockResolvedValue({ outcome: "synced", ready: true, changed: 0 });
    await catchUpInvoiceFolder("scope-x");
    expect(registerListedInvoices).toHaveBeenCalledWith("scope-x", files, null, { readHeaders: false });
    expect(fillInvoiceHeaders).not.toHaveBeenCalled();
  });

  it("rechecks a ready index every couple of minutes, registering what is missing and reading headers", async () => {
    findAccount.mockResolvedValue(ready);
    vi.mocked(syncInvoiceIndex).mockResolvedValue({ outcome: "throttled" });
    await catchUpInvoiceFolder("scope-x");
    expect(syncInvoiceIndex).toHaveBeenCalledWith("scope-x", expect.objectContaining({ minIntervalMs: INVOICE_AUTO_LOOK_MS }));
    expect(fillInvoiceHeaders).not.toHaveBeenCalled();

    // Nothing changed in THIS look, but the tab's own look or Sync may have
    // found files, or a registration may have been cut off: register anyway.
    vi.mocked(syncInvoiceIndex).mockResolvedValue({ outcome: "synced", ready: true, changed: 0 });
    await catchUpInvoiceFolder("scope-x", 5_000);
    expect(registerListedInvoices).toHaveBeenCalledWith("scope-x", files, null, { readHeaders: false });
    // No read is started after the deadline, counted from the poll, well inside its 60 s.
    // …and any still running is abandoned (its attempt handed back) before the 60 s limit.
    expect(fillInvoiceHeaders).toHaveBeenCalledWith("scope-x", {
      limit: expect.any(Number),
      deadline: 5_000 + AUTO_HEADER_DEADLINE_MS,
      stopBy: 5_000 + AUTO_HEADER_STOP_MS,
    });
    expect(AUTO_HEADER_DEADLINE_MS).toBeLessThanOrEqual(30_000);
    expect(AUTO_HEADER_STOP_MS).toBeLessThan(60_000);

  });

  it("still reads headers when registering fails", async () => {
    findAccount.mockResolvedValue(ready);
    vi.mocked(syncInvoiceIndex).mockResolvedValue({ outcome: "synced", ready: true, changed: 2 });
    vi.mocked(registerListedInvoices).mockRejectedValueOnce(new Error("pool timeout"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await catchUpInvoiceFolder("scope-x");
    quiet.mockRestore();
    expect(fillInvoiceHeaders).toHaveBeenCalled();
  });
});
