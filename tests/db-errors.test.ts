import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { isForeignKeyBlock } from "@/lib/db-errors";

/** The shape @prisma/adapter-pg throws for a code it does not map. */
function adapterError(cause: Record<string, unknown>) {
  const err = new Error(String(cause.message ?? "adapter error")) as Error & { cause: unknown };
  err.name = "DriverAdapterError";
  err.cause = cause;
  return err;
}

describe("isForeignKeyBlock", () => {
  it("matches an ON DELETE RESTRICT refusal (23001), which the adapter does not map to P2003", () => {
    const err = adapterError({
      kind: "postgres",
      code: "23001",
      severity: "ERROR",
      message:
        'update or delete on table "Driver" violates RESTRICT setting of foreign key constraint "Collection_tenantId_driverId_fkey" on table "Collection"',
    });
    expect(isForeignKeyBlock(err)).toBe(true);
  });

  it("matches P2003 and a mapped ForeignKeyConstraintViolation", () => {
    const p2003 = new Prisma.PrismaClientKnownRequestError("fk", { code: "P2003", clientVersion: "7" });
    expect(isForeignKeyBlock(p2003)).toBe(true);
    expect(isForeignKeyBlock(adapterError({ kind: "ForeignKeyConstraintViolation", originalCode: "23503" }))).toBe(true);
  });

  it("matches the code when wrapped one level further", () => {
    const outer = new Error("wrapped") as Error & { cause: unknown };
    outer.cause = adapterError({ kind: "postgres", code: "23503" });
    expect(isForeignKeyBlock(outer)).toBe(true);
  });

  it("does not match other failures", () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "7" });
    expect(isForeignKeyBlock(p2002)).toBe(false);
    expect(isForeignKeyBlock(adapterError({ kind: "postgres", code: "23505" }))).toBe(false);
    expect(isForeignKeyBlock(adapterError({ kind: "postgres", code: "40P01" }))).toBe(false);
    expect(isForeignKeyBlock(new Error("boom"))).toBe(false);
    expect(isForeignKeyBlock(null)).toBe(false);
    expect(isForeignKeyBlock("23001")).toBe(false);
  });
});
