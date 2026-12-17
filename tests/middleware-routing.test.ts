/**
 * Page routing by role. The middleware's cookie read is a hint, not the
 * authority — every API route re-checks with getScope()/requireRole() — but it
 * is what stops a driver even rendering an admin page by typing its URL.
 */
import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { middleware, config } from "@/middleware";

function pageRequest(path: string, role?: string): NextRequest {
  const request = new NextRequest(`http://localhost${path}`);
  if (role) {
    const payload = Buffer.from(
      JSON.stringify({ id: "x", role, exp: Date.now() + 60_000 })
    ).toString("base64");
    request.cookies.set("signex-session", `${payload}.sig`);
  }
  return request;
}

/** Where the middleware sends this request, or null when it lets it through. */
async function landing(path: string, role?: string): Promise<string | null> {
  const res = await middleware(pageRequest(path, role));
  const location = res.headers.get("location");
  return location ? new URL(location).pathname : null;
}

describe("page routing by role", () => {
  it("sends a signed-out visitor on any protected page to the login", async () => {
    for (const path of ["/dashboard", "/users", "/run", "/sign/abc", "/collect/abc"]) {
      expect(await landing(path)).toBe("/login");
    }
  });

  it("never lets a driver render an admin page", async () => {
    for (const path of ["/dashboard", "/drivers", "/users", "/collections", "/credits", "/exceptions", "/settings/x"]) {
      expect(await landing(path, "driver")).toBe("/run");
    }
  });

  it("keeps office accounts out of the driver app", async () => {
    expect(await landing("/run", "admin")).toBe("/dashboard");
    expect(await landing("/collect/abc", "admin")).toBe("/dashboard");
    expect(await landing("/sign/abc", "super_admin")).toBe("/users");
    expect(await landing("/run", "company_admin")).toBe("/dashboard");
  });

  it("keeps an ADMIN out of the super-admin console", async () => {
    expect(await landing("/users", "admin")).toBe("/dashboard");
    expect(await landing("/users", "super_admin")).toBeNull();
  });

  it("keeps a COMPANY_ADMIN out of the super-admin console", async () => {
    expect(await landing("/users", "company_admin")).toBe("/dashboard");
    expect(await landing("/companies", "company_admin")).toBe("/dashboard");
    expect(await landing("/companies", "admin")).toBe("/dashboard");
    expect(await landing("/companies", "super_admin")).toBeNull();
  });

  it("keeps everyone but a COMPANY_ADMIN off its own page", async () => {
    expect(await landing("/my-admins", "company_admin")).toBeNull();
    expect(await landing("/my-admins", "admin")).toBe("/dashboard");
    expect(await landing("/my-admins", "super_admin")).toBe("/users");
    expect(await landing("/my-admins", "driver")).toBe("/run");
    expect(await landing("/my-branches", "company_admin")).toBeNull();
    expect(await landing("/my-branches", "admin")).toBe("/dashboard");
    expect(await landing("/my-branches", "super_admin")).toBe("/users");
  });

  it("opens devices to every office account, not drivers", async () => {
    for (const role of ["admin", "company_admin", "super_admin"]) {
      expect(await landing("/devices", role)).toBeNull();
    }
    expect(await landing("/devices", "driver")).toBe("/run");
  });

  it("opens usage to the company admin and the super admin only", async () => {
    expect(await landing("/usage", "company_admin")).toBeNull();
    expect(await landing("/usage", "super_admin")).toBeNull();
    expect(await landing("/usage", "admin")).toBe("/dashboard");
    expect(await landing("/usage", "driver")).toBe("/run");
  });

  it("opens the month-end report to the company admin and the super admin only", async () => {
    expect(await landing("/reports", "company_admin")).toBeNull();
    expect(await landing("/reports", "super_admin")).toBeNull();
    expect(await landing("/reports", "admin")).toBe("/dashboard");
    expect(await landing("/reports", "driver")).toBe("/run");
  });

  it("lets each role through to its own pages", async () => {
    expect(await landing("/dashboard", "admin")).toBeNull();
    expect(await landing("/dashboard", "super_admin")).toBeNull();
    expect(await landing("/dashboard", "company_admin")).toBeNull();
    expect(await landing("/trip-sheet", "company_admin")).toBeNull();
    expect(await landing("/run", "driver")).toBeNull();
    expect(await landing("/collect/abc", "driver")).toBeNull();
  });

  it("does not mistake /collections (admin) for /collect (driver)", async () => {
    expect(await landing("/collections", "admin")).toBeNull();
    expect(await landing("/collections", "driver")).toBe("/run");
  });

  it("redirects the retired driver PIN sign-in to the one login", async () => {
    expect(await landing("/select")).toBe("/login");
    expect(await landing("/select/admin-abc123")).toBe("/login");
  });

  it("is actually run on every protected page", () => {
    // The cases above call middleware() directly, which skips the matcher. In
    // production a page missing from it is never routed at all — /credits and
    // /exceptions were, for a while.
    const pages = [
      "/dashboard", "/contacts", "/drivers", "/trip-sheet", "/courier", "/invoices",
      "/collections", "/credits", "/exceptions", "/settings", "/backups", "/users",
      "/companies", "/run", "/sign", "/collect", "/select",
    ];
    for (const page of pages) {
      expect(config.matcher, page).toContain(`${page}/:path*`);
    }
  });
});
