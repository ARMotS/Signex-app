import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const findMany = vi.fn();
const updateMany = vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/lib/db-scoped", () => ({ scopedPrisma: () => ({ invoice: { findMany, updateMany } }) }));
vi.mock("@/lib/invoices", () => ({ readInvoiceFile: vi.fn() }));
vi.mock("@/lib/invoice-header", () => ({ readInvoiceHeader: vi.fn() }));

import { fillInvoiceHeaders } from "@/lib/invoice-registry";
import { readInvoiceFile } from "@/lib/invoices";
import { readInvoiceHeader } from "@/lib/invoice-header";

const row = { id: "inv-1", pdfFilename: "IV-1.pdf", headerAttempts: 1 };
const writes = () => updateMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown>; data: Record<string, unknown> });

beforeEach(() => {
  vi.clearAllMocks();
  findMany.mockResolvedValue([row]);
});
afterEach(() => vi.useRealTimers());

describe("a header read that runs out of time", () => {
  it("is abandoned at stopBy, its attempt handed back and no error recorded", async () => {
    vi.useFakeTimers();
    vi.mocked(readInvoiceFile).mockResolvedValue(Buffer.from("%PDF-"));
    let signal: AbortSignal | undefined;
    // A scan whose Claude call never answers.
    vi.mocked(readInvoiceHeader).mockImplementation((_pdf, opts) => {
      signal = opts?.signal;
      return new Promise(() => {});
    });
    const run = fillInvoiceHeaders("scope-x", { stopBy: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(run).resolves.toEqual({ read: 0, failed: 0, stopped: 1 });

    // The Claude request itself was cancelled, not just no longer awaited.
    expect(signal?.aborted).toBe(true);
    const [claim, refund] = writes();
    expect(claim.data).toEqual({ headerAttempts: { increment: 1 } });
    expect(refund).toEqual({
      where: { id: "inv-1", headerSource: null, headerAttempts: 2 },
      data: { headerAttempts: 1 },
    });
    expect(writes().some((w) => "headerError" in w.data)).toBe(false);
  });

  it("starts nothing once stopBy has passed", async () => {
    await expect(fillInvoiceHeaders("scope-x", { stopBy: Date.now() - 1 })).resolves.toEqual({ read: 0, failed: 0, stopped: 0 });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("still records a PDF that cannot be read as a failed attempt", async () => {
    vi.mocked(readInvoiceFile).mockResolvedValue(Buffer.from("%PDF-"));
    vi.mocked(readInvoiceHeader).mockRejectedValue(new Error("No readable invoice date"));
    await expect(fillInvoiceHeaders("scope-x", { stopBy: Date.now() + 60_000 })).resolves.toEqual({ read: 0, failed: 1, stopped: 0 });
    expect(writes().at(-1)?.data).toEqual({ headerError: "No readable invoice date" });
  });
});
