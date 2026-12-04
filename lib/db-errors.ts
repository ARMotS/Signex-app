import { Prisma } from "@prisma/client";

/**
 * Postgres codes for "a foreign key kept the row": 23503 foreign_key_violation
 * (NO ACTION) and 23001 restrict_violation (ON DELETE RESTRICT).
 */
const FK_BLOCK_CODES = new Set(["23503", "23001"]);

/**
 * True when a write failed because a foreign key refused it.
 *
 * Checking `P2003` alone is not enough. `@prisma/adapter-pg` maps only 23503 to
 * `ForeignKeyConstraintViolation` (→ P2003); an `ON DELETE RESTRICT` constraint
 * raises 23001 instead, which reaches us as a bare `DriverAdapterError`
 * (`cause.kind: "postgres"`, `cause.code: "23001"`). Every FK Prisma generates
 * for a required relation is RESTRICT, so a P2003-only check never matched them
 * and a refused delete surfaced as a 500.
 */
export function isForeignKeyBlock(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") return true;
    const o = e as { kind?: unknown; code?: unknown; originalCode?: unknown; cause?: unknown };
    if (o.kind === "ForeignKeyConstraintViolation") return true;
    if (typeof o.originalCode === "string" && FK_BLOCK_CODES.has(o.originalCode)) return true;
    if (o.kind === "postgres" && typeof o.code === "string" && FK_BLOCK_CODES.has(o.code)) return true;
    e = o.cause;
  }
  return false;
}
