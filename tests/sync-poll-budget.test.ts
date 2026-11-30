import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { getSessionContext, AuthError } = vi.hoisted(() => ({
  getSessionContext: vi.fn(),
  AuthError: class AuthError extends Error {
    constructor(public message: string, public status = 401) {
      super(message);
    }
  },
}));
vi.mock("@/lib/tenant", () => ({ getSessionContext: () => getSessionContext(), AuthError }));
vi.mock("@/lib/sync-cursor", () => ({
  buildSyncCursor: vi.fn(async () => ({ cursor: "c", tripSheets: 0, stops: 0, collections: 0 })),
  buildInvoicesTopic: vi.fn(),
}));
vi.mock("@/lib/nav-badges", () => ({ navBadges: vi.fn(async () => ({ tripSheets: 0, courier: 0, collections: 0, credits: 0 })) }));
vi.mock("@/lib/invoice-folder-autosync", () => ({ scheduleAutomaticInvoiceLook: vi.fn() }));

import { GET } from "@/app/api/sync/route";

const req = () => new NextRequest("http://localhost/api/sync");
const call = () => (GET as unknown as (r: NextRequest, c: unknown) => Promise<Response>)(req(), { params: Promise.resolve({}) });

afterEach(() => vi.useRealTimers());

describe("the poll's own time limit", () => {
  it("answers 503 rather than hold the tab when the database stalls", async () => {
    vi.useFakeTimers();
    getSessionContext.mockReturnValue(new Promise(() => {})); // a query that never returns
    const res = call();
    await vi.advanceTimersByTimeAsync(10_000);
    const answered = await res;
    expect(answered.status).toBe(503);
    expect(answered.headers.get("Retry-After")).toBe("15");
  });

  it("answers as before when the work is quick, and passes a revoked session through", async () => {
    getSessionContext.mockResolvedValue({ role: "ADMIN", tenantId: "t1", userId: "u1", isViewingOtherScope: false });
    const ok = await call();
    expect(ok.status).toBe(200);
    expect((await ok.json()).cursor).toBe("c");

    getSessionContext.mockRejectedValue(new AuthError("Session revoked", 401));
    expect((await call()).status).toBe(401);
  });
});
