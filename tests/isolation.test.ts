/**
 * Cross-ADMIN isolation, end-to-end through the real route handlers.
 *
 * Needs a throwaway Postgres:
 *   DATABASE_URL_DIRECT=postgresql://...throwaway npx prisma db push
 *   TEST_DATABASE_URL=postgresql://...throwaway npm run test:isolation
 *
 * The two lines use DIFFERENT variables, and it matters. The vitest run reads
 * TEST_DATABASE_URL and redirects Prisma onto it (tests/setup.ts), so it can
 * never touch a real database. The Prisma CLI does not: prisma.config.ts loads
 * .env and takes DATABASE_URL_DIRECT, so `TEST_DATABASE_URL=... prisma db push`
 * would silently push to whatever .env points at — and `db push` writes no
 * migration history, so the next `migrate deploy` would then fail on columns
 * that already exist. Override DATABASE_URL_DIRECT explicitly for the schema
 * step.
 *
 * Without TEST_DATABASE_URL the suite skips (and says so) rather than passing
 * vacuously — a silently-skipped isolation test is worse than no test.
 *
 * The fixtures give scope A and scope B a driver with the SAME name, a contact
 * with the SAME company name, a stop with the SAME invoice number, and a
 * collection with the SAME collection number. So no assertion here can pass
 * merely because the values happened to differ.
 */

import type { Prisma } from "@prisma/client";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import * as XLSX from "xlsx";
import {
  HAS_TEST_DB,
  db,
  disconnect,
  seedFixtures,
  adminSession,
  driverSession,
  superAdminSession,
  companyAdminSession,
  tamperedAdminSession,
  useSession,
  sessionMockFactory,
  req,
  formReq,
  pdfFile,
  tripSheetCsv,
  tripSheetCsvWithCollection,
  params,
  CREDENTIALS,
  type Fixtures,
} from "./helpers/fixtures";

// The cookie-facing functions are stubbed; the database ones (startSession,
// revokeSession, revokeSessionsWrite) stay real so account changes exercise
// the real session revocation.
vi.mock("@/lib/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session")>()),
  ...sessionMockFactory(),
}));

/**
 * The SMTP relay is stubbed. Beyond keeping the suite off the network, the
 * recorded recipients are themselves an isolation assertion: whose address a
 * confirmation would have gone to is the leak that matters most here.
 */
const sentEmails: { to: string; invoiceNumber: string }[] = [];
/** Courier emails: who they went to, which link they carried, what was attached. */
const courierEmails: { to: string; courierCompany: string; courierDriverName?: string; invoiceNos: string[]; attachments: Buffer[] }[] = [];
const courierMail = { fail: false };
/** Signed credit notes emailed to customers: who, which note, what was attached. */
const creditEmails: { to: string; creditNo: string; attachment: Buffer | null }[] = [];
vi.mock("@/lib/email", () => ({
  sendCreditNoteSigned: vi.fn(async (p: { customerEmail: string; creditNo: string; attachment?: { content: Buffer } }) => {
    creditEmails.push({ to: p.customerEmail, creditNo: p.creditNo, attachment: p.attachment?.content ?? null });
    return { success: true, emailId: `credit-${creditEmails.length}` };
  }),
  sendDeliveryConfirmation: vi.fn(
    async (p: { customerEmail: string; invoiceNumber: string }) => {
      sentEmails.push({ to: p.customerEmail, invoiceNumber: p.invoiceNumber });
      return { success: true, emailId: `test-${sentEmails.length}` };
    }
  ),
  sendCourierDispatch: vi.fn(
    async (p: { customerEmail: string; courierCompany: string; courierDriverName?: string; invoiceNos: string[]; attachments: { content: Buffer }[] }) => {
      if (courierMail.fail) return { success: false, error: "550 mailbox unavailable" };
      courierEmails.push({
        to: p.customerEmail,
        courierCompany: p.courierCompany,
        courierDriverName: p.courierDriverName,
        invoiceNos: p.invoiceNos,
        attachments: p.attachments.map((a) => a.content),
      });
      return { success: true, emailId: `courier-${courierEmails.length}` };
    }
  ),
}));
// Graph calls are stubbed so we can assert WHICH bearer token would be used
// without talking to Microsoft.
const graphCalls: { url: string; token: string | null }[] = [];
vi.stubGlobal(
  "fetch",
  vi.fn(async (url: any, init: any) => {
    const auth: string | undefined = init?.headers?.Authorization;
    graphCalls.push({
      url: String(url),
      token: auth ? auth.replace("Bearer ", "") : null,
    });
    return new Response(JSON.stringify({ value: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  })
);

const suite = HAS_TEST_DB ? describe : describe.skip;

if (!HAS_TEST_DB) {
  console.warn(
    "\n  ⚠ tests/isolation.test.ts SKIPPED — set TEST_DATABASE_URL to a throwaway database to run it.\n"
  );
}

suite("cross-ADMIN isolation", () => {
  let f: Fixtures;

  beforeAll(async () => {
    f = await seedFixtures();
  });

  afterAll(async () => {
    await disconnect();
  });

  beforeEach(() => {
    graphCalls.length = 0;
    sentEmails.length = 0;
    useSession(null);
  });

  // ── Trip sheets ──────────────────────────────────────────────────────
  describe("trip sheets", () => {
    it("ADMIN 1 sees none of ADMIN 2's trip sheets", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const res = await GET(req("/api/trip-sheet"));
      const body = await res.json();

      const ids = body.tripSheets.map((t: any) => t.id);
      expect(ids).toContain(f.a.tripSheet.id);
      expect(ids).not.toContain(f.b.tripSheet.id);
      expect(body.tripSheets).toHaveLength(1);
    });

    it("stats count only the caller's own stops", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/trip-sheet"))).json();
      expect(body.stats.totalStops).toBe(1);
      expect(body.stats.activeDrivers).toBe(1);
    });

    it("ADMIN 1 deleting ADMIN 2's trip sheet by id gets 404 and changes nothing", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const res = await DELETE(
        req("/api/trip-sheet", { method: "DELETE", body: { id: f.b.tripSheet.id } })
      );

      expect(res.status).toBe(404);
      // The row must still be there — a 404 with the write applied is the
      // failure mode that actually matters.
      const still = await db().tripSheet.findUnique({
        where: { id: f.b.tripSheet.id },
      });
      expect(still).not.toBeNull();
    });

    it("ADMIN 1 completing ADMIN 2's trip sheet gets 404 and changes nothing", async () => {
      const { PATCH } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const res = await PATCH(
        req("/api/trip-sheet", { method: "PATCH", body: { id: f.b.tripSheet.id } })
      );

      expect(res.status).toBe(404);
      expect(
        await db().tripSheet.findUnique({ where: { id: f.b.tripSheet.id } })
      ).not.toBeNull();
    });

    it("a deployed sheet and its nested stops all land in the caller's scope", async () => {
      // This is how every real trip sheet is written — one create with the stops
      // nested inside it. The stops get their tenantId from the recursive stamp
      // in the scoped client, not from the caller.
      const { saveTripSheet } = await import("@/lib/trip-data");

      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-A",
        uploadedBy: f.a.admin.id,
        sourceFilename: "nested.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "INV-9001",
            customerName: "Nested Co",
            address: "1 Nested Rd",
            nop: 1,
            status: "PENDING",
          },
          {
            stopNumber: 2,
            invoiceNumber: "INV-9002",
            customerName: "Nested Co",
            address: "2 Nested Rd",
            nop: 1,
            status: "PENDING",
          },
        ],
      });

      const row = await db().tripSheet.findUnique({ where: { id: trip.id } });
      expect(row?.tenantId).toBe(f.a.tenantId);

      const stops = await db().stop.findMany({ where: { tripSheetId: trip.id } });
      expect(stops).toHaveLength(2);
      for (const s of stops) {
        expect(s.tenantId).toBe(f.a.tenantId);
        expect(s.tenantId).not.toBe(f.b.tenantId);
      }

      // And ADMIN 2 cannot see any of it.
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.b));
      const bodyB = await (await GET(req("/api/trip-sheet"))).json();
      expect(bodyB.tripSheets.map((t: any) => t.id)).not.toContain(trip.id);

      await db().tripSheet.delete({ where: { id: trip.id } });
    });

    it("a deploy cannot assign a sheet to another scope's driver", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");

      // The composite FK ([tenantId, driverId] → Driver[tenantId, id]) makes this
      // unrepresentable, so it fails at the database rather than creating an
      // orphaned cross-scope sheet.
      await expect(
        saveTripSheet(f.a.tenantId, {
          driverId: f.b.driver.id,
          driverName: f.b.driver.name,
          regNo: "REG-B",
          uploadedBy: f.a.admin.id,
          sourceFilename: "cross.csv",
          stops: [
            {
              stopNumber: 1,
              invoiceNumber: "INV-9999",
              customerName: "X",
              address: "",
              nop: 0,
              status: "PENDING",
            },
          ],
        })
      ).rejects.toThrow();

      expect(
        await db().tripSheet.count({ where: { sourceFilename: "cross.csv" } })
      ).toBe(0);
    });

    it("a batch delete silently drops out-of-scope ids instead of acting on them", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const res = await DELETE(
        req("/api/trip-sheet", {
          method: "DELETE",
          body: { ids: [f.b.tripSheet.id] },
        })
      );

      const body = await res.json();
      expect(body.deleted).toBe(0);
      expect(
        await db().tripSheet.findUnique({ where: { id: f.b.tripSheet.id } })
      ).not.toBeNull();
    });
  });

  // ── Drivers ──────────────────────────────────────────────────────────
  describe("drivers", () => {
    it("ADMIN 1 sees zero of ADMIN 2's drivers, despite the identical name", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/drivers"))).json();
      const ids = body.drivers.map((d: any) => d.id);

      expect(ids).toEqual([f.a.driver.id]);
      expect(ids).not.toContain(f.b.driver.id);
    });

    it("ADMIN 1 updating ADMIN 2's driver by id gets 404 and changes nothing", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const res = await PUT(
        req("/api/drivers", {
          method: "PUT",
          body: { id: f.b.driver.id, name: "Hijacked", active: false },
        })
      );

      expect(res.status).toBe(404);
      const still = await db().driver.findUnique({ where: { id: f.b.driver.id } });
      expect(still?.name).toBe("Jane Delivery");
      expect(still?.active).toBe(true);
    });

    it("ADMIN 1 deleting ADMIN 2's driver gets 404 and changes nothing", async () => {
      const { DELETE } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const res = await DELETE(
        req("/api/drivers", { method: "DELETE", body: { id: f.b.driver.id } })
      );

      expect(res.status).toBe(404);
      expect(
        await db().driver.findUnique({ where: { id: f.b.driver.id } })
      ).not.toBeNull();
    });

    it("a driver cannot be reassigned into another scope — no route accepts a tenantId", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      // Attempt to smuggle a scope change through the update body.
      await PUT(
        req("/api/drivers", {
          method: "PUT",
          body: { id: f.a.driver.id, tenantId: f.b.tenantId, name: "Jane Delivery" },
        })
      );

      const driver = await db().driver.findUnique({ where: { id: f.a.driver.id } });
      expect(driver?.tenantId).toBe(f.a.tenantId);
    });

    it("the scoped client rejects a direct attempt to move a driver across scopes", async () => {
      const { scopedPrisma, ScopeViolationError } = await import("@/lib/db-scoped");
      await expect(
        scopedPrisma(f.a.tenantId).driver.updateMany({
          where: { id: f.a.driver.id },
          data: { tenantId: f.b.tenantId },
        })
      ).rejects.toThrow(ScopeViolationError);
    });

    it("the same driver name is allowed in both scopes", async () => {
      const both = await db().driver.findMany({ where: { name: "Jane Delivery" } });
      expect(both).toHaveLength(2);
      expect(new Set(both.map((d) => d.tenantId)).size).toBe(2);
    });
  });

  // ── Contacts ─────────────────────────────────────────────────────────
  describe("contacts", () => {
    it("ADMIN 1 sees zero of ADMIN 2's contacts", async () => {
      const { GET } = await import("@/app/api/contacts/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/contacts"))).json();
      const ids = body.contacts.map((c: any) => c.id);

      expect(ids).toEqual([f.a.contact.id]);
      expect(body.total).toBe(1);
    });

    it("search does not leak another scope's names, emails or phone numbers", async () => {
      const { GET } = await import("@/app/api/contacts/route");
      useSession(adminSession(f.a));

      // Search on B's exact company name — which A also has, so a leak would be
      // visible as two results rather than one.
      const body = await (
        await GET(req("/api/contacts?search=Acme%20Trading"))
      ).json();

      expect(body.contacts).toHaveLength(1);
      expect(body.contacts[0].id).toBe(f.a.contact.id);

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("acme-b@example.test");
      expect(serialized).not.toContain("+27 11 000 0002");
      expect(serialized).not.toContain("Contact B");
      expect(serialized).not.toContain(f.b.contact.id);
    });

    it("searching B's unique contact person from A returns nothing", async () => {
      const { GET } = await import("@/app/api/contacts/route");
      useSession(adminSession(f.a));

      const body = await (
        await GET(req("/api/contacts?search=Contact%20B"))
      ).json();
      expect(body.contacts).toHaveLength(0);
      expect(body.total).toBe(0);
    });

    it("ADMIN 1 fetching ADMIN 2's contact by direct id gets 404", async () => {
      const { PATCH } = await import("@/app/api/contacts/[id]/route");
      useSession(adminSession(f.a));

      const res = await PATCH(
        req(`/api/contacts/${f.b.contact.id}`, {
          method: "PATCH",
          body: { companyName: "Hijacked" },
        }),
        params({ id: f.b.contact.id })
      );

      expect(res.status).toBe(404);
      const still = await db().contact.findUnique({
        where: { id: f.b.contact.id },
      });
      expect(still?.companyName).toBe("Acme Trading");
    });

    it("ADMIN 1 soft-deleting ADMIN 2's contact gets 404 and changes nothing", async () => {
      const { DELETE } = await import("@/app/api/contacts/[id]/route");
      useSession(adminSession(f.a));

      const res = await DELETE(
        req(`/api/contacts/${f.b.contact.id}`, { method: "DELETE" }),
        params({ id: f.b.contact.id })
      );

      expect(res.status).toBe(404);
      const still = await db().contact.findUnique({
        where: { id: f.b.contact.id },
      });
      expect(still?.deletedAt).toBeNull();
    });

    it("fuzzy autocomplete never suggests another scope's contact", async () => {
      const { matchStopsToContacts } = await import("@/lib/contact-matcher");

      const results = await matchStopsToContacts(f.a.tenantId, [
        { id: f.a.stop.id, customerName: "Acme Trading" },
      ]);

      // A does have a matching contact — assert it matched its OWN, not B's.
      expect(results[0].contactId).toBe(f.a.contact.id);
      expect(results[0].contactId).not.toBe(f.b.contact.id);
    });

    it("a scope with no matching contact gets no_match, not another scope's contact", async () => {
      const { matchStopsToContacts } = await import("@/lib/contact-matcher");

      // Give B a uniquely-named contact and confirm A can never see it.
      const secret = await db().contact.create({
        data: {
          companyName: "Zzyzx Confidential Holdings",
          tenantId: f.b.tenantId,
        },
      });

      const results = await matchStopsToContacts(f.a.tenantId, [
        { id: f.a.stop.id, customerName: "Zzyzx Confidential Holdings" },
      ]);

      expect(results[0].status).toBe("no_match");
      expect(results[0].contactId).toBeUndefined();
      expect(results[0].matchedName).toBeUndefined();

      await db().contact.delete({ where: { id: secret.id } });
    });

    it("applying a match with another scope's contact id is a no-op", async () => {
      const { applyContactMatches } = await import("@/lib/contact-matcher");

      const result = await applyContactMatches(f.a.tenantId, [
        { stopId: f.a.stop.id, contactId: f.b.contact.id },
      ]);

      expect(result.applied).toBe(0);
      const stop = await db().stop.findUnique({ where: { id: f.a.stop.id } });
      expect(stop?.contactId).toBeNull();
    });

    it("the database itself rejects a stop pointing at another scope's contact", async () => {
      // The composite FK ([tenantId, contactId] → Contact[tenantId, id]) makes a
      // cross-scope link unrepresentable, independent of application code.
      await expect(
        db().stop.update({
          where: { id: f.a.stop.id },
          data: { contactId: f.b.contact.id },
        })
      ).rejects.toThrow();
    });

    it("signing a stop auto-creates a contact in the signer's scope, never reusing another's", async () => {
      const { PUT } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));

      const res = await PUT(
        req("/api/trip-sheet/stops", {
          method: "PUT",
          body: { stopId: f.a.stop.id, status: "SIGNED" },
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.contactId).toBe(f.a.contact.id);
      expect(body.contactId).not.toBe(f.b.contact.id);

      // Reset for later tests.
      await db().stop.update({
        where: { id: f.a.stop.id },
        data: { status: "PENDING", signedAt: null, contactId: null },
      });
    });
  });

  // ── Drivers confined to their parent ADMIN ────────────────────────────
  describe("a DRIVER is confined to its parent ADMIN's scope", () => {
    it("cannot read another scope's driver's stops", async () => {
      const { GET } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));

      const res = await GET(
        req(`/api/trip-sheet/stops?driverId=${f.b.driver.id}`)
      );
      expect(res.status).toBe(404);
    });

    it("reads only its own scope's stops", async () => {
      const { GET } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));

      const body = await (
        await GET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))
      ).json();

      expect(body.stops).toHaveLength(1);
      expect(body.stops[0].id).toBe(f.a.stop.id);
      expect(body.tripSheets.map((t: any) => t.id)).toEqual([f.a.tripSheet.id]);
    });

    it("cannot sign another scope's stop", async () => {
      const { PUT } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));

      const res = await PUT(
        req("/api/trip-sheet/stops", {
          method: "PUT",
          body: { stopId: f.b.stop.id, status: "SIGNED" },
        })
      );

      expect(res.status).toBe(404);
      const still = await db().stop.findUnique({ where: { id: f.b.stop.id } });
      expect(still?.status).toBe("PENDING");
      expect(still?.signedAt).toBeNull();
    });

    it("cannot email another scope's customer", async () => {
      const { POST } = await import("@/app/api/invoices/[id]/notify/route");
      useSession(driverSession(f.a));

      const res = await POST(
        req(`/api/invoices/${f.b.stop.id}/notify`, {
          method: "POST",
          body: { driverName: "Jane Delivery" },
        }),
        params({ id: f.b.stop.id })
      );

      expect(res.status).toBe(404);
    });

    it("the identical invoice number in another scope is not reachable", async () => {
      // Both scopes have INV-1001. A driver in A resolving that number must only
      // ever get A's stop.
      const stops = await db().stop.findMany({
        where: { invoiceNumber: "INV-1001", tenantId: f.a.tenantId },
      });
      expect(stops).toHaveLength(1);
      expect(stops[0].id).toBe(f.a.stop.id);
    });
  });

  // ── OneDrive ─────────────────────────────────────────────────────────
  describe("OneDrive", () => {
    it("ADMIN 1 sees only its own connection", async () => {
      const { GET } = await import("@/app/api/cloud/onedrive/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/cloud/onedrive"))).json();

      expect(body.account.accountEmail).toBe("onedrive-a@example.test");
      expect(JSON.stringify(body)).not.toContain("onedrive-b@example.test");
      expect(JSON.stringify(body)).not.toContain("invoice-folder-B");
    });

    it("each scope resolves its own access token", async () => {
      const { getValidAccessToken } = await import("@/lib/microsoft-graph");

      expect(await getValidAccessToken(f.a.tenantId)).toBe("access-token-A");
      expect(await getValidAccessToken(f.b.tenantId)).toBe("access-token-B");
    });

    it("a scope with no connection gets null, never a fallback to another's token", async () => {
      const { getValidAccessToken } = await import("@/lib/microsoft-graph");
      expect(await getValidAccessToken(f.superAdmin.tenantId)).toBeNull();
    });

    it("Graph calls carry only the calling scope's bearer token", async () => {
      const { listFolderById } = await import("@/lib/microsoft-graph");

      await listFolderById(f.a.tenantId, "folder-item-A");

      expect(graphCalls).toHaveLength(1);
      expect(graphCalls[0].token).toBe("access-token-A");
      expect(graphCalls[0].token).not.toBe("access-token-B");
    });

    it("file listing uses the caller's own folder id", async () => {
      const { GET } = await import("@/app/api/cloud/onedrive/files/route");
      useSession(adminSession(f.a));

      await GET(req("/api/cloud/onedrive/files"));

      const graphUrls = graphCalls.map((c) => c.url).join(" ");
      expect(graphUrls).toContain("folder-item-A");
      expect(graphUrls).not.toContain("folder-item-B");
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });

    it("disconnecting one scope leaves the other connected", async () => {
      const { disconnectCloudAccount, getCloudAccountStatus } = await import(
        "@/lib/microsoft-graph"
      );

      await disconnectCloudAccount(f.a.tenantId);

      expect(await getCloudAccountStatus(f.a.tenantId)).toBeNull();
      expect(await getCloudAccountStatus(f.b.tenantId)).not.toBeNull();

      // Restore for any later test — the SAME row seedFixtures built, folder
      // paths included. Leaving those two null made scope A silently differ
      // from scope B for the rest of the file, which is exactly the kind of
      // order-dependence that makes a later failure look like a product bug.
      const { encryptToken } = await import("@/lib/crypto");
      await db().cloudAccount.create({
        data: {
          provider: "onedrive",
          accountEmail: "onedrive-a@example.test",
          accountName: "OneDrive A",
          accessToken: encryptToken("access-token-A"),
          refreshToken: encryptToken("refresh-token-A"),
          tokenExpiry: new Date(Date.now() + 3_600_000),
          folderItemId: "folder-item-A",
          folderPath: "/TripSheets-A",
          invoiceFolderItemId: "invoice-folder-A",
          invoiceFolderPath: "/Invoices-A",
          collectionsFolderItemId: "collections-folder-A",
          collectionsFolderPath: "/Collections-A",
          tenantId: f.a.tenantId,
        },
      });

      // Every column seedFixtures sets has to be restored here, or scope A
      // silently differs from scope B for the rest of the file. Asserted rather
      // than trusted to review: the last two were added when collections landed
      // and missing them made a later collections test fail as though the
      // product had lost track of the folder.
      const restored = await db().cloudAccount.findFirst({
        where: { tenantId: f.a.tenantId },
      });
      const seeded = await db().cloudAccount.findFirst({
        where: { tenantId: f.b.tenantId },
      });
      for (const key of Object.keys(seeded ?? {})) {
        if (
          ["id", "tenantId", "accountEmail", "accountName", "accessToken",
           "refreshToken", "tokenExpiry", "createdAt", "updatedAt",
           // The invoice folder index's own progress, not configuration.
           "invoiceIndexFolderId", "invoiceSignedFolderId", "invoiceDeltaLink",
           "invoiceIndexReadyAt", "invoiceCheckedAt", "invoiceIndexSyncedAt",
           "invoiceIndexError"].includes(key)
        ) {
          continue;
        }
        const a = (restored as Record<string, unknown>)?.[key];
        const b = (seeded as Record<string, unknown>)?.[key];
        // Scope-suffixed values differ by design; what matters is that neither
        // is null when the other is set.
        expect(
          a === null ? "null" : "set",
          `CloudAccount.${key} was not restored for scope A`
        ).toBe(b === null ? "null" : "set");
      }
    });

    it("tokens are ciphertext at rest", async () => {
      const rows = await db().cloudAccount.findMany({
        select: { accessToken: true, refreshToken: true },
      });
      for (const row of rows) {
        expect(row.accessToken).toMatch(/^v1:/);
        expect(row.refreshToken).toMatch(/^v1:/);
        expect(row.accessToken).not.toContain("access-token");
      }
    });
  });

  // ── Settings, config and import state ────────────────────────────────
  describe("settings and import state", () => {
    it("each ADMIN reads its own folder configuration", async () => {
      const { GET } = await import("@/app/api/settings/route");

      useSession(adminSession(f.a));
      const a = await (await GET(req("/api/settings"))).json();

      useSession(adminSession(f.b));
      const b = await (await GET(req("/api/settings"))).json();

      expect(a.invoiceFolderPath).toBe("C:\\Invoices-A");
      expect(b.invoiceFolderPath).toBe("C:\\Invoices-B");
      expect(a.invoiceFolderPath).not.toBe(b.invoiceFolderPath);
    });

    it("one ADMIN changing settings does not touch another's", async () => {
      const { writeConfig, readConfig } = await import("@/lib/config");

      await writeConfig(f.a.tenantId, { invoiceFolderPath: "C:\\Changed-A" });

      expect((await readConfig(f.a.tenantId)).invoiceFolderPath).toBe(
        "C:\\Changed-A"
      );
      expect((await readConfig(f.b.tenantId)).invoiceFolderPath).toBe(
        "C:\\Invoices-B"
      );
    });

    it("one ADMIN importing a filename leaves it NEW for another", async () => {
      const { markFileImported } = await import("@/lib/trip-sheet-folder");

      await markFileImported(f.a.tenantId, "shared-name.csv", null, "imported");

      const forA = await db().importedFile.findFirst({
        where: { tenantId: f.a.tenantId, filename: "shared-name.csv" },
      });
      const forB = await db().importedFile.findFirst({
        where: { tenantId: f.b.tenantId, filename: "shared-name.csv" },
      });

      expect(forA).not.toBeNull();
      expect(forB).toBeNull();

      // And B can import the same filename without a unique-constraint clash.
      await markFileImported(f.b.tenantId, "shared-name.csv", null, "imported");
      expect(
        await db().importedFile.count({ where: { filename: "shared-name.csv" } })
      ).toBe(2);
    });

    it("a file whose run was deleted reads as removed, judged only by this scope's runs", async () => {
      const { markFileImported, importStates } = await import("@/lib/trip-sheet-folder");
      const { deleteTripSheet } = await import("@/lib/trip-data");

      // A run of its own to delete — the shared fixture trip must survive for
      // the tests after this one. route-b.csv is B's live run, not A's.
      const run = await db().tripSheet.create({
        data: {
          sourceFilename: "removed-run.csv",
          uploadedBy: f.a.admin.id,
          driverId: f.a.driver.id,
          tenantId: f.a.tenantId,
        },
        select: { id: true },
      });
      await markFileImported(f.a.tenantId, "removed-run.csv", run.id, "imported");
      await markFileImported(f.a.tenantId, "route-a.csv", f.a.tripSheet.id, "imported");
      await markFileImported(f.a.tenantId, "route-b.csv", null, "imported");

      let states = await importStates(f.a.tenantId, ["removed-run.csv", "route-a.csv", "route-b.csv", "never.csv"]);
      expect(states.get("removed-run.csv")).toMatchObject({ imported: true, tripRemoved: false });
      expect(states.get("route-a.csv")).toMatchObject({ imported: true, tripRemoved: false });
      // B's live trip from a file of that name must not make A's read imported.
      expect(states.get("route-b.csv")).toMatchObject({ imported: false, tripRemoved: true });
      expect(states.has("never.csv")).toBe(false);

      // Deleting the run (not completing it) leaves the file importable again.
      expect((await deleteTripSheet(f.a.tenantId, run.id)).success).toBe(true);
      states = await importStates(f.a.tenantId, ["removed-run.csv"]);
      expect(states.get("removed-run.csv")).toMatchObject({ imported: false, tripRemoved: true });

      // A completed run keeps its file imported, even with the file still in the root.
      const archived = await db().completedTripSheet.create({
        data: {
          tripSheetId: run.id,
          driverId: f.a.driver.id,
          driverName: f.a.driver.name,
          sourceFilename: "removed-run.csv",
          uploadedAt: new Date(),
          uploadedBy: f.a.admin.id,
          totalStops: 1,
          signedStops: 1,
          stops: [],
          tenantId: f.a.tenantId,
        },
      });
      states = await importStates(f.a.tenantId, ["removed-run.csv"]);
      expect(states.get("removed-run.csv")).toMatchObject({ imported: true, tripRemoved: false });

      // B's file of A's name is untouched by any of it.
      expect((await importStates(f.b.tenantId, ["removed-run.csv"])).has("removed-run.csv")).toBe(false);

      // Leave nothing behind for later tests that count archives or imports.
      // (The run itself was deleted above.)
      await db().completedTripSheet.delete({ where: { id: archived.id } });
      await db().importedFile.deleteMany({
        where: { tenantId: f.a.tenantId, filename: { in: ["removed-run.csv", "route-a.csv", "route-b.csv"] } },
      });
    });
  });

  // ── Deleting a driver ────────────────────────────────────────────────
  describe("deleting a driver", () => {
    const del = async (id: string) => {
      const { DELETE } = await import("@/app/api/drivers/route");
      return DELETE(req("/api/drivers", { method: "DELETE", body: { id } }));
    };

    it("is refused while the driver has a live run, and the run survives", async () => {
      useSession(adminSession(f.a));
      const res = await del(f.a.driver.id);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ code: "HAS_LIVE_TRIPS", liveTrips: 1 });

      expect(await db().driver.count({ where: { id: f.a.driver.id } })).toBe(1);
      expect(await db().tripSheet.count({ where: { id: f.a.tripSheet.id } })).toBe(1);
      expect(await db().stop.count({ where: { id: f.a.stop.id } })).toBe(1);
    });

    it("the database refuses it too, so a run deployed mid-delete is never cascaded away", async () => {
      await expect(db().driver.delete({ where: { id: f.a.driver.id } })).rejects.toThrow();
      expect(await db().tripSheet.count({ where: { id: f.a.tripSheet.id } })).toBe(1);
    });

    it("another scope's driver is 404, never 409 — the refusal must not confirm it exists", async () => {
      useSession(adminSession(f.a));
      const res = await del(f.b.driver.id);
      expect(res.status).toBe(404);
      expect(await db().driver.count({ where: { id: f.b.driver.id } })).toBe(1);
    });

    it("a driver with no live run is deleted as before", async () => {
      const spare = await db().driver.create({
        data: { name: "Spare Driver", tenantId: f.a.tenantId },
        select: { id: true },
      });
      useSession(adminSession(f.a));
      expect((await del(spare.id)).status).toBe(200);
      expect(await db().driver.count({ where: { id: spare.id } })).toBe(0);
    });
  });

  // ── Trip sheet parsing ───────────────────────────────────────────────
  describe("trip sheet parsing", () => {
    it("already-signed detection does not reveal another scope's signature", async () => {
      const { parseTripSheet } = await import("@/lib/trip-parser");

      // Sign B's stop, which shares invoice number INV-1001 with A.
      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { status: "SIGNED", signedAt: new Date() },
      });

      const csv = "Date,Driver,Reg No,Customer,Invoice No,NOP\n2026-07-26,Jane Delivery,REG-A,Acme Trading,INV-1001,1\n";
      const result = await parseTripSheet(
        f.a.tenantId,
        Buffer.from(csv, "utf8"),
        "route.csv"
      );

      // A has not signed INV-1001, so nothing should be reported — and above all
      // B's driver name must not appear.
      const dbSourced = result.alreadySigned.filter((s) => s.source === "database");
      expect(dbSourced).toHaveLength(0);
      expect(JSON.stringify(result.alreadySigned)).not.toContain("Jane Delivery");

      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { status: "PENDING", signedAt: null },
      });
    });

    it("driver-name matching binds to the caller's own driver row", async () => {
      const { parseTripSheet } = await import("@/lib/trip-parser");

      const csv = "Date,Driver,Reg No,Customer,Invoice No,NOP\n2026-07-26,Jane Delivery,REG-A,Acme Trading,INV-2002,1\n";
      const result = await parseTripSheet(
        f.a.tenantId,
        Buffer.from(csv, "utf8"),
        "route.csv"
      );

      const matched = result.driverResults.find(
        (r) => r.driverId !== "__unassigned__"
      );
      expect(matched?.driverId).toBe(f.a.driver.id);
      expect(matched?.driverId).not.toBe(f.b.driver.id);
    });

    // The invoice picker will read this on every page of a folder, so a
    // scoping bug here would be a standing side channel: B's run or courier
    // sheet must never make A's invoice look taken, nor name B's driver.
    it("invoice allocation and the courier-sheet warning read only the caller's scope", async () => {
      const { parseTripSheet } = await import("@/lib/trip-parser");
      const { readInvoiceAllocations } = await import("@/lib/invoice-allocation");

      await db().stop.update({ where: { id: f.b.stop.id }, data: { invoiceNoNormalized: "1001" } });
      const sheet = await db().courierTripSheet.create({
        data: {
          tenantId: f.b.tenantId,
          courierSheetNo: "700001",
          sheetDate: new Date("2026-11-25"),
          customerName: "Acme Trading",
          sourceFileName: "cts-700001-p5.xlsx",
          importedById: f.b.admin.id,
          status: "AWAITING_COLLECTION",
          waybills: ["W70"],
          invoices: { create: [{ lineNo: 1, invoiceNo: "INV-1001", invoiceNoNormalized: "1001", waybillNo: "W70" }] },
        },
      });
      try {
        const mine = (await readInvoiceAllocations(f.a.tenantId, ["1001"])).get("1001");
        expect(mine).toMatchObject({ state: "AVAILABLE", selectable: true, run: null, courierSheet: null });

        const theirs = (await readInvoiceAllocations(f.b.tenantId, ["1001"])).get("1001");
        expect(theirs).toMatchObject({ state: "ON_RUN", courierSheet: { courierSheetNo: "700001" } });

        const csv = "Date,Driver,Reg No,Customer,Invoice No,NOP\n2026-11-25,Jane Delivery,REG-A,Acme Trading,INV-1001,1\n";
        const result = await parseTripSheet(f.a.tenantId, Buffer.from(csv, "utf8"), "route.csv");
        expect(result.onCourierSheet).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain("700001");
      } finally {
        await db().courierTripSheet.delete({ where: { id: sheet.id } });
        await db().stop.update({ where: { id: f.b.stop.id }, data: { invoiceNoNormalized: null } });
      }
    });
  });

  // ── Import templates ─────────────────────────────────────────────────
  //
  // A template is an ADMIN's description of their own export. Matching an
  // upload to another scope's template would read one company's sheet with
  // another's column choices — and reveal that the other layout exists.
  describe("import templates", () => {
    const headers = (prefix: string) => [`${prefix} Pickup`, `${prefix} Client`, `${prefix} Boxes`];
    const templateBody = (name: string, prefix: string, extra: Record<string, unknown> = {}) => {
      const [pickup, client, boxes] = headers(prefix);
      return {
        sheetType: "TRIP_SHEET",
        name,
        headerRow: 1,
        dataStartRow: 2,
        stopAtBlankRows: 2,
        headers: headers(prefix),
        mappings: {
          collectionNo: { source: "column", column: pickup },
          customerName: { source: "column", column: client },
          nop: { source: "column", column: boxes },
          driverName: { source: "promptAtImport" },
        },
        ...extra,
      };
    };
    // Collection-only rows: nothing to deliver, so a deploy needs no invoice PDF.
    const sheetIn = (prefix: string) =>
      new File([[headers(prefix).join(","), "COL-T1,Acme Trading,2"].join("\n")], "own-layout.csv", { type: "text/csv" });

    async function create(fx: typeof f.a, body: Record<string, unknown>) {
      const { POST } = await import("@/app/api/import-templates/route");
      useSession(adminSession(fx));
      const res = await POST(req("/api/import-templates", { method: "POST", body }));
      return { status: res.status, body: await res.json() };
    }

    async function upload(fx: typeof f.a, file: File, fields: Record<string, string> = {}) {
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(fx));
      const form = new FormData();
      form.append("file", file);
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      const res = await POST(formReq("/api/trip-sheet", form));
      return { status: res.status, body: await res.json() };
    }

    it("each ADMIN lists only their own, even under the same name", async () => {
      const a = await create(f.a, templateBody("Depot layout", "A"));
      const b = await create(f.b, templateBody("Depot layout", "B"));
      expect([a.status, b.status]).toEqual([201, 201]);

      const { GET } = await import("@/app/api/import-templates/route");
      useSession(adminSession(f.a));
      const list = await (await GET(req("/api/import-templates"))).json();
      expect(list.templates.map((t: { id: string }) => t.id)).toEqual([a.body.id]);
      expect(JSON.stringify(list)).not.toContain(b.body.id);
    });

    it("another scope's template is 404 to read, change or delete", async () => {
      const theirs = await db().importTemplate.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
      const route = await import("@/app/api/import-templates/[id]/route");
      useSession(adminSession(f.a));

      expect((await route.GET(req(`/api/import-templates/${theirs.id}`), params({ id: theirs.id }))).status).toBe(404);
      expect(
        (await route.PUT(req(`/api/import-templates/${theirs.id}`, { method: "PUT", body: { name: "Taken over" } }), params({ id: theirs.id }))).status
      ).toBe(404);
      expect((await route.DELETE(req(`/api/import-templates/${theirs.id}`, { method: "DELETE" }), params({ id: theirs.id }))).status).toBe(404);

      const after = await db().importTemplate.findUniqueOrThrow({ where: { id: theirs.id } });
      expect(after.name).toBe(theirs.name);
    });

    it("an upload is never read with another scope's template", async () => {
      // B's layout, uploaded by A: A has no template for it and the built-in
      // layout cannot read it.
      const asA = await upload(f.a, sheetIn("B"), { prompts: JSON.stringify({ driverName: f.a.driver.name }) });
      expect(asA.status).toBe(400);
      expect(asA.body.code).toBe("NEEDS_TEMPLATE");

      const asB = await upload(f.b, sheetIn("B"), { prompts: JSON.stringify({ driverName: f.b.driver.name }) });
      const theirs = await db().importTemplate.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
      expect(asB.status).toBe(200);
      expect(asB.body.template).toEqual({
        id: theirs.id,
        name: "Depot layout",
        prompts: [{ key: "driverName", label: "Driver" }],
      });
    });

    it("asking for another scope's template by id is 404", async () => {
      const theirs = await db().importTemplate.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
      const res = await upload(f.a, sheetIn("B"), { templateId: theirs.id });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("TEMPLATE_NOT_FOUND");
    });

    it("a deploy records the template that read the sheet", async () => {
      const mine = await db().importTemplate.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
      const res = await upload(f.b, sheetIn("B"), {
        action: "deploy",
        templateId: mine.id,
        prompts: JSON.stringify({ driverName: f.b.driver.name }),
      });
      expect(res.status).toBe(200);

      const trip = await db().tripSheet.findFirstOrThrow({
        where: { tenantId: f.b.tenantId, importTemplateId: mine.id },
      });
      expect(trip.driverId).toBe(f.b.driver.id);
      expect(trip.mappingSnapshot).toMatchObject({ id: mine.id, name: "Depot layout", headerRow: 1 });
      expect(await db().tripSheet.count({ where: { tenantId: f.a.tenantId, importTemplateId: mine.id } })).toBe(0);

      // Later suites count B's trip sheets against the fixtures; the run (and
      // its stops and collection, which cascade) goes again.
      await db().tripSheet.delete({ where: { id: trip.id } });
    });

    it("a new default replaces only the caller's own previous default", async () => {
      await create(f.b, templateBody("B default", "BD", { isDefault: true }));
      await create(f.a, templateBody("A first default", "A1", { isDefault: true }));
      const second = await create(f.a, templateBody("A second default", "A2", { isDefault: true }));

      const defaults = await db().importTemplate.findMany({ where: { isDefault: true }, select: { tenantId: true, name: true } });
      expect(defaults.filter((d) => d.tenantId === f.a.tenantId).map((d) => d.name)).toEqual(["A second default"]);
      expect(defaults.filter((d) => d.tenantId === f.b.tenantId).map((d) => d.name)).toEqual(["B default"]);
      expect(second.body.isDefault).toBe(true);
    });

    it("deleting an admin takes their workspace's templates with it", async () => {
      const { POST, DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const created = await (
        await POST(
          req("/api/admin/users", {
            method: "POST",
            body: { name: "Admin T", email: "admin-t@example.test", username: "office.t", password: "office-t-pass1" },
          })
        )
      ).json();
      const tenantId: string = created.scope.tenantId;
      const admin = await db().admin.findUniqueOrThrow({ where: { email: "admin-t@example.test" } });
      await db().importTemplate.create({
        data: {
          tenantId,
          sheetType: "TRIP_SHEET",
          name: "Only config",
          headerRow: 1,
          dataStartRow: 2,
          headerFingerprint: "x",
          mappings: {},
          createdById: admin.id,
        },
      });

      // No drivers, contacts or trips: the workspace is "empty", so there is
      // no purge — the template must still not block dropping the scope.
      const res = await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: admin.id } }));
      expect(res.status).toBe(200);
      expect(await db().importTemplate.count({ where: { tenantId } })).toBe(0);
      expect(await db().tenant.count({ where: { id: tenantId } })).toBe(0);
    });
  });

  // ── Courier trip sheets ──────────────────────────────────────────────
  //
  // A courier sheet names a customer, their contact and their invoices, and
  // its checks consult stops and other sheets. Every one of those must be the
  // importer's own: a sheet must never link another company's contact, nor be
  // blocked (or cleared) by another company's delivery runs.
  describe("courier trip sheets", () => {
    const HEAD = ["Waybillno", "Customer", "INVOICENO", "Date", "NOP"];
    const courierFile = (name: string, rows: (string | number)[][]) => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), "Sheet1");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
      return new File([new Uint8Array(buf)], name, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    };
    const sheet500001 = () => courierFile("cts-500001-p5.xlsx", [["W500", "ACME TRADING", "5001", "14/10/2026", 1]]);

    async function post(fx: typeof f.a | null, file: File, fields: Record<string, string> = {}) {
      const { POST } = await import("@/app/api/courier/route");
      useSession(fx ? adminSession(fx) : null);
      const form = new FormData();
      form.append("file", file);
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      const res = await POST(formReq("/api/courier", form));
      return { status: res.status, body: await res.json() };
    }

    afterAll(async () => {
      await db().courierTripSheet.deleteMany({});
    });

    it("an import is the importer's own; the same sheet number is free in another scope", async () => {
      const a = await post(f.a, sheet500001(), { action: "import" });
      const b = await post(f.b, sheet500001(), { action: "import" });
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(a.body.id).not.toBe(b.body.id);

      const again = await post(f.a, sheet500001(), { action: "import" });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: "DUPLICATE", existingId: a.body.id });

      const { GET } = await import("@/app/api/courier/route");
      useSession(adminSession(f.a));
      const list = await (await GET(req("/api/courier"))).json();
      expect(list.sheets.map((s: { id: string }) => s.id)).toEqual([a.body.id]);
    });

    it("links the customer's contact from the importer's own scope", async () => {
      const mine = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.a.tenantId, courierSheetNo: "500001" } });
      const theirs = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.b.tenantId, courierSheetNo: "500001" } });
      // "ACME TRADING" on the sheet, "Acme Trading" in both scopes' contacts.
      expect(mine.contactId).toBe(f.a.contact.id);
      expect(mine.customerEmail).toBe("acme-a@example.test");
      expect(theirs.contactId).toBe(f.b.contact.id);
    });

    it("another scope's sheet is 404 to read, change, download or delete", async () => {
      const theirs = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
      const route = await import("@/app/api/courier/[id]/route");
      const original = await import("@/app/api/courier/[id]/original/route");
      useSession(adminSession(f.a));
      const p = params({ id: theirs.id });

      expect((await route.GET(req(`/api/courier/${theirs.id}`), p)).status).toBe(404);
      for (const body of [{ action: "recheck" }, { action: "linkContact", contactId: f.a.contact.id }]) {
        expect((await route.PUT(req(`/api/courier/${theirs.id}`, { method: "PUT", body }), p)).status).toBe(404);
      }
      expect((await route.DELETE(req(`/api/courier/${theirs.id}`, { method: "DELETE" }), p)).status).toBe(404);
      expect((await original.GET(req(`/api/courier/${theirs.id}/original`), p)).status).toBe(404);
      expect((await original.POST(req(`/api/courier/${theirs.id}/original`, { method: "POST" }), p)).status).toBe(404);

      const after = await db().courierTripSheet.findUniqueOrThrow({ where: { id: theirs.id } });
      expect(after.courierCompany).toBe(theirs.courierCompany);
      expect(after.contactId).toBe(f.b.contact.id);
    });

    it("cannot link another scope's contact", async () => {
      const mine = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.a.tenantId } });
      const route = await import("@/app/api/courier/[id]/route");
      useSession(adminSession(f.a));
      const res = await route.PUT(
        req(`/api/courier/${mine.id}`, { method: "PUT", body: { action: "linkContact", contactId: f.b.contact.id } }),
        params({ id: mine.id })
      );
      expect(res.status).toBe(404);
      expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } })).contactId).toBe(f.a.contact.id);
    });

    // Several customers on one sheet (2026-12-08): each customer is its own
    // row, with its own contact found in the importer's own scope.
    it("a sheet for several customers keeps each one, with its own contact from the importer's scope", async () => {
      const file = () =>
        courierFile("cts-500003-p5.xlsx", [
          ["W531", "ACME TRADING", "5301", "", 1],
          ["W532", "Nobody Ltd", "5302", "", 2],
          ["W532", "", "5303", "", ""],
        ]);
      const a = await post(f.a, file(), { action: "import" });
      const b = await post(f.b, file(), { action: "import" });
      expect([a.status, b.status]).toEqual([201, 201]);

      const mine = await db().courierTripSheet.findUniqueOrThrow({
        where: { id: a.body.id },
        include: { customers: { orderBy: { position: "asc" } }, invoices: { orderBy: { lineNo: "asc" } } },
      });
      expect(mine).toMatchObject({ customerName: "ACME TRADING + 1 more", contactId: null, customerEmail: null, waybills: ["W531", "W532"] });
      expect(mine.customers.map((c) => [c.customerName, c.contactId, c.customerEmail, c.tenantId])).toEqual([
        ["ACME TRADING", f.a.contact.id, "acme-a@example.test", f.a.tenantId],
        ["Nobody Ltd", null, null, f.a.tenantId],
      ]);
      const [acme, nobody] = mine.customers;
      expect(mine.invoices.map((i) => [i.invoiceNo, i.customerId])).toEqual([
        ["5301", acme.id],
        ["5302", nobody.id],
        ["5303", nobody.id],
      ]);
      expect((mine.issues as { code: string; customerKey?: string }[]).filter((i) => i.code === "NO_CONTACT")).toEqual([
        expect.objectContaining({ customerKey: "nobody ltd" }),
      ]);
      const theirs = await db().courierTripSheetCustomer.findMany({ where: { courierSheetId: b.body.id } });
      expect(theirs.find((c) => c.customerKey === "acme trading")?.contactId).toBe(f.b.contact.id);

      // Found by any of its customers, never only the first.
      const { GET } = await import("@/app/api/courier/route");
      useSession(adminSession(f.a));
      const found = await (await GET(req("/api/courier?view=page&q=nobody"))).json();
      expect(found.sheets.map((s: { id: string; customers: string[] }) => [s.id, s.customers])).toEqual([
        [a.body.id, ["ACME TRADING", "Nobody Ltd"]],
      ]);
    });

    it("a contact is linked to one named customer of a several-customer sheet, never another sheet's", async () => {
      const mine = await db().courierTripSheet.findFirstOrThrow({
        where: { tenantId: f.a.tenantId, courierSheetNo: "500003" },
        include: { customers: { orderBy: { position: "asc" } } },
      });
      const theirs = await db().courierTripSheetCustomer.findFirstOrThrow({
        where: { tenantId: f.b.tenantId, courierSheet: { courierSheetNo: "500003" } },
      });
      const route = await import("@/app/api/courier/[id]/route");
      useSession(adminSession(f.a));
      const link = (body: Record<string, unknown>) =>
        route.PUT(req(`/api/courier/${mine.id}`, { method: "PUT", body: { action: "linkContact", ...body } }), params({ id: mine.id }));

      // Which customer? Required once there are several.
      const unnamed = await link({ contactId: f.a.contact.id });
      expect(unnamed.status).toBe(400);
      expect((await unnamed.json()).code).toBe("CHOOSE_CUSTOMER");
      // Another scope's customer row is not on this sheet.
      expect((await link({ contactId: f.a.contact.id, customerId: theirs.id })).status).toBe(404);
      expect((await db().courierTripSheetCustomer.findUniqueOrThrow({ where: { id: theirs.id } })).contactId).toBe(f.b.contact.id);
      // Another scope's contact, for a customer of mine.
      expect((await link({ contactId: f.b.contact.id, customerId: mine.customers[1].id })).status).toBe(404);

      const ok = await link({ contactId: f.a.contact.id, customerId: mine.customers[1].id });
      expect(ok.status).toBe(200);
      const body = await ok.json();
      expect(body.sheet.customers.map((c: { customerName: string; contact: { id: string } | null }) => [c.customerName, c.contact?.id])).toEqual([
        ["ACME TRADING", f.a.contact.id],
        ["Nobody Ltd", f.a.contact.id],
      ]);
      // The sheet's own contact stays empty: it has several customers.
      expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } })).contactId).toBeNull();
    });

    it("taking a customer's last invoice off the sheet takes the customer off too", async () => {
      const mine = await db().courierTripSheet.findFirstOrThrow({
        where: { tenantId: f.a.tenantId, courierSheetNo: "500003" },
        include: { invoices: { orderBy: { lineNo: "asc" } } },
      });
      const route = await import("@/app/api/courier/[id]/route");
      useSession(adminSession(f.a));
      const remove = (lineId: string) =>
        route.PUT(req(`/api/courier/${mine.id}`, { method: "PUT", body: { action: "removeInvoice", lineId } }), params({ id: mine.id }));
      expect(mine.parcels).toBe(3);
      expect((await remove(mine.invoices[1].id)).status).toBe(200);
      expect(await db().courierTripSheetCustomer.count({ where: { courierSheetId: mine.id } })).toBe(2);
      // Its 2 parcels leave the total with it.
      expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } })).parcels).toBe(1);
      expect((await remove(mine.invoices[2].id)).status).toBe(200);

      const after = await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id }, include: { customers: true } });
      expect(after.customers.map((c) => c.customerName)).toEqual(["ACME TRADING"]);
      // One customer again: the sheet carries that customer's name and contact.
      expect(after).toMatchObject({ customerName: "ACME TRADING", contactId: f.a.contact.id, waybills: ["W531"] });
    });

    it("is blocked by an invoice on a live run only in the scope whose run it is", async () => {
      const stop = await db().stop.create({
        data: {
          tenantId: f.b.tenantId,
          tripSheetId: f.b.tripSheet.id,
          stopNumber: 77,
          invoiceNumber: "IV-7777",
          invoiceNoNormalized: "7777",
          customerName: "Acme Trading",
        },
      });
      try {
        const file = () => courierFile("cts-500002-p5.xlsx", [["W777", "Acme Trading", "7777", "", 1]]);
        const asA = await post(f.a, file(), { action: "preview" });
        const asB = await post(f.b, file(), { action: "preview" });
        const codes = (r: typeof asA) => r.body.preview.issues.map((i: { code: string }) => i.code);
        expect(codes(asA)).not.toContain("ON_LIVE_RUN");
        expect(codes(asB)).toContain("ON_LIVE_RUN");
        expect(JSON.stringify(asA.body)).not.toContain("Jane Delivery");
      } finally {
        await db().stop.delete({ where: { id: stop.id } });
      }
    });

    it("a DRIVER cannot reach courier sheets", async () => {
      const { GET } = await import("@/app/api/courier/route");
      useSession(driverSession(f.a));
      expect((await GET(req("/api/courier"))).status).toBe(403);
      const imported = await post(null, sheet500001(), { action: "import" });
      expect([401, 403]).toContain(imported.status);
    });

    describe("arriving by folder", () => {
      const xlsxBytes = (rows: (string | number)[][]) => {
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), "Sheet1");
        return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
      };
      const good = xlsxBytes([["W600", "Acme Trading", "6001", "14/10/2026", 1]]);
      const noCustomer = xlsxBytes([["W1", "", "6101", "", 1]]);
      const calls: { method: string; url: string; token: string | null }[] = [];

      /** A's courier folder, as OneDrive would answer for it. */
      function fakeFolderA(original: (url: any, init: any) => Promise<Response>) {
        return async (url: any, init: any) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const auth: string | undefined = init?.headers?.Authorization;
          calls.push({ method, url: u, token: auth ? auth.replace("Bearer ", "") : null });
          const json = (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
          if (method === "GET" && u.includes("/items/courier-folder-A/children")) {
            return json({
              value: [
                { id: "inbox-good", name: "cts-600001-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:00:00Z" },
                { id: "inbox-bad", name: "cts-600002-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:01:00Z" },
                { id: "inbox-lock", name: "~$cts-600001-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:02:00Z" },
                { id: "year-2026", name: "2026", size: 0, folder: { childCount: 0 }, lastModifiedDateTime: "2026-10-01T00:00:00Z" },
              ],
            });
          }
          if (u.includes("/items/inbox-good/content")) return new Response(new Uint8Array(good));
          if (u.includes("/items/inbox-bad/content")) return new Response(new Uint8Array(noCustomer));
          if (method === "GET" && u.includes("/items/year-2026/children")) return json({ value: [] });
          if (method === "POST" && u.includes("/items/year-2026/children")) return json({ id: "month-10" });
          if (method === "PATCH" && u.includes("/items/inbox-good")) return json({ id: "inbox-good" });
          return original(url, init);
        };
      }

      it("imports what lands in the caller's own folder, through the caller's own connection, and files it", async () => {
        await db().cloudAccount.updateMany({
          where: { tenantId: f.a.tenantId },
          data: { courierFolderItemId: "courier-folder-A", courierFolderPath: "/Courier-A", courierCheckedAt: null },
        });
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(fakeFolderA(original));
        calls.length = 0;
        try {
          const { POST } = await import("@/app/api/courier/inbox/route");
          useSession(adminSession(f.a));
          const res = await POST(req("/api/courier/inbox", { method: "POST", body: { action: "check" } }));
          const body = await res.json();
          expect(body.result).toMatchObject({ outcome: "checked", imported: 1, failed: 1 });
        } finally {
          fetchMock.mockImplementation(original);
        }

        const sheet = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.a.tenantId, courierSheetNo: "600001" } });
        expect(sheet.sourceFileId).toBe("inbox-good");
        // Filed under the sheet's own month (which was October only while it was October).
        const month = sheet.sheetDate.toISOString().slice(0, 7).replace("-", "/");
        expect(sheet.sourceFilePath).toBe(`OneDrive: /Courier-A/${month}/CTS600001_ACME-TRADING.xlsx`);
        expect(sheet.importedByName).toBe("Courier Trip Sheets folder");
        expect(sheet.sourceFileBytes).toBeNull();

        // Every OneDrive call carried A's own token; the lock file and the
        // sheet that failed were never moved.
        const tokens = new Set(calls.map((c) => c.token).filter(Boolean));
        expect([...tokens]).toEqual(["access-token-A"]);
        expect(calls.some((c) => c.method === "PATCH" && !c.url.includes("inbox-good"))).toBe(false);
        expect(calls.some((c) => c.url.includes("inbox-lock"))).toBe(false);

        const failure = await db().courierImportFailure.findFirstOrThrow({ where: { itemId: "inbox-bad" } });
        expect(failure).toMatchObject({ tenantId: f.a.tenantId, code: "NO_CUSTOMER", fileName: "cts-600002-p5.xlsx" });
        expect(await db().courierTripSheet.count({ where: { tenantId: f.b.tenantId, courierSheetNo: "600001" } })).toBe(0);
      });

      it("another scope neither sees nor can download the caller's failed files", async () => {
        const list = await import("@/app/api/courier/route");
        const download = await import("@/app/api/courier/inbox/[itemId]/route");

        useSession(adminSession(f.b));
        const asB = await (await list.GET(req("/api/courier"))).json();
        expect(asB.inbox.failures).toEqual([]);
        expect((await download.GET(req("/api/courier/inbox/inbox-bad"), params({ itemId: "inbox-bad" }))).status).toBe(404);

        useSession(adminSession(f.a));
        const asA = await (await list.GET(req("/api/courier"))).json();
        expect(asA.inbox.failures.map((x: { fileName: string }) => x.fileName)).toEqual(["cts-600002-p5.xlsx"]);
      });

      it("Check folder reads files that failed before, files away copies of sheets already imported, and lists only what is left", async () => {
        // A two-customer sheet the previous release refused (MULTIPLE_CUSTOMERS),
        // a second new sheet, a copy of 600001 (imported above), and the bad file.
        const twoCustomers = xlsxBytes([
          ["W610", "Acme Trading", "6031", "14/10/2026", 1],
          ["W611", "Bravo Co", "6032", "14/10/2026", 2],
        ]);
        const another = xlsxBytes([["W620", "Acme Trading", "6041", "14/10/2026", 1]]);
        await db().courierImportFailure.create({
          data: {
            tenantId: f.a.tenantId,
            itemId: "inbox-multi",
            fileName: "cts-600003-p5.xlsx",
            lastModified: new Date("2026-10-22T08:03:00Z"),
            code: "MULTIPLE_CUSTOMERS",
            error: "The sheet names 2 customers.",
          },
        });
        // A failure from before the sheet was imported another way: not listed.
        await db().courierImportFailure.create({
          data: {
            tenantId: f.a.tenantId,
            itemId: "inbox-gone-copy",
            fileName: "cts-600001-p5 (1).xlsx",
            lastModified: new Date("2026-10-22T08:00:00Z"),
            code: "NEEDS_TEMPLATE",
            error: "Unknown layout",
          },
        });
        await db().cloudAccount.updateMany({ where: { tenantId: f.a.tenantId }, data: { courierCheckedAt: null } });
        {
          const list = await import("@/app/api/courier/route");
          useSession(adminSession(f.a));
          const before = await (await list.GET(req("/api/courier"))).json();
          expect(before.inbox.failures.map((x: { fileName: string }) => x.fileName).sort()).toEqual([
            "cts-600002-p5.xlsx",
            "cts-600003-p5.xlsx",
          ]);
        }

        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        const folderA = fakeFolderA(original);
        fetchMock.mockImplementation(async (url: any, init: any) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
          if (method === "GET" && u.includes("/items/courier-folder-A/children")) {
            calls.push({ method, url: u, token: null });
            return json({
              value: [
                { id: "inbox-bad", name: "cts-600002-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:01:00Z" },
                { id: "inbox-multi", name: "cts-600003-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:03:00Z" },
                { id: "inbox-another", name: "cts-600004-p5.xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:04:00Z" },
                { id: "inbox-copy", name: "cts-600001-p5 (1).xlsx", size: 1, file: {}, lastModifiedDateTime: "2026-10-22T08:05:00Z" },
              ],
            });
          }
          if (u.includes("/items/inbox-multi/content")) return new Response(new Uint8Array(twoCustomers));
          if (u.includes("/items/inbox-another/content")) return new Response(new Uint8Array(another));
          if (method === "PATCH" && /\/items\/inbox-(multi|another|copy)\b/.test(u)) {
            calls.push({ method, url: u, token: null });
            return json({ id: u.match(/inbox-[a-z]+/)![0] });
          }
          return folderA(url, init);
        });
        calls.length = 0;
        let body: any;
        try {
          const { POST } = await import("@/app/api/courier/inbox/route");
          useSession(adminSession(f.a));
          body = await (await POST(req("/api/courier/inbox", { method: "POST", body: { action: "check" } }))).json();
        } finally {
          fetchMock.mockImplementation(original);
        }

        expect(body.result).toMatchObject({ outcome: "checked", imported: 2, failed: 1, alreadyImported: 1, remaining: 0 });
        const multi = await db().courierTripSheet.findFirstOrThrow({
          where: { tenantId: f.a.tenantId, courierSheetNo: "600003" },
          include: { customers: { orderBy: { position: "asc" } } },
        });
        expect(multi.customers.map((c) => c.customerName)).toEqual(["Acme Trading", "Bravo Co"]);
        // The copy was moved beside 600001's original, not imported.
        expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/items/inbox-copy"))).toBe(true);
        expect(await db().courierTripSheet.count({ where: { tenantId: f.a.tenantId, courierSheetNo: "600001" } })).toBe(1);
        // The invoice folder was listed once for both imports.
        expect(calls.filter((c) => c.url.includes("/items/invoice-folder-A/children")).length).toBe(1);
        // Only the file that still cannot be read is listed.
        expect(body.inbox.failures.map((x: { fileName: string }) => x.fileName)).toEqual(["cts-600002-p5.xlsx"]);

        // A copy whose move out of the folder failed is listed, with why —
        // unlike a DUPLICATE, the office has something to do about it.
        await db().courierImportFailure.create({
          data: {
            tenantId: f.a.tenantId,
            itemId: "inbox-stuck-copy",
            fileName: "cts-600001-p5 (2).xlsx",
            lastModified: new Date(),
            code: "COPY_NOT_FILED",
            error: "Courier trip sheet 600001 is already imported, but this copy could not be moved out of the folder: accessDenied",
          },
        });
        const { courierInboxState } = await import("@/lib/courier-inbox");
        const state = await courierInboxState(f.a.tenantId);
        expect(state.failures.map((x) => x.fileName).sort()).toEqual(["cts-600001-p5 (2).xlsx", "cts-600002-p5.xlsx"]);
        await db().courierImportFailure.deleteMany({ where: { itemId: "inbox-stuck-copy" } });
      });

      it("the folder is the caller's own, and never inside the trip sheet folder", async () => {
        const { POST } = await import("@/app/api/cloud/onedrive/folders/route");
        useSession(adminSession(f.a));
        const inside = await POST(
          req("/api/cloud/onedrive/folders", {
            method: "POST",
            body: { target: "courier", folderPath: "/TripSheets-A/Courier", folderItemId: "nested" },
          })
        );
        expect(inside.status).toBe(400);

        const ok = await POST(
          req("/api/cloud/onedrive/folders", {
            method: "POST",
            body: { target: "courier", folderPath: "/Courier-A2", folderItemId: "courier-folder-A2" },
          })
        );
        expect(ok.status).toBe(200);
        const [a, b] = await Promise.all([
          db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId } }),
          db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.b.tenantId } }),
        ]);
        expect(a.courierFolderItemId).toBe("courier-folder-A2");
        expect(b.courierFolderItemId).toBeNull();
      });
    });

    // ── Collect & Sign ──
    //
    // The courier driver signs at the office and every invoice gets a stamped
    // copy filed through the caller's own OneDrive. A leak here would put one
    // company's courier on another company's invoices.
    describe("collect & sign", () => {
      const SIGNATURE =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const handover = {
        dispatcherName: "Office A",
        courierDriverName: "Sipho K",
        courierCompany: "The Courier Guy",
        checked: true,
        signature: SIGNATURE,
      };
      const uploads: { url: string; token: string | null; body: Buffer }[] = [];

      async function sheetFor(fx: typeof f.a, no: string, invoiceNo: string) {
        return db().courierTripSheet.create({
          data: {
            tenantId: fx.tenantId,
            courierSheetNo: no,
            sheetDate: new Date("2026-10-22"),
            customerName: "Acme Trading",
            contactId: fx.contact.id,
            sourceFileName: `cts-${no}-p5.xlsx`,
            importedById: fx.admin.id,
            status: "AWAITING_COLLECTION",
            waybills: ["W71"],
            invoices: {
              create: [{ lineNo: 1, invoiceNo, invoiceNoNormalized: invoiceNo, waybillNo: "W71", parcels: 2 }],
            },
          },
        });
      }

      async function invoicePdf() {
        const { PDFDocument, StandardFonts } = await import("pdf-lib");
        const doc = await PDFDocument.create();
        const page = doc.addPage([595, 842]);
        page.drawText("TAX INVOICE", { x: 60, y: 780, size: 14, font: await doc.embedFont(StandardFonts.Helvetica) });
        return Buffer.from(await doc.save());
      }

      /** A's invoice folder holding IV-{no}.pdf, as OneDrive would answer for it. */
      function fakeInvoiceFolderA(original: (url: any, init: any) => Promise<Response>, pdf: Buffer, files: string[], failUpload = false) {
        return async (url: any, init: any) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const auth: string | undefined = init?.headers?.Authorization;
          const token = auth ? auth.replace("Bearer ", "") : null;
          graphCalls.push({ url: u, token });
          const json = (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
          if (method === "GET" && u.includes("/items/invoice-folder-A/children")) {
            return json({
              value: [
                ...files.map((name) => ({ id: `item-${name}`, name, size: pdf.length, file: {}, lastModifiedDateTime: "2026-10-22T08:00:00Z" })),
                { id: "signed-A", name: "signed", size: 0, folder: { childCount: 0 }, lastModifiedDateTime: "2026-10-01T00:00:00Z" },
              ],
            });
          }
          // signed/ found by path in one request (findChildFolderId, #61) — the
          // listing above is no longer how the folder is found. Graph's path
          // addressing is case-insensitive.
          if (method === "GET" && u.toLowerCase().endsWith("/items/invoice-folder-a:/signed")) {
            return json({ id: "signed-A", name: "signed", size: 0, folder: { childCount: 0 }, lastModifiedDateTime: "2026-10-01T00:00:00Z" });
          }
          if (method === "GET" && u.includes("/items/signed-A/children")) return json({ value: [] });
          if (method === "GET" && files.some((name) => u.includes(`/items/invoice-folder-A:/${name}:/content`))) {
            return new Response(new Uint8Array(pdf));
          }
          // The signed copy, read back to attach to the customer's email.
          if (method === "GET" && u.includes("/items/invoice-folder-A:/signed/")) {
            const hit = [...uploads].reverse().find((x) => u.includes(x.url.split("/items/signed-A:/")[1].replace(":/content", "")));
            return hit ? new Response(new Uint8Array(hit.body)) : json({ error: { code: "itemNotFound" } }, 404);
          }
          if (method === "PUT" && u.includes("/items/signed-A:/")) {
            if (failUpload) return json({ error: { code: "serviceNotAvailable" } }, 500);
            uploads.push({ url: u, token, body: Buffer.from(init.body) });
            return json({ id: `signed-item-${uploads.length}` });
          }
          return original(url, init);
        };
      }

      async function collect(fx: typeof f.a | null, id: string, body: unknown = handover) {
        const { POST } = await import("@/app/api/courier/[id]/collect/route");
        useSession(fx ? adminSession(fx) : driverSession(f.a));
        const res = await POST(req(`/api/courier/${id}/collect`, { method: "POST", body }), params({ id }));
        return { status: res.status, body: await res.json() };
      }

      beforeEach(() => {
        uploads.length = 0;
        courierEmails.length = 0;
      });

      it("another scope's sheet is 404 to sign or file, and is left as it was", async () => {
        const theirs = await sheetFor(f.b, "710001", "7101");
        const { POST: file } = await import("@/app/api/courier/[id]/file/route");

        expect((await collect(f.a, theirs.id)).status).toBe(404);
        useSession(adminSession(f.a));
        expect((await file(req(`/api/courier/${theirs.id}/file`, { method: "POST" }), params({ id: theirs.id }))).status).toBe(404);

        const after = await db().courierTripSheet.findUniqueOrThrow({ where: { id: theirs.id } });
        expect(after.status).toBe("AWAITING_COLLECTION");
        expect(after.courierDriverName).toBeNull();
        expect(after.driverSignature).toBeNull();
      });

      it("a DRIVER cannot sign for a courier sheet", async () => {
        const mine = await sheetFor(f.a, "710002", "7102");
        expect((await collect(null, mine.id)).status).toBe(403);
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } })).status).toBe("AWAITING_COLLECTION");
      });

      it("refuses a sheet whose invoice cannot be found, re-checked at signing", async () => {
        // AWAITING_COLLECTION when imported, but the PDF is not in the folder now.
        const mine = await sheetFor(f.a, "710003", "7103");
        const res = await collect(f.a, mine.id);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe("NEEDS_ATTENTION");
        const after = await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } });
        expect(after.status).toBe("NEEDS_ATTENTION");
        expect(after.collectedAt).toBeNull();
      });

      it("refuses an incomplete form before touching the sheet", async () => {
        const mine = await sheetFor(f.a, "710004", "7104");
        const res = await collect(f.a, mine.id, { ...handover, checked: false, signature: "" });
        expect(res.status).toBe(400);
        expect(res.body.errors).toContain("The courier driver needs to sign.");
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } })).status).toBe("AWAITING_COLLECTION");
      });

      it("records the sheet's own courier, not one typed over it; a sheet without one takes the typed", async () => {
        const named = await sheetFor(f.a, "710011", "7111");
        await db().courierTripSheet.update({ where: { id: named.id }, data: { courierCompany: "Swift Couriers" } });
        const unnamed = await sheetFor(f.a, "710012", "7112");
        const pdf = await invoicePdf();
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(fakeInvoiceFolderA(original, pdf, ["IV-7111.pdf", "IV-7112.pdf"]));
        try {
          // The form says "The Courier Guy"; the sheet says Swift Couriers.
          expect((await collect(f.a, named.id)).status).toBe(200);
          expect((await collect(f.a, unnamed.id)).status).toBe(200);
        } finally {
          fetchMock.mockImplementation(original);
        }
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: named.id } })).courierCompany).toBe(
          "Swift Couriers"
        );
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: unnamed.id } })).courierCompany).toBe(
          "The Courier Guy"
        );
      });

      it("records the handover and files a stamped copy through the caller's own connection, once", async () => {
        const mine = await sheetFor(f.a, "710005", "7105");
        const pdf = await invoicePdf();
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(fakeInvoiceFolderA(original, pdf, ["IV-7105.pdf"]));
        try {
          const res = await collect(f.a, mine.id);
          expect(res.status).toBe(200);
          expect(res.body.filing).toEqual({ filed: 1, failed: [], complete: true });
          expect(res.body.sheet.status).toBe("COLLECTED");
          // The image never goes back to the browser.
          expect(res.body.sheet.driverSignature).toBeUndefined();
          expect(JSON.stringify(res.body)).not.toContain(SIGNATURE.slice(30));

          const again = await collect(f.a, mine.id);
          expect(again.status).toBe(409);
          expect(again.body.code).toBe("ALREADY_COLLECTED");
        } finally {
          fetchMock.mockImplementation(original);
        }

        // One upload, into A's signed folder under the invoice's own name, A's token only.
        expect(uploads.map((u) => u.url.replace(/^.*\/items\//, ""))).toEqual(["signed-A:/IV-7105.pdf:/content"]);
        expect([...new Set(graphCalls.map((c) => c.token).filter(Boolean))]).toEqual(["access-token-A"]);
        const { extractPageItems } = await import("@/lib/invoice-header");
        // The footer prints its numbers as runs of their own (bold): read the
        // page as one line of text, whitespace collapsed.
        const stamped = (await extractPageItems(uploads[0].body)).flat().map((i) => i.str).join(" ").replace(/\s+/g, " ");
        expect(stamped).toContain("Collected by Sipho K from The Courier Guy");
        expect(stamped).toContain("Courier trip sheet 710005");

        const after = await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id }, include: { invoices: true } });
        expect(after).toMatchObject({
          status: "COLLECTED",
          courierDriverName: "Sipho K",
          courierCompany: "The Courier Guy",
          dispatcherName: "Office A",
          dispatcherUserId: f.a.admin.id,
          filingError: null,
          // Filed: the stamped PDFs are the record, the image is not kept.
          driverSignature: null,
        });
        expect(after.collectedAt).not.toBeNull();
        expect(after.filingCompletedAt).not.toBeNull();
        expect(after.invoices[0]).toMatchObject({ signedFileName: "IV-7105.pdf", signedFileId: "signed-item-1" });

        // B's sheet with the same invoice number is untouched.
        expect(await db().courierTripSheet.count({ where: { tenantId: f.b.tenantId, status: "COLLECTED" } })).toBe(0);

        // Once filed, the customer's email went to A's own contact, carrying
        // the stamped copy and naming the courier and its driver — no link,
        // nothing to confirm: the sheet is complete.
        expect(courierEmails).toHaveLength(1);
        expect(courierEmails[0]).toMatchObject({
          to: "acme-a@example.test",
          invoiceNos: ["7105"],
          courierCompany: "The Courier Guy",
          courierDriverName: "Sipho K",
        });
        expect(courierEmails[0].attachments.map((b) => b.equals(uploads[0].body))).toEqual([true]);
        expect(after.confirmTokenHash).toBeNull();
        expect(after).toMatchObject({ emailStatus: "SENT", emailRecipient: "acme-a@example.test" });
      });

      it("keeps the handover when filing fails, and Retry filing finishes it", async () => {
        const mine = await sheetFor(f.a, "710006", "7106");
        const pdf = await invoicePdf();
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(fakeInvoiceFolderA(original, pdf, ["IV-7106.pdf"], true));
        try {
          const res = await collect(f.a, mine.id);
          expect(res.status).toBe(200);
          expect(res.body.filing.complete).toBe(false);
          const failed = await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } });
          expect(failed.status).toBe("COLLECTED");
          expect(failed.filingError).toContain("Invoice 7106");
          expect(failed.driverSignature).toBe(SIGNATURE);
          expect(failed.filingCompletedAt).toBeNull();
          // The email waits for every copy to be filed.
          expect(courierEmails).toHaveLength(0);
          expect(failed.emailStatus).toBe("NOT_SENT");

          // Another scope cannot retry it.
          const { POST: file } = await import("@/app/api/courier/[id]/file/route");
          useSession(adminSession(f.b));
          expect((await file(req(`/api/courier/${mine.id}/file`, { method: "POST" }), params({ id: mine.id }))).status).toBe(404);

          fetchMock.mockImplementation(fakeInvoiceFolderA(original, pdf, ["IV-7106.pdf"]));
          useSession(adminSession(f.a));
          const retried = await file(req(`/api/courier/${mine.id}/file`, { method: "POST" }), params({ id: mine.id }));
          expect((await retried.json()).filing).toEqual({ filed: 1, failed: [], complete: true });
        } finally {
          fetchMock.mockImplementation(original);
        }
        const done = await db().courierTripSheet.findUniqueOrThrow({ where: { id: mine.id } });
        expect(done).toMatchObject({ filingError: null, driverSignature: null });
        expect(done.filingCompletedAt).not.toBeNull();
        expect(uploads).toHaveLength(1);
        expect(courierEmails.map((e) => e.to)).toEqual(["acme-a@example.test"]);
      });
    });

    // ── The customer's confirmation email ──
    //
    // An older email's link carries no scope and no session — the token is
    // the credential. It must find only its own sheet; the daily job reads
    // every scope and must mail each customer from their own scope's
    // contact; and the office's counts read only their own sheets.
    describe("customer confirmation", () => {
      /** A sheet the courier has signed for and whose copies are all filed. */
      async function collectedSheet(fx: typeof f.a, no: string, customerName = "Acme Trading") {
        return db().courierTripSheet.create({
          data: {
            tenantId: fx.tenantId,
            courierSheetNo: no,
            sheetDate: new Date("2026-10-22"),
            customerName,
            courierCompany: "The Courier Guy",
            courierDriverName: "Sipho K",
            sourceFileName: `cts-${no}-p5.xlsx`,
            importedById: fx.admin.id,
            status: "COLLECTED",
            collectedAt: new Date(),
            filingCompletedAt: new Date(),
            dispatchCompany: `Branch ${fx.tenantId.slice(-4)}`,
            waybills: ["W72"],
            invoices: {
              create: [{ lineNo: 1, invoiceNo: no, invoiceNoNormalized: no, waybillNo: "W72", signedAt: new Date(), signedFileName: `IV-${no}.pdf` }],
            },
          },
        });
      }

      async function notify(fx: typeof f.a | null, id: string, body: unknown = {}) {
        const { POST } = await import("@/app/api/courier/[id]/notify/route");
        useSession(fx ? adminSession(fx) : driverSession(f.a));
        const res = await POST(req(`/api/courier/${id}/notify`, { method: "POST", body }), params({ id }));
        return { status: res.status, body: await res.json() };
      }

      /** A link as emails sent before 2026-11-18 carried it (no new ones are issued). */
      async function oldLink(id: string, expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)) {
        const crypto = await import("crypto");
        const { hashConfirmToken } = await import("@/lib/courier-confirm");
        const token = crypto.randomBytes(32).toString("base64url");
        await db().courierTripSheet.update({ where: { id }, data: { confirmTokenHash: hashConfirmToken(token), confirmTokenExpiresAt: expiresAt } });
        return token;
      }

      beforeEach(() => {
        courierEmails.length = 0;
        courierMail.fail = false;
      });

      it("the email goes to the caller's own customer, names the courier and its driver, and carries no link; another scope's sheet is 404", async () => {
        const a = await collectedSheet(f.a, "720001");
        const b = await collectedSheet(f.b, "720001");

        const sent = await notify(f.a, a.id);
        expect(sent.status).toBe(200);
        expect(sent.body).toMatchObject({ outcome: "sent", recipient: "acme-a@example.test" });
        expect(courierEmails.map((e) => e.to)).toEqual(["acme-a@example.test"]);

        expect(courierEmails[0]).toMatchObject({ courierCompany: "The Courier Guy", courierDriverName: "Sipho K" });
        // Nothing for the customer to press: no link is issued any more.
        const row = await db().courierTripSheet.findUniqueOrThrow({ where: { id: a.id } });
        expect(row).toMatchObject({ confirmTokenHash: null, confirmTokenEnc: null, status: "COLLECTED" });

        expect((await notify(f.a, b.id)).status).toBe(404);
        expect((await notify(null, a.id)).status).toBe(403);
        expect(courierEmails).toHaveLength(1);
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: b.id } })).emailStatus).toBe("NOT_SENT");

        // A second Send does not mail again; Resend (force) does.
        expect((await notify(f.a, a.id)).body.outcome).toBe("already_sent");
        expect((await notify(f.a, a.id, { force: true })).body.outcome).toBe("sent");
        expect(courierEmails.map((e) => e.to)).toEqual(["acme-a@example.test", "acme-a@example.test"]);

        // A sheet a customer confirmed before confirming was retired is completed too: Resend works.
        await db().courierTripSheet.update({ where: { id: a.id }, data: { status: "DELIVERED" } });
        expect((await notify(f.a, a.id, { force: true })).body.outcome).toBe("sent");
      });

      it("each customer of a several-customer sheet is emailed only its own invoices, from the caller's own contacts", async () => {
        const bravo = await db().contact.create({
          data: { tenantId: f.a.tenantId, companyName: "Bravo Co", email: "bravo-a@example.test" },
        });
        try {
          const sheet = await db().courierTripSheet.create({
            data: {
              tenantId: f.a.tenantId,
              courierSheetNo: "720020",
              sheetDate: new Date("2026-10-22"),
              customerName: "Acme Trading + 1 more",
              courierCompany: "The Courier Guy",
              courierDriverName: "Sipho K",
              sourceFileName: "cts-720020-p5.xlsx",
              importedById: f.a.admin.id,
              status: "COLLECTED",
              collectedAt: new Date(),
              filingCompletedAt: new Date(),
              waybills: ["W81", "W82"],
            },
          });
          const [acme, bravoRow] = await Promise.all(
            [
              [1, "Acme Trading", "acme trading"],
              [2, "Bravo Co", "bravo co"],
            ].map(([position, customerName, customerKey]) =>
              db().courierTripSheetCustomer.create({
                data: { tenantId: f.a.tenantId, courierSheetId: sheet.id, position: position as number, customerName: customerName as string, customerKey: customerKey as string },
              })
            )
          );
          const line = (lineNo: number, no: string, customerId: string, waybillNo: string, parcels: number | null) => ({
            tenantId: f.a.tenantId,
            courierSheetId: sheet.id,
            customerId,
            lineNo,
            invoiceNo: no,
            invoiceNoNormalized: no,
            waybillNo,
            parcels,
            signedAt: new Date(),
            signedFileName: `IV-${no}.pdf`,
          });
          await db().courierTripSheetInvoice.createMany({
            data: [line(1, "720021", acme.id, "W81", 1), line(2, "720022", bravoRow.id, "W82", 2), line(3, "720023", bravoRow.id, "W82", null)],
          });

          const sent = await notify(f.a, sheet.id);
          expect(sent.status).toBe(200);
          expect(sent.body.outcome).toBe("sent");
          expect(courierEmails.map((e) => [e.to, e.invoiceNos])).toEqual([
            ["acme-a@example.test", ["720021"]],
            ["bravo-a@example.test", ["720022", "720023"]],
          ]);
          const rows = await db().courierTripSheetCustomer.findMany({ where: { courierSheetId: sheet.id }, orderBy: { position: "asc" } });
          expect(rows.map((r) => [r.emailStatus, r.emailRecipient, r.contactId])).toEqual([
            ["SENT", "acme-a@example.test", f.a.contact.id],
            ["SENT", "bravo-a@example.test", bravo.id],
          ]);
          expect(await db().courierTripSheet.findUniqueOrThrow({ where: { id: sheet.id } })).toMatchObject({ emailStatus: "SENT" });

          // Resend to one customer only; another scope's customer id is 404 here.
          courierEmails.length = 0;
          const one = await notify(f.a, sheet.id, { force: true, customerId: bravoRow.id });
          expect(one.body).toMatchObject({ outcome: "sent", recipient: "bravo-a@example.test" });
          expect(courierEmails.map((e) => e.to)).toEqual(["bravo-a@example.test"]);
          const other = await db().courierTripSheetCustomer.findFirst({ where: { tenantId: f.b.tenantId } });
          if (other) expect((await notify(f.a, sheet.id, { force: true, customerId: other.id })).status).toBe(404);
          expect(courierEmails).toHaveLength(1);

          // A customer already emailed stays SENT when a later send for the
          // sheet finds its contact without an address (saving any contact
          // sends for every customer of a waiting sheet).
          await db().contact.update({ where: { id: bravo.id }, data: { email: null } });
          expect((await notify(f.a, sheet.id)).body.outcome).toBe("already_sent");
          const kept = await db().courierTripSheetCustomer.findMany({ where: { courierSheetId: sheet.id }, orderBy: { position: "asc" } });
          expect(kept.map((r) => [r.emailStatus, r.emailRecipient])).toEqual([
            ["SENT", "acme-a@example.test"],
            ["SENT", "bravo-a@example.test"],
          ]);
          expect(courierEmails).toHaveLength(1);

          // A Resend that names no customer (a tab on the previous bundle)
          // would mail everyone again: refused.
          const unnamed = await notify(f.a, sheet.id, { force: true });
          expect(unnamed.status).toBe(400);
          expect(unnamed.body.outcome).toBe("choose_customer");
          expect(courierEmails).toHaveLength(1);

          // Saving a contact sends only to the customers waiting on one: a
          // customer that FAILED past the daily job's cap is not mailed again.
          await db().courierTripSheetCustomer.update({ where: { id: acme.id }, data: { emailStatus: "NO_EMAIL" } });
          await db().courierTripSheetCustomer.update({ where: { id: bravoRow.id }, data: { emailStatus: "FAILED", emailAttempts: 5 } });
          await db().contact.update({ where: { id: bravo.id }, data: { email: "bravo-a@example.test" } });
          courierEmails.length = 0;
          const { scheduleWaitingCourierEmails } = await import("@/lib/courier-confirm");
          await scheduleWaitingCourierEmails(f.a.tenantId);
          const mine = courierEmails.filter((e) => ["720021", "720022"].includes(e.invoiceNos[0]));
          expect(mine.map((e) => [e.to, e.invoiceNos])).toEqual([["acme-a@example.test", ["720021"]]]);
          expect((await db().courierTripSheetCustomer.findUniqueOrThrow({ where: { id: bravoRow.id } })).emailStatus).toBe("FAILED");
        } finally {
          await db().courierTripSheet.deleteMany({ where: { tenantId: f.a.tenantId, courierSheetNo: "720020" } });
          await db().contact.delete({ where: { id: bravo.id } });
        }
      });

      it("a sheet the previous bundle wrote is taken up once, however many readers arrive at the same moment", async () => {
        const sheet = await collectedSheet(f.a, "720030");
        const { adoptOrphanLines } = await import("@/lib/courier-customers");
        try {
          await Promise.all([1, 2, 3, 4].map(() => adoptOrphanLines(f.a.tenantId, sheet.id)));
          const customers = await db().courierTripSheetCustomer.findMany({ where: { courierSheetId: sheet.id } });
          expect(customers.map((c) => c.customerKey)).toEqual(["acme trading"]);
          expect(await db().courierTripSheetInvoice.count({ where: { courierSheetId: sheet.id, customerId: null } })).toBe(0);
        } finally {
          await db().courierTripSheet.delete({ where: { id: sheet.id } });
        }
      });

      it("a send the previous bundle recorded on the sheet only is not sent again", async () => {
        // Rolled back, the previous bundle emailed the customer and wrote SENT
        // on the sheet; the customer row (this bundle's) still reads NO_EMAIL.
        const sheet = await collectedSheet(f.a, "720031");
        const sentAt = new Date(Date.now() - 60_000);
        await db().courierTripSheet.update({
          where: { id: sheet.id },
          data: { emailStatus: "SENT", emailSentAt: sentAt, emailRecipient: "acme-a@example.test", emailAttempts: 1 },
        });
        const customer = await db().courierTripSheetCustomer.create({
          data: { tenantId: f.a.tenantId, courierSheetId: sheet.id, position: 1, customerName: "Acme Trading", customerKey: "acme trading", emailStatus: "NO_EMAIL" },
        });
        await db().courierTripSheetInvoice.updateMany({ where: { courierSheetId: sheet.id }, data: { customerId: customer.id } });

        const r = await notify(f.a, sheet.id);
        expect(r.body.outcome).toBe("already_sent");
        expect(courierEmails).toHaveLength(0);
        expect(await db().courierTripSheetCustomer.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({
          emailStatus: "SENT",
          emailSentAt: sentAt,
          emailRecipient: "acme-a@example.test",
        });
        // Resend still works.
        expect((await notify(f.a, sheet.id, { force: true })).body.outcome).toBe("sent");
        await db().courierTripSheet.delete({ where: { id: sheet.id } });
        expect(courierEmails).toHaveLength(1);
      });

      it("a link from an older email shows only its own delivery and changes nothing", async () => {
        const a = await collectedSheet(f.a, "720002");
        const b = await collectedSheet(f.b, "720002");
        const [tokenA, tokenB] = [await oldLink(a.id), await oldLink(b.id)];
        // Sending today issues no link and leaves the old one as it was.
        await notify(f.a, a.id);
        await notify(f.b, b.id);
        expect(courierEmails.map((e) => e.to)).toEqual(["acme-a@example.test", "acme-b@example.test"]);

        const { readDelivery } = await import("@/lib/courier-confirm");
        const seen = await readDelivery(tokenA);
        expect(seen.state).toBe("open");
        expect(seen.state === "open" && seen.view).toMatchObject({
          courierSheetNo: "720002",
          invoiceNos: ["720002"],
          courierDriverName: "Sipho K",
          companyName: `Branch ${f.a.tenantId.slice(-4)}`,
        });
        const seenB = await readDelivery(tokenB);
        expect(seenB.state === "open" && seenB.view.companyName).toBe(`Branch ${f.b.tenantId.slice(-4)}`);
        expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("COLLECTED");

        // Made-up or mangled tokens find nothing.
        expect((await readDelivery("A".repeat(43))).state).toBe("not_found");
        expect((await readDelivery("not-a-token")).state).toBe("not_found");
        expect((await readDelivery(tokenB.slice(0, 42) + (tokenB.endsWith("A") ? "B" : "A"))).state).toBe("not_found");

        // Expired: the page says so and shows nothing.
        const expired = await oldLink(a.id, new Date(Date.now() - 1000));
        expect((await readDelivery(expired)).state).toBe("expired");
      });

      it("an email waiting for an address goes when the caller adds one — to the caller's customer only", async () => {
        const a = await collectedSheet(f.a, "720004", "Zulu Traders");
        const b = await collectedSheet(f.b, "720004", "Zulu Traders");
        const waiting = await notify(f.a, a.id);
        expect(waiting.body.outcome).toBe("no_email");
        await db().courierTripSheet.update({ where: { id: b.id }, data: { emailStatus: "NO_EMAIL" } });

        const { POST } = await import("@/app/api/contacts/route");
        useSession(adminSession(f.a));
        const created = await POST(
          req("/api/contacts", { method: "POST", body: { companyName: "Zulu Traders", email: "zulu-a@example.test" } })
        );
        expect(created.status).toBe(201);

        expect(courierEmails.map((e) => [e.to, e.invoiceNos[0]])).toEqual([["zulu-a@example.test", "720004"]]);
        const [afterA, afterB] = await Promise.all([
          db().courierTripSheet.findUniqueOrThrow({ where: { id: a.id } }),
          db().courierTripSheet.findUniqueOrThrow({ where: { id: b.id } }),
        ]);
        expect(afterA).toMatchObject({ emailStatus: "SENT", emailRecipient: "zulu-a@example.test" });
        expect(afterB).toMatchObject({ emailStatus: "NO_EMAIL", contactId: null });
      });

      it("the daily job answers only Vercel's call, and sends no reminders", async () => {
        const { GET } = await import("@/app/api/cron/courier-confirmations/route");
        const call = (auth?: string) => {
          const r = req("/api/cron/courier-confirmations");
          if (auth) r.headers.set("Authorization", auth);
          return GET(r);
        };
        const before = process.env.CRON_SECRET;
        process.env.CRON_SECRET = "test-cron-secret";
        try {
          expect((await call()).status).toBe(401);
          expect((await call("Bearer wrong-secret")).status).toBe(401);
          expect((await call("Bearer test-cron-secret-and-more")).status).toBe(401);

          const a = await collectedSheet(f.a, "720005");
          const b = await collectedSheet(f.b, "720005");
          for (const [fx, s] of [[f.a, a], [f.b, b]] as const) await notify(fx, s.id);
          // Long past the day a reminder used to go.
          const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
          await db().courierTripSheet.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { emailSentAt: fiveDaysAgo } });
          courierEmails.length = 0;

          const res = await call("Bearer test-cron-secret");
          expect(res.status).toBe(200);
          // The reminder email was removed: an unconfirmed sheet is emailed once.
          expect(courierEmails.filter((e) => e.invoiceNos[0] === "720005")).toHaveLength(0);
          const rows = await db().courierTripSheet.findMany({ where: { id: { in: [a.id, b.id] } } });
          expect(rows.every((r) => r.reminderSentAt === null && r.emailStatus === "SENT")).toBe(true);
        } finally {
          if (before === undefined) delete process.env.CRON_SECRET;
          else process.env.CRON_SECRET = before;
        }
      });

      it("the nav badges and the dashboard count only the caller's own open work", async () => {
        const attention = await import("@/app/api/courier/attention/route");
        const sync = await import("@/app/api/sync/route");
        type Poll = { attention: number; badges: { tripSheets: number; courier: number; collections: number; credits: number } };
        const poll = async (fx: typeof f.a) => {
          useSession(adminSession(fx));
          return (await (await sync.GET(req("/api/sync"))).json()) as Poll;
        };
        const [beforeA, beforeB] = [await poll(f.a), await poll(f.b)];

        // In B: a sheet waiting for the courier, a completed one whose email
        // failed (completed — off the badge, on the dashboard), and a live run.
        const waiting = await db().courierTripSheet.create({
          data: {
            tenantId: f.b.tenantId,
            courierSheetNo: "720010",
            sheetDate: new Date("2026-10-22"),
            customerName: "Acme Trading",
            sourceFileName: "cts-720010-p5.xlsx",
            importedById: f.b.admin.id,
            status: "AWAITING_COLLECTION",
          },
        });
        const done = await collectedSheet(f.b, "720008");
        await db().courierTripSheet.update({ where: { id: done.id }, data: { emailStatus: "FAILED", emailError: "550" } });
        const trip = await db().tripSheet.create({
          data: { tenantId: f.b.tenantId, sourceFilename: "badge-run.xlsx", uploadedBy: "test", driverId: f.b.driver.id },
        });
        try {
          const [afterA, afterB] = [await poll(f.a), await poll(f.b)];
          expect(afterA).toMatchObject({ attention: beforeA.attention, badges: beforeA.badges });
          expect(afterB.badges).toEqual({
            ...beforeB.badges,
            courier: beforeB.badges.courier + 1,
            tripSheets: beforeB.badges.tripSheets + 1,
          });
          // Tabs on the previous bundle read `attention` as the Courier badge.
          expect(afterB.attention).toBe(afterB.badges.courier);
          // Each badge is that page's Active tab, in the caller's own scope.
          expect(afterB.badges.tripSheets).toBe(await db().tripSheet.count({ where: { tenantId: f.b.tenantId } }));
          expect(afterB.badges.courier).toBe(
            await db().courierTripSheet.count({ where: { tenantId: f.b.tenantId, status: { in: ["NEEDS_ATTENTION", "AWAITING_COLLECTION"] } } })
          );
          expect(afterA.badges.credits).toBe(
            await db().creditNote.count({ where: { tenantId: f.a.tenantId, status: { in: ["RECEIVED", "NEEDS_REVIEW"] } } })
          );

          // The old badge route answers the same figure.
          useSession(adminSession(f.b));
          expect((await (await attention.GET(req("/api/courier/attention"))).json()).attention).toBe(afterB.badges.courier);

          // The dashboard lists B's failed email in B's card only.
          const { GET } = await import("@/app/api/dashboard/route");
          useSession(adminSession(f.a));
          const dashA = await (await GET(req("/api/dashboard"))).json();
          expect(JSON.stringify(dashA.courier)).not.toContain(done.id);
          expect(JSON.stringify(dashA.courier)).not.toContain(waiting.id);
          useSession(adminSession(f.b));
          const dashB = await (await GET(req("/api/dashboard"))).json();
          expect(dashB.courier.items).toContainEqual(expect.objectContaining({ id: done.id, state: "email_problem" }));
          expect(dashB.courier.awaitingCollection).toBeGreaterThanOrEqual(1);

          useSession(driverSession(f.a));
          expect((await attention.GET(req("/api/courier/attention"))).status).toBe(403);
          const driverPoll = await (await sync.GET(req("/api/sync"))).json();
          expect(driverPoll.attention).toBeUndefined();
          expect(driverPoll.badges).toBeUndefined();
        } finally {
          await db().tripSheet.delete({ where: { id: trip.id } });
          await db().courierTripSheet.delete({ where: { id: waiting.id } });
        }
      });
    });

    it("a workspace holding courier sheets asks before it is purged, then takes them with it", async () => {
      const { POST, DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const created = await (
        await POST(
          req("/api/admin/users", {
            method: "POST",
            body: { name: "Admin K", email: "admin-k@example.test", username: "office.k", password: "office-k-pass1" },
          })
        )
      ).json();
      const tenantId: string = created.scope.tenantId;
      const admin = await db().admin.findUniqueOrThrow({ where: { email: "admin-k@example.test" } });
      await db().courierTripSheet.create({
        data: {
          tenantId,
          courierSheetNo: "900001",
          sheetDate: new Date("2026-10-22"),
          customerName: "Only courier",
          sourceFileName: "cts-900001.xlsx",
          importedById: admin.id,
          invoices: { create: [{ lineNo: 1, invoiceNo: "9001", waybillNo: "W9" }] },
        },
      });

      const asked = await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: admin.id } }));
      expect(asked.status).toBe(409);
      expect((await asked.json()).counts.courierTripSheets).toBe(1);

      const purged = await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: admin.id, deleteScopeData: true } }));
      expect(purged.status).toBe(200);
      expect(await db().courierTripSheet.count({ where: { tenantId } })).toBe(0);
      expect(await db().courierTripSheetInvoice.count({ where: { tenantId } })).toBe(0);
    });
  });

  // ── Collections ──────────────────────────────────────────────────────
  //
  // Collections carry a credit against a customer's account, so a leak here is
  // a leak of another company's returns and of what their customers sent back.
  // The report endpoint is also read across a whole scope on every open, like
  // the dashboard, which makes a scoping bug a standing side channel rather
  // than a one-off.
  describe("collections", () => {
    it("ADMIN 1 sees none of ADMIN 2's collections, despite the identical number", async () => {
      const { GET } = await import("@/app/api/collections/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/collections"))).json();

      const ids = body.collections.map((c: any) => c.id);
      expect(ids).toContain(f.a.collection.id);
      expect(ids).not.toContain(f.b.collection.id);
      expect(body.collections).toHaveLength(1);
      expect(body.counts.total).toBe(1);
    });

    it("the filter bar's page, facets and CSV are the caller's own", async () => {
      const { GET } = await import("@/app/api/collections/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/collections?view=page"))).json();
      expect(body.collections.map((c: any) => c.id)).toEqual([f.a.collection.id]);
      expect(body.total).toBe(1);
      expect(body.facets.drivers.map((d: any) => d.id)).toEqual([f.a.driver.id]);
      // A driver id from another scope narrows to nothing rather than to theirs.
      const theirs = await (await GET(req(`/api/collections?view=page&driver=${f.b.driver.id}`))).json();
      expect(theirs.collections).toHaveLength(0);

      const csv = await (await GET(req("/api/collections?view=page&format=csv"))).text();
      expect(csv.trim().split("\r\n")).toHaveLength(2);
    });

    it("ADMIN 1 fetching ADMIN 2's collection by direct id gets 404", async () => {
      const { GET } = await import("@/app/api/collections/[id]/route");
      useSession(adminSession(f.a));

      const res = await GET(
        req(`/api/collections/${f.b.collection.id}`),
        params({ id: f.b.collection.id })
      );

      // 404, never 403 — a 403 would confirm the row exists somewhere.
      expect(res.status).toBe(404);
    });

    it("ADMIN 1 recording an outcome on ADMIN 2's collection gets 404 and changes nothing", async () => {
      const { PUT } = await import("@/app/api/collections/[id]/route");
      useSession(adminSession(f.a));

      const res = await PUT(
        req(`/api/collections/${f.b.collection.id}`, {
          method: "PUT",
          body: {
            status: "COLLECTED",
            collectedQty: 2,
            signedByName: "Someone Else",
            signatureImage: "data:image/png;base64,iVBORw0KGgo=",
          },
        }),
        params({ id: f.b.collection.id })
      );

      expect(res.status).toBe(404);

      const still = await db().collection.findUnique({
        where: { id: f.b.collection.id },
      });
      expect(still?.status).toBe("PENDING");
      expect(still?.signedByName).toBeNull();
    });

    it("ADMIN 1 editing ADMIN 2's collection gets 404 and changes nothing", async () => {
      const { PATCH } = await import("@/app/api/collections/[id]/route");
      useSession(adminSession(f.a));

      const res = await PATCH(
        req(`/api/collections/${f.b.collection.id}`, {
          method: "PATCH",
          body: { type: "NON_CREDIT_UPLIFT", upliftSubtype: "DOCUMENTS" },
        }),
        params({ id: f.b.collection.id })
      );

      expect(res.status).toBe(404);
      const still = await db().collection.findUnique({
        where: { id: f.b.collection.id },
      });
      expect(still?.type).toBe("CREDIT_RETURN");
    });

    it("a DRIVER cannot reach a collection on another scope's trip", async () => {
      const { GET } = await import("@/app/api/collections/[id]/route");
      useSession(driverSession(f.b));

      const res = await GET(
        req(`/api/collections/${f.a.collection.id}`),
        params({ id: f.a.collection.id })
      );

      expect(res.status).toBe(404);
    });

    it("the database itself rejects a collection pointing at another scope's stop", async () => {
      // The composite foreign key makes this unrepresentable, not merely
      // discouraged — the same guarantee Stop has against a foreign contact.
      await expect(
        db().collection.create({
          data: {
            collectionNo: "COL-CROSS",
            type: "CREDIT_RETURN",
            tripSheetId: f.a.tripSheet.id,
            stopId: f.b.stop.id,
            tenantId: f.a.tenantId,
          },
        })
      ).rejects.toThrow();
    });

    it("the scoped client refuses to stamp a foreign scope onto a collection", async () => {
      const { scopedPrisma } = await import("@/lib/db-scoped");

      await expect(
        scopedPrisma(f.a.tenantId).collection.updateMany({
          where: { id: f.b.collection.id },
          data: { status: "COLLECTED" },
        })
      ).resolves.toMatchObject({ count: 0 });

      const still = await db().collection.findUnique({
        where: { id: f.b.collection.id },
      });
      expect(still?.status).toBe("PENDING");
    });

    it("a deployed collection lands in the uploader's scope and nowhere else", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const form = new FormData();
      form.set(
        "file",
        tripSheetCsvWithCollection(f.a.driver.name, "INV-9100", "COL-9100")
      );
      form.set("action", "deploy");
      // The invoice folder listing is stubbed empty, so the missing-invoice
      // gate would block this — skipping the invoice is the dispatcher's own
      // documented way past it.
      form.set("skipInvoices", JSON.stringify([]));

      const res = await POST(formReq("/api/trip-sheet", form));
      // Either it deployed, or it was correctly blocked for the missing PDF.
      // Both outcomes must leave scope B untouched, which is what is asserted.
      expect([200, 409]).toContain(res.status);

      const inB = await db().collection.findMany({
        where: { tenantId: f.b.tenantId, collectionNo: "COL-9100" },
      });
      expect(inB).toHaveLength(0);

      const inA = await db().collection.findMany({
        where: { tenantId: f.a.tenantId, collectionNo: "COL-9100" },
      });
      for (const c of inA) expect(c.tenantId).toBe(f.a.tenantId);

      // The invoice it is credited against is anchored in the registry — as a
      // stub, since the (stubbed) folder holds no PDF — in A's scope only.
      if (res.status === 200) {
        const anchor = await db().invoice.findFirst({
          where: { tenantId: f.a.tenantId, invoiceNoNormalized: "9100" },
        });
        expect(anchor).toMatchObject({ isStub: true, pdfFilename: null, customerName: "Acme Trading" });
        expect(inA[0]?.invoiceId).toBe(anchor!.id);
        expect(
          await db().invoice.count({ where: { tenantId: f.b.tenantId, invoiceNoNormalized: "9100" } })
        ).toBe(0);
      }

      // Clean up so later counts stay predictable.
      await db().collection.deleteMany({ where: { collectionNo: "COL-9100" } });
      await db().tripSheet.deleteMany({
        where: { tenantId: f.a.tenantId, sourceFilename: "run.csv" },
      });
    });

    it("the change-feed cursor counts only the caller's own collections", async () => {
      const { buildSyncCursor } = await import("@/lib/sync-cursor");

      const a = await buildSyncCursor(f.a.tenantId);
      const b = await buildSyncCursor(f.b.tenantId);

      expect(a.collections).toBe(1);
      expect(b.collections).toBe(1);
      // /api/sync is polled continuously, so a cursor that moved when ANOTHER
      // scope wrote would be a permanent, low-bandwidth side channel.
      expect(a.cursor).not.toBe(b.cursor);
    });

    it("the Invoices tab's topic does not move when another scope's invoices do", async () => {
      const { buildInvoicesTopic } = await import("@/lib/sync-cursor");
      const before = await buildInvoicesTopic(f.a.tenantId);
      const file = await db().invoiceFolderFile.create({
        data: { tenantId: f.b.tenantId, itemId: "topic-b-1", parentId: "folder-B", filename: "IV-7301.pdf", nameKey: "iv-7301.pdf", modifiedAt: new Date() },
      });
      const invoice = await db().invoice.create({ data: { tenantId: f.b.tenantId, invoiceNo: "IV-7301", invoiceNoNormalized: "7301" } });
      try {
        // Polled every 30 s while the tab is open: a stamp that moved with
        // ANOTHER scope's folder would say when it receives invoices.
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).toBe(before.stamp);
        const own = await db().invoice.create({ data: { tenantId: f.a.tenantId, invoiceNo: "IV-7302", invoiceNoNormalized: "7302" } });
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).not.toBe(before.stamp);
        await db().invoice.delete({ where: { id: own.id } });
      } finally {
        await db().invoiceFolderFile.delete({ where: { id: file.id } });
        await db().invoice.delete({ where: { id: invoice.id } });
      }
    });

    it("the Invoices topic counts the folder index only once it is ready, and only the folders the tab shows", async () => {
      const { buildInvoicesTopic } = await import("@/lib/sync-cursor");
      const account = await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId, provider: "onedrive" } });
      const folder = account.invoiceFolderItemId!;
      const kept = {
        invoiceIndexFolderId: account.invoiceIndexFolderId,
        invoiceSignedFolderId: account.invoiceSignedFolderId,
        invoiceIndexReadyAt: account.invoiceIndexReadyAt,
      };
      const row = (itemId: string, parentId: string) =>
        db().invoiceFolderFile.create({
          data: { tenantId: f.a.tenantId, itemId, parentId, filename: `${itemId}.pdf`, nameKey: `${itemId}.pdf`, modifiedAt: new Date() },
        });
      try {
        // First pass under way: its pages reload nothing (the tab lists the folder itself).
        await db().cloudAccount.update({
          where: { id: account.id },
          data: { invoiceIndexFolderId: folder, invoiceSignedFolderId: "topic-signed", invoiceIndexReadyAt: null },
        });
        const building = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        await row("topic-p1", folder);
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).toBe(building);

        // Complete: the tab switches to the index, once.
        await db().cloudAccount.update({ where: { id: account.id }, data: { invoiceIndexReadyAt: new Date() } });
        const done = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        expect(done).not.toBe(building);

        // A PDF in a subfolder the tab does not show moves nothing; signed/ does.
        await row("topic-p2", "topic-processed");
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).toBe(done);
        await row("topic-p3", "topic-signed");
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).not.toBe(done);
      } finally {
        await db().invoiceFolderFile.deleteMany({ where: { itemId: { in: ["topic-p1", "topic-p2", "topic-p3"] } } });
        await db().cloudAccount.update({ where: { id: account.id }, data: kept });
      }
    });

    it("the Invoices topic ignores housekeeping writes, and moves when what the list shows does", async () => {
      const { buildInvoicesTopic } = await import("@/lib/sync-cursor");
      const inv = await db().invoice.create({
        data: { tenantId: f.a.tenantId, invoiceNo: "IV-7303", invoiceNoNormalized: "7303", pdfFilename: "IV-7303.pdf" },
      });
      try {
        const before = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        // A header read claiming the invoice changes nothing on screen.
        await db().invoice.update({ where: { id: inv.id }, data: { headerAttempts: { increment: 1 } } });
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).toBe(before);
        // The read landing does.
        await db().invoice.update({ where: { id: inv.id }, data: { invoiceDate: new Date("2026-11-02"), headerSource: "TEXT" } });
        const read = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        expect(read).not.toBe(before);
        // A hand correction changes a value without changing a count.
        await db().invoice.update({ where: { id: inv.id }, data: { headerSource: "MANUAL" } });
        const corrected = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        expect(corrected).not.toBe(read);
        await new Promise((r) => setTimeout(r, 5));
        await db().invoice.update({ where: { id: inv.id }, data: { invoiceDate: new Date("2026-11-03") } });
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).not.toBe(corrected);
      } finally {
        await db().invoice.delete({ where: { id: inv.id } });
      }
    });

    it("the Invoices topic moves when a shown value changes without any count changing", async () => {
      const { buildInvoicesTopic } = await import("@/lib/sync-cursor");
      const inv = await db().invoice.create({
        data: { tenantId: f.a.tenantId, invoiceNo: "IV-7305", invoiceNoNormalized: "7305", pdfFilename: "IV-7305.pdf", headerSource: "TEXT", customerName: "FIRST NAME" },
      });
      const sheet = await db().courierTripSheet.create({
        data: {
          tenantId: f.a.tenantId,
          courierSheetNo: "TOPIC-1",
          sheetDate: new Date("2026-11-03"),
          customerName: "TAB MOTORS",
          status: "AWAITING_COLLECTION",
          sourceFileName: "cts-topic-1.xlsx",
          importedById: f.a.admin.id,
        },
      });
      try {
        const before = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        // A later trip sheet renames the customer of an invoice already read.
        await new Promise((r) => setTimeout(r, 5));
        await db().invoice.update({ where: { id: inv.id }, data: { customerName: "SECOND NAME" } });
        const renamed = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        expect(renamed).not.toBe(before);
        // A courier sheet takes the invoice: its row gains the Courier chip.
        await db().courierTripSheetInvoice.create({
          data: { tenantId: f.a.tenantId, courierSheetId: sheet.id, lineNo: 1, invoiceNo: "IV-7305", invoiceNoNormalized: "7305", waybillNo: "WB-TOPIC" },
        });
        const couriered = (await buildInvoicesTopic(f.a.tenantId)).stamp;
        expect(couriered).not.toBe(renamed);
        // The courier signs: the chip's status changes, no count does.
        await db().courierTripSheet.update({ where: { id: sheet.id }, data: { status: "COLLECTED" } });
        expect((await buildInvoicesTopic(f.a.tenantId)).stamp).not.toBe(couriered);
      } finally {
        await db().courierTripSheet.delete({ where: { id: sheet.id } });
        await db().invoice.delete({ where: { id: inv.id } });
      }
    });

    it("header reads past their deadline claim nothing, so no attempt is spent", async () => {
      const { fillInvoiceHeaders } = await import("@/lib/invoice-registry");
      const inv = await db().invoice.create({
        data: { tenantId: f.a.tenantId, invoiceNo: "IV-7304", invoiceNoNormalized: "7304", pdfFilename: "IV-7304.pdf" },
      });
      try {
        await fillInvoiceHeaders(f.a.tenantId, { ids: [inv.id], deadline: Date.now() - 1 });
        expect((await db().invoice.findUniqueOrThrow({ where: { id: inv.id } })).headerAttempts).toBe(0);
      } finally {
        await db().invoice.delete({ where: { id: inv.id } });
      }
    });

    it("a driver's cursor covers only their own trip's collections", async () => {
      const { buildSyncCursor } = await import("@/lib/sync-cursor");

      const own = await buildSyncCursor(f.a.tenantId, { driverId: f.a.driver.id });
      expect(own.collections).toBe(1);

      // Scope A's driver id, asked for inside scope B: the scoped client sees
      // no such driver's work at all.
      const foreign = await buildSyncCursor(f.b.tenantId, { driverId: f.a.driver.id });
      expect(foreign.collections).toBe(0);
    });

    it("collection documents resolve against the caller's own collections folder", async () => {
      const { listCollectionDocuments } = await import("@/lib/collections");

      await listCollectionDocuments(f.a.tenantId);

      const urls = graphCalls.map((c) => c.url).join(" ");
      expect(urls).toContain("collections-folder-A");
      expect(urls).not.toContain("collections-folder-B");
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });

    it("serving a document by filename cannot reach another scope's folder", async () => {
      const { GET } = await import("@/app/api/collections/document/[name]/route");
      useSession(adminSession(f.a));

      // B's filename, requested by A. The filename is caller-supplied and the
      // route takes it verbatim, so what stops it crossing a boundary is not the
      // name — it is that the name is only ever resolved against the CALLER's
      // own folder, with the caller's own token.
      const name = "COL-500-B.pdf";
      await GET(req(`/api/collections/document/${name}`), params({ name }));

      const urls = graphCalls.map((c) => c.url).join(" ");

      // That is the whole claim, and it is asserted on the address rather than
      // on the response status: the suite's fetch stub answers 200 to every URL,
      // so a status assertion here would be testing the stub. Against real Graph
      // the lookup below 404s and the route returns 404.
      expect(urls).toContain("collections-folder-A");
      expect(urls).not.toContain("collections-folder-B");
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });

    it("a signed document is read from the caller's own Signed folder", async () => {
      const { GET } = await import("@/app/api/collections/document/[name]/route");
      useSession(adminSession(f.b));

      const name = "COL-500-A_COLLECTED.pdf";
      await GET(
        req(`/api/collections/document/${name}?signed=true`),
        params({ name })
      );

      const urls = graphCalls.map((c) => c.url).join(" ");
      expect(urls).toContain("collections-folder-B");
      expect(urls).not.toContain("collections-folder-A");
      expect(graphCalls.every((c) => c.token === "access-token-B")).toBe(true);
    });

    it("a DRIVER cannot read the scope-wide collections report", async () => {
      const { GET } = await import("@/app/api/collections/route");
      useSession(driverSession(f.a));

      const res = await GET(req("/api/collections"));
      expect(res.status).toBe(403);
    });
  });

  // ── Backups ──────────────────────────────────────────────────────────
  describe("backups", () => {
    // Backups no longer read trip sheets from the database — they archive the
    // source files sitting in the trip-sheet `processed/` folder. Isolation
    // therefore comes from that folder resolving per scope: each ADMIN has their
    // own OneDrive connection and their own configured path.

    it("listing backupable trip sheets reads the caller's own folder", async () => {
      const { getBackupableTripSheets } = await import("@/lib/backup");

      await getBackupableTripSheets(f.a.tenantId);

      const urls = graphCalls.map((c) => c.url).join(" ");
      expect(urls).toContain("folder-item-A");
      expect(urls).not.toContain("folder-item-B");
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });

    it("listing backupable invoices reads the caller's own invoice folder", async () => {
      const { getBackupableInvoices } = await import("@/lib/backup");

      await getBackupableInvoices(f.b.tenantId);

      const urls = graphCalls.map((c) => c.url).join(" ");
      expect(urls).toContain("invoice-folder-B");
      expect(urls).not.toContain("invoice-folder-A");
      expect(graphCalls.every((c) => c.token === "access-token-B")).toBe(true);
    });

    it("a purge acts only through the caller's own OneDrive connection", async () => {
      const { purgeBackedUpTripSheets } = await import("@/lib/backup");

      // Naming a file that lives in another ADMIN's processed/ folder resolves
      // against THIS scope's drive with THIS scope's token, so it matches
      // nothing and no delete is ever issued.
      //
      // `deleted` counts 1 because the purge is deliberately idempotent —
      // "already gone" is treated as success. The isolation guarantee is not the
      // count, it's that no request ever reached B's drive, so assert that.
      const result = await purgeBackedUpTripSheets(f.a.tenantId, [
        "route-b.csv",
      ]);

      expect(result.failed).toHaveLength(0);
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
      expect(graphCalls.map((c) => c.url).join(" ")).not.toContain("folder-item-B");
      // No DELETE was issued at all — nothing was found to delete.
      expect(graphCalls.some((c) => c.url.includes("/items/") && c.token === "access-token-B")).toBe(false);
    });

    it("a backup summary for one scope never reaches the other's drive", async () => {
      const { getBackupSummary } = await import("@/lib/backup");

      await getBackupSummary(f.a.tenantId);

      const urls = graphCalls.map((c) => c.url).join(" ");
      expect(urls).not.toContain("folder-item-B");
      expect(urls).not.toContain("invoice-folder-B");
      expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });
  });

  // ── SUPER_ADMIN scope switching ──────────────────────────────────────
  describe("SUPER_ADMIN scope switching", () => {
    it("in its own scope, sees none of A's or B's data", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(superAdminSession(f));

      const body = await (await GET(req("/api/trip-sheet"))).json();
      expect(body.tripSheets).toHaveLength(0);
    });

    it("while viewing scope B, sees exactly B's data and none of A's", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(superAdminSession(f, f.b.tenantId));

      const body = await (await GET(req("/api/trip-sheet"))).json();
      const ids = body.tripSheets.map((t: any) => t.id);

      expect(ids).toEqual([f.b.tripSheet.id]);
      expect(ids).not.toContain(f.a.tripSheet.id);
    });

    it("while viewing scope B, uses B's OneDrive token — not its own, not A's", async () => {
      const { GET } = await import("@/app/api/cloud/onedrive/route");
      useSession(superAdminSession(f, f.b.tenantId));

      const body = await (await GET(req("/api/cloud/onedrive"))).json();
      expect(body.account.accountEmail).toBe("onedrive-b@example.test");
    });

    it("lists every scope with its owning ADMIN", async () => {
      const { GET } = await import("@/app/api/admin/scopes/route");
      useSession(superAdminSession(f));

      const body = await (await GET(req("/api/admin/scopes"))).json();
      const slugs = body.scopes.map((s: any) => s.slug).sort();

      expect(slugs).toEqual(["root", "scope-a", "scope-b"]);
      expect(body.isViewingOtherScope).toBe(false);
    });

    it("an ADMIN cannot list scopes", async () => {
      const { GET } = await import("@/app/api/admin/scopes/route");
      useSession(adminSession(f.a));

      const res = await GET(req("/api/admin/scopes"));
      expect(res.status).toBe(403);
    });

    it("an ADMIN cannot switch scope", async () => {
      const { POST } = await import("@/app/api/admin/scopes/route");
      useSession(adminSession(f.a));

      const res = await POST(
        req("/api/admin/scopes", {
          method: "POST",
          body: { tenantId: f.b.tenantId },
        })
      );
      expect(res.status).toBe(403);
    });

    it("a viewTenantId forged onto an ADMIN session is ignored outright", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      // Even if an attacker somehow minted a signed cookie carrying
      // viewTenantId, the field is only read for super_admin sessions.
      useSession(tamperedAdminSession(f.a, f.b.tenantId));

      const body = await (await GET(req("/api/trip-sheet"))).json();
      const ids = body.tripSheets.map((t: any) => t.id);

      expect(ids).toEqual([f.a.tripSheet.id]);
      expect(ids).not.toContain(f.b.tripSheet.id);
    });

    it("switching to a non-existent scope is 404", async () => {
      const { POST } = await import("@/app/api/admin/scopes/route");
      useSession(superAdminSession(f));

      const res = await POST(
        req("/api/admin/scopes", {
          method: "POST",
          body: { tenantId: "does-not-exist" },
        })
      );
      expect(res.status).toBe(404);
    });

    it("the switch is audit-logged against the SUPER_ADMIN's own scope", async () => {
      const { POST } = await import("@/app/api/admin/scopes/route");
      useSession(superAdminSession(f));

      await POST(
        req("/api/admin/scopes", {
          method: "POST",
          body: { tenantId: f.b.tenantId },
        })
      );

      const entry = await db().auditLog.findFirst({
        where: { action: "SCOPE_SWITCH", entityId: f.b.tenantId },
        orderBy: { createdAt: "desc" },
      });
      expect(entry).not.toBeNull();
      expect(entry?.tenantId).toBe(f.superAdmin.tenantId);
    });
  });

  // ── One sign-in for every role ───────────────────────────────────────
  //
  // There is no tenant selector on the login form: the username alone picks the
  // account, and the account's own row supplies the role and the scope. So a
  // username must be unique across every role and every scope — enforced by the
  // LoginName primary key — and nothing the client sends may influence scope.
  describe("username + password sign-in", () => {
    it("resolves each role to its own account, role and scope", async () => {
      const { login } = await import("@/lib/accounts");

      const sup = await login(CREDENTIALS.superAdmin.username, CREDENTIALS.superAdmin.password);
      const adminA = await login(CREDENTIALS.admin("A").username, CREDENTIALS.admin("A").password);
      const driverB = await login(CREDENTIALS.driver("B").username, CREDENTIALS.driver("B").password);

      expect(sup.success && sup.account).toMatchObject({
        id: f.superAdmin.id,
        role: "super_admin",
        tenantId: f.superAdmin.tenantId,
      });
      expect(adminA.success && adminA.account).toMatchObject({
        id: f.a.admin.id,
        role: "admin",
        tenantId: f.a.tenantId,
      });
      // Both scopes employ a "Jane Delivery"; the username alone tells them apart.
      expect(driverB.success && driverB.account).toMatchObject({
        id: f.b.driver.id,
        role: "driver",
        tenantId: f.b.tenantId,
      });
    });

    it("treats usernames case-insensitively and ignores surrounding spaces", async () => {
      const { login } = await import("@/lib/accounts");

      const result = await login("  JANE.A ", CREDENTIALS.driver("A").password);
      expect(result.success && result.account.id).toBe(f.a.driver.id);
    });

    it("gives one generic error for a wrong password and an unknown username", async () => {
      const { login, LOGIN_FAILED } = await import("@/lib/accounts");

      const wrongPassword = await login(CREDENTIALS.admin("A").username, "not-the-password1");
      const unknownUser = await login("nobody.here", CREDENTIALS.admin("A").password);
      // Another scope's password against this scope's username.
      const crossed = await login(CREDENTIALS.driver("A").username, CREDENTIALS.driver("B").password);

      for (const r of [wrongPassword, unknownUser, crossed]) {
        expect(r.success).toBe(false);
        expect(!r.success && r.error).toBe(LOGIN_FAILED);
      }
      expect(LOGIN_FAILED).toBe("Incorrect username or password");
    });

    it("a driver created before usernames existed cannot sign in until given credentials", async () => {
      const { login, listDrivers, updateDriver } = await import("@/lib/accounts");

      // As the migration leaves them: a PIN hash, no password, no username.
      const legacy = await db().driver.create({
        data: { name: "Legacy Larry", pinHash: "salt:hash", tenantId: f.a.tenantId },
      });

      const listed = (await listDrivers(f.a.tenantId)).find((d) => d.id === legacy.id);
      expect(listed).toMatchObject({ username: null, canSignIn: false });

      // A password alone would leave a half-set account, so it is refused.
      const half = await updateDriver(f.a.tenantId, legacy.id, { password: "larry-pass-1" });
      expect(half.success).toBe(false);

      const set = await updateDriver(f.a.tenantId, legacy.id, {
        username: "larry.legacy",
        password: "larry-pass-1",
      });
      expect(set.success).toBe(true);

      const result = await login("larry.legacy", "larry-pass-1");
      expect(result.success && result.account).toMatchObject({
        id: legacy.id,
        role: "driver",
        tenantId: f.a.tenantId,
      });

      await db().driver.delete({ where: { id: legacy.id } });
    });

    it("the database refuses a username already used by any role in any scope", async () => {
      // Scope B's driver trying to take scope A's ADMIN username, bypassing the
      // application entirely. The primary key alone must stop it.
      await expect(
        db().loginName.create({
          data: { username: CREDENTIALS.admin("A").username, driverId: f.b.driver.id },
        })
      ).rejects.toMatchObject({ code: "P2002" });
    });

    it("the database refuses a username that is not lowercase and well-formed", async () => {
      const legacy = await db().driver.create({
        data: { name: "Case Carla", tenantId: f.b.tenantId },
      });

      // "Office.A" would otherwise sit beside "office.a" as a second account.
      await expect(
        db().loginName.create({ data: { username: "Office.A", driverId: legacy.id } })
      ).rejects.toThrow();
      await expect(
        db().loginName.create({ data: { username: "has space", driverId: legacy.id } })
      ).rejects.toThrow();

      await db().driver.delete({ where: { id: legacy.id } });
    });

    it("an ADMIN cannot create a driver with a username taken in another scope, in any case", async () => {
      const { POST } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.b));

      for (const taken of [CREDENTIALS.admin("A").username, "JANE.A", " Jane.A "]) {
        const res = await POST(
          req("/api/drivers", {
            method: "POST",
            body: { name: `New ${taken}`, username: taken, password: "fresh-pass-1" },
          })
        );
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("Username already taken");
      }

      // ...and the refusal reveals nothing about whose name it is.
      const created = await db().driver.findMany({
        where: { tenantId: f.b.tenantId, name: { startsWith: "New " } },
      });
      expect(created).toHaveLength(0);
    });

    it("a driver an ADMIN creates lands in the ADMIN's scope, whatever the body says", async () => {
      const { POST } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const res = await POST(
        req("/api/drivers", {
          method: "POST",
          body: {
            name: "Scoped Sam",
            username: "scoped.sam",
            password: "scoped-pass-1",
            tenantId: f.b.tenantId,
          },
        })
      );
      expect(res.status).toBe(200);

      const row = await db().driver.findFirst({ where: { name: "Scoped Sam" } });
      expect(row?.tenantId).toBe(f.a.tenantId);

      await db().driver.delete({ where: { id: row!.id } });
    });

    it("rejects weak passwords and malformed usernames on create", async () => {
      const { POST } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      for (const body of [
        { name: "Weak One", username: "weak.one", password: "short1" },
        { name: "Weak Two", username: "weak.two", password: "lettersonly" },
        { name: "Weak Three", username: "weak.three", password: "12345678" },
        { name: "Bad Name", username: "no", password: "fine-pass-1" },
        { name: "Bad Name", username: "has-dash", password: "fine-pass-1" },
      ]) {
        const res = await POST(req("/api/drivers", { method: "POST", body }));
        expect(res.status).toBe(400);
      }
    });

    it("an ADMIN cannot reset another scope's driver's password", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const before = await db().driver.findUnique({ where: { id: f.b.driver.id } });

      const res = await PUT(
        req("/api/drivers", {
          method: "PUT",
          body: { id: f.b.driver.id, password: "hijack-pass-1", username: "hijacked" },
        })
      );
      expect(res.status).toBe(404);

      const after = await db().driver.findUnique({
        where: { id: f.b.driver.id },
        include: { login: true },
      });
      expect(after?.passwordHash).toBe(before?.passwordHash);
      expect(after?.login?.username).toBe(CREDENTIALS.driver("B").username);
    });

    it("resetting a driver's password signs them out and replaces the old one", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      const { login } = await import("@/lib/accounts");
      const { startSession } = await import("@/lib/session");
      useSession(adminSession(f.a));

      const phone = await startSession({ id: f.a.driver.id, role: "driver" });
      expect(phone.ok).toBe(true);

      const res = await PUT(
        req("/api/drivers", {
          method: "PUT",
          body: { id: f.a.driver.id, password: "rotated-pass-1" },
        })
      );
      expect(res.status).toBe(200);

      const row = await db().driver.findUnique({ where: { id: f.a.driver.id } });
      expect(row?.sessionToken).toBeNull();
      const sessions = await db().userSession.findMany({ where: { driverId: f.a.driver.id } });
      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions.every((s) => s.revokedReason === "password_reset" && s.revokedAt)).toBe(true);
      expect((await login(CREDENTIALS.driver("A").username, CREDENTIALS.driver("A").password)).success).toBe(false);
      expect((await login(CREDENTIALS.driver("A").username, "rotated-pass-1")).success).toBe(true);

      // Restore for the rest of the suite.
      await PUT(
        req("/api/drivers", {
          method: "PUT",
          body: { id: f.a.driver.id, password: CREDENTIALS.driver("A").password },
        })
      );
    });

    it("the availability check is for account creators only, and reveals only existence", async () => {
      const { GET } = await import("@/app/api/auth/username-available/route");

      useSession(driverSession(f.a));
      expect((await GET(req("/api/auth/username-available?username=office.b"))).status).toBe(403);

      useSession(adminSession(f.a));
      const taken = await (await GET(req("/api/auth/username-available?username=Office.B"))).json();
      expect(taken).toEqual({ username: "office.b", available: false, error: "Username already taken" });

      const free = await (await GET(req("/api/auth/username-available?username=nobody.here"))).json();
      expect(free).toEqual({ username: "nobody.here", available: true });
    });

    it("the Drivers page lists only this scope's drivers, with their usernames", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));

      const body = await (await GET(req("/api/drivers"))).json();

      expect(body.drivers.map((d: any) => d.id)).toEqual([f.a.driver.id]);
      expect(body.drivers[0]).toMatchObject({
        username: CREDENTIALS.driver("A").username,
        canSignIn: true,
      });
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(CREDENTIALS.driver("B").username);
      expect(serialized).not.toContain("passwordHash");
      // The retired per-company sign-in link is gone.
      expect(body.signInLink).toBeUndefined();
    });

    it("the login route answers with the role's landing page", async () => {
      const { POST } = await import("@/app/api/auth/login/route");

      const cases: [{ username: string; password: string }, string, string][] = [
        [CREDENTIALS.superAdmin, "super_admin", "/users"],
        [CREDENTIALS.admin("A"), "admin", "/dashboard"],
        [CREDENTIALS.driver("A"), "driver", "/run"],
      ];
      for (const [creds, role, redirectTo] of cases) {
        const res = await POST(req("/api/auth/login", { method: "POST", body: creds }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ role, redirectTo });
      }
    });

    it("locks a username out after repeated failures, whether or not it exists", async () => {
      const { POST } = await import("@/app/api/auth/login/route");
      const { clearAttempts } = await import("@/lib/rate-limit");

      for (const username of ["office.b", "no.such.user"]) {
        const statuses: number[] = [];
        for (let i = 0; i < 6; i++) {
          const res = await POST(
            req("/api/auth/login", { method: "POST", body: { username, password: "wrong-pass-1" } })
          );
          statuses.push(res.status);
        }
        expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
        expect(statuses[5]).toBe(429);
        await clearAttempts(username, "auth:user");
      }
      await clearAttempts("127.0.0.1", "auth");
    });
  });

  // ── A driver sees only their own run ─────────────────────────────────
  //
  // The scoped client keeps a driver inside their company, but a company has
  // many drivers. Routes that take a filename or a stop id directly must also
  // check the thing is on THIS driver's trip sheet.
  describe("a DRIVER is confined to their own run within the scope", () => {
    let colleague: { driverId: string; tripSheetId: string; stopId: string };

    beforeAll(async () => {
      const driver = await db().driver.create({
        data: { name: "Colleague Cole", tenantId: f.a.tenantId },
      });
      const tripSheet = await db().tripSheet.create({
        data: {
          sourceFilename: "colleague.csv",
          uploadedBy: f.a.admin.id,
          driverId: driver.id,
          tenantId: f.a.tenantId,
        },
      });
      const stop = await db().stop.create({
        data: {
          stopNumber: 1,
          invoiceNumber: "INV-7007",
          invoiceFile: "INV-7007.pdf",
          customerName: "Colleague Customer",
          address: "Elsewhere",
          tripSheetId: tripSheet.id,
          tenantId: f.a.tenantId,
        },
      });
      await db().collection.create({
        data: {
          collectionNo: "COL-7007",
          type: "CREDIT_RETURN",
          sourceFilePath: "COL-7007.pdf",
          tripSheetId: tripSheet.id,
          stopId: stop.id,
          tenantId: f.a.tenantId,
        },
      });
      colleague = { driverId: driver.id, tripSheetId: tripSheet.id, stopId: stop.id };
    });

    afterAll(async () => {
      await db().tripSheet.delete({ where: { id: colleague.tripSheetId } });
      await db().driver.delete({ where: { id: colleague.driverId } });
    });

    it("cannot open a colleague's invoice by typing its filename", async () => {
      const { GET } = await import("@/app/api/invoices/[id]/route");
      useSession(driverSession(f.a));

      for (const url of ["/api/invoices/INV-7007.pdf", "/api/invoices/INV-7007.pdf?signed=true"]) {
        const res = await GET(req(url), params({ id: "INV-7007.pdf" }));
        expect(res.status).toBe(404);
      }
      // Refused before any storage was touched.
      expect(graphCalls).toHaveLength(0);
    });

    it("cannot sign a colleague's invoice, with or without one of their own stop ids", async () => {
      const { PUT } = await import("@/app/api/invoices/[id]/route");
      useSession(driverSession(f.a));

      for (const body of [
        { signatureImage: "data:image/png;base64,AAAA" },
        { signatureImage: "data:image/png;base64,AAAA", stopId: f.a.stop.id },
        { signatureImage: "data:image/png;base64,AAAA", stopId: colleague.stopId },
      ]) {
        const res = await PUT(
          req("/api/invoices/INV-7007.pdf", { method: "PUT", body }),
          params({ id: "INV-7007.pdf" })
        );
        expect(res.status).toBe(404);
      }
      const stop = await db().stop.findUnique({ where: { id: colleague.stopId } });
      expect(stop?.status).not.toBe("SIGNED");
    });

    it("cannot trigger a confirmation email for a colleague's delivery", async () => {
      const { POST } = await import("@/app/api/invoices/[id]/notify/route");
      useSession(driverSession(f.a));

      const res = await POST(
        req(`/api/invoices/${colleague.stopId}/notify`, { method: "POST", body: {} }),
        params({ id: colleague.stopId })
      );
      expect(res.status).toBe(404);
      expect(sentEmails).toHaveLength(0);
    });

    it("cannot open a colleague's collection document", async () => {
      const { GET } = await import("@/app/api/collections/document/[name]/route");
      useSession(driverSession(f.a));

      const res = await GET(
        req("/api/collections/document/COL-7007.pdf"),
        params({ name: "COL-7007.pdf" })
      );
      expect(res.status).toBe(404);
      expect(graphCalls).toHaveLength(0);
    });

    it("the office can still open the same invoice", async () => {
      const { GET } = await import("@/app/api/invoices/[id]/route");
      useSession(adminSession(f.a));

      await GET(req("/api/invoices/INV-7007.pdf"), params({ id: "INV-7007.pdf" }));
      // It went to storage (the stubbed Graph) rather than being refused.
      expect(graphCalls.length).toBeGreaterThan(0);
    });
  });

  // ── Admin deactivation ───────────────────────────────────────────────
  describe("admin deactivation", () => {
    it("a deactivated ADMIN cannot log in", async () => {
      const { login } = await import("@/lib/accounts");

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: false },
      });

      const result = await login(CREDENTIALS.admin("B").username, CREDENTIALS.admin("B").password);
      expect(result.success).toBe(false);
      expect(!result.success && result.error).toMatch(/deactivated/i);

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: true },
      });
    });

    it("their drivers can still sign in — deactivating an office account does not strand drivers", async () => {
      const { login } = await import("@/lib/accounts");

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: false },
      });

      const result = await login(CREDENTIALS.driver("B").username, CREDENTIALS.driver("B").password);
      expect(result.success && result.account.tenantId).toBe(f.b.tenantId);

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: true },
      });
    });

    it("a wrong password on a deactivated account still says only incorrect credentials", async () => {
      const { login, LOGIN_FAILED } = await import("@/lib/accounts");

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: false },
      });

      // Checked after the password, so the deactivation message cannot be used
      // to discover which usernames exist.
      const result = await login(CREDENTIALS.admin("B").username, "wrong-password1");
      expect(!result.success && result.error).toBe(LOGIN_FAILED);

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: true },
      });
    });

    it("SUPER_ADMIN can deactivate and reactivate an ADMIN", async () => {
      const { PUT } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const off = await PUT(
        req("/api/admin/users", {
          method: "PUT",
          body: { id: f.b.admin.id, active: false },
        })
      );
      expect(off.status).toBe(200);
      expect(
        (await db().admin.findUnique({ where: { id: f.b.admin.id } }))?.active
      ).toBe(false);

      const on = await PUT(
        req("/api/admin/users", {
          method: "PUT",
          body: { id: f.b.admin.id, active: true },
        })
      );
      expect(on.status).toBe(200);
      expect(
        (await db().admin.findUnique({ where: { id: f.b.admin.id } }))?.active
      ).toBe(true);
    });

    it("deactivating revokes every session so the admin is logged out at once", async () => {
      const { PUT } = await import("@/app/api/admin/users/route");
      const { startSession } = await import("@/lib/session");
      useSession(superAdminSession(f));

      for (let i = 0; i < 3; i++) await startSession({ id: f.b.admin.id, role: "admin" });

      await PUT(
        req("/api/admin/users", {
          method: "PUT",
          body: { id: f.b.admin.id, active: false },
        })
      );

      const row = await db().admin.findUnique({ where: { id: f.b.admin.id } });
      expect(row?.sessionToken).toBeNull();
      // Every device, not just the most recent one.
      expect(row?.sessionTokens).toEqual([]);
      expect(
        await db().userSession.count({ where: { adminId: f.b.admin.id, revokedAt: null } })
      ).toBe(0);

      await db().admin.update({
        where: { id: f.b.admin.id },
        data: { active: true },
      });
    });

    // lib/session's cookie functions are mocked for the route handlers; these
    // exercise the real session store.
    describe("sessions and devices", () => {
      const realSession = () =>
        vi.importActual<typeof import("@/lib/session")>("@/lib/session");
      const HOUR = 3_600_000;
      const liveOf = (where: { adminId?: string; driverId?: string }) =>
        db().userSession.findMany({
          where: { ...where, revokedAt: null, expiresAt: { gt: new Date() } },
          orderBy: { createdAt: "asc" },
        });
      /** The cookie payload a token from startSession would sit in. */
      const cookieFor = (
        account: { id: string; role: "admin" | "driver" | "super_admin" },
        token: string
      ) => ({
        id: account.id,
        role: account.role,
        name: "x",
        sessionToken: token,
        exp: Date.now() + HOUR,
      });
      const admin = () => ({ id: f.b.admin.id, role: "admin" as const });
      const start = async (
        account: { id: string; role: "admin" | "driver" | "super_admin" },
        options: { evictOldest?: boolean; now?: number } = {}
      ) => {
        const { startSession } = await realSession();
        const r = await startSession(account, options);
        if (!r.ok) throw new Error(`refused: ${r.activeSessions} active`);
        return r.token;
      };

      beforeEach(async () => {
        await db().userSession.deleteMany({
          where: {
            OR: [
              { adminId: { in: [f.a.admin.id, f.b.admin.id, f.superAdmin.id] } },
              { driverId: { in: [f.a.driver.id, f.b.driver.id] } },
            ],
          },
        });
        await db().admin.updateMany({ data: { sessionToken: null, sessionTokens: [] } });
        await db().driver.updateMany({ data: { sessionToken: null } });
      });

      it("holds a sixth admin login back, and signs out the oldest only once confirmed", async () => {
        const { startSession, SESSION_LIMITS } = await realSession();
        expect(SESSION_LIMITS.admin).toBe(5);

        const tokens: string[] = [];
        for (let i = 0; i < 5; i++) tokens.push(await start(admin()));
        expect(await liveOf({ adminId: f.b.admin.id })).toHaveLength(5);

        // Unconfirmed: nobody is signed out and the new device is not added.
        expect(await startSession(admin())).toEqual({ ok: false, activeSessions: 5 });
        expect(await liveOf({ adminId: f.b.admin.id })).toHaveLength(5);

        // Confirmed: the oldest goes, and only the oldest.
        const newest = await start(admin(), { evictOldest: true });
        const live = await liveOf({ adminId: f.b.admin.id });
        expect(live).toHaveLength(5);
        const { hashSessionToken } = await realSession();
        expect(live.map((s) => s.tokenHash)).not.toContain(hashSessionToken(tokens[0]));
        expect(
          (await db().userSession.findUnique({ where: { tokenHash: hashSessionToken(tokens[0]) } }))
            ?.revokedReason
        ).toBe("evicted");

        // The legacy columns, for the previous deploy: the evicted token is gone.
        const row = await db().admin.findUnique({ where: { id: f.b.admin.id } });
        expect(row?.sessionTokens).toEqual([...tokens.slice(1), newest]);
        expect(row?.sessionToken).toBe(newest);
      });

      it("gives the super admin one device, and asks before taking it", async () => {
        const { startSession } = await realSession();
        const sa = { id: f.superAdmin.id, role: "super_admin" as const };
        await start(sa);
        expect(await startSession(sa)).toEqual({ ok: false, activeSessions: 1 });
        await start(sa, { evictOldest: true });
        expect(await liveOf({ adminId: f.superAdmin.id })).toHaveLength(1);
      });

      it("a driver's new phone signs the old one out without asking", async () => {
        const { validateSession } = await realSession();
        const driver = { id: f.a.driver.id, role: "driver" as const };
        const oldPhone = await start(driver);
        const newPhone = await start(driver);

        expect(await validateSession(cookieFor(driver, oldPhone))).toBe(false);
        expect(await validateSession(cookieFor(driver, newPhone))).toBe(true);
        expect((await db().driver.findUnique({ where: { id: driver.id } }))?.sessionToken).toBe(
          newPhone
        );
      });

      it("does not count expired sessions, so no prompt is needed", async () => {
        for (let i = 0; i < 5; i++) await start(admin(), { now: Date.now() - 25 * HOUR });
        await expect((await realSession()).startSession(admin())).resolves.toMatchObject({ ok: true });
      });

      it("racing logins cannot both take the last free slot", async () => {
        const { startSession } = await realSession();
        for (let i = 0; i < 4; i++) await start(admin());

        const results = await Promise.all([startSession(admin()), startSession(admin())]);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(await liveOf({ adminId: f.b.admin.id })).toHaveLength(5);
      });

      it("logging out of one device leaves the others signed in", async () => {
        const { revokeSession, validateSession } = await realSession();
        const [d1, d2, d3] = [await start(admin()), await start(admin()), await start(admin())];

        await revokeSession(cookieFor(admin(), d2));
        expect(await validateSession(cookieFor(admin(), d2))).toBe(false);
        expect(await validateSession(cookieFor(admin(), d1))).toBe(true);
        expect(await validateSession(cookieFor(admin(), d3))).toBe(true);
        expect((await db().admin.findUnique({ where: { id: f.b.admin.id } }))?.sessionTokens).toEqual([
          d1,
          d3,
        ]);
      });

      it("an evicted device signing out does not revoke the devices that replaced it", async () => {
        const { revokeSession } = await realSession();
        const first = await start(admin());
        for (let i = 0; i < 5; i++) await start(admin(), { evictOldest: true });

        await revokeSession(cookieFor(admin(), first));
        expect(await liveOf({ adminId: f.b.admin.id })).toHaveLength(5);
      });

      it("one admin's sessions never touch another admin's", async () => {
        const a = await start({ id: f.a.admin.id, role: "admin" });
        for (let i = 0; i < 6; i++) await start(admin(), { evictOldest: true });

        const { validateSession } = await realSession();
        expect(await validateSession(cookieFor({ id: f.a.admin.id, role: "admin" }, a))).toBe(true);
      });

      it("a session is only good for the account it was issued to", async () => {
        const { validateSession } = await realSession();
        const token = await start({ id: f.a.admin.id, role: "admin" });
        // B presenting A's token (a forged id inside a re-signed cookie).
        expect(await validateSession(cookieFor(admin(), token))).toBe(false);
        expect(await validateSession(cookieFor({ id: f.a.admin.id, role: "driver" }, token))).toBe(
          false
        );
      });

      it("an expired session is refused even before anyone revokes it", async () => {
        const { validateSession } = await realSession();
        const token = await start(admin(), { now: Date.now() - 25 * HOUR });
        expect(await validateSession(cookieFor(admin(), token))).toBe(false);
      });

      it("moves lastSeenAt at most once a minute", async () => {
        const { validateSession, hashSessionToken } = await realSession();
        const t0 = Date.now() - 10 * 60_000;
        const token = await start(admin(), { now: t0 });
        const seen = async () =>
          (await db().userSession.findUnique({ where: { tokenHash: hashSessionToken(token) } }))!
            .lastSeenAt.getTime();

        expect(await validateSession(cookieFor(admin(), token), t0 + 30_000)).toBe(true);
        expect(await seen()).toBe(t0);
        expect(await validateSession(cookieFor(admin(), token), t0 + 90_000)).toBe(true);
        expect(await seen()).toBe(t0 + 90_000);
      });

      it("takes on a session the previous deploy signed in, and only a live one", async () => {
        const { validateSession, hashSessionToken } = await realSession();
        await db().admin.update({
          where: { id: f.b.admin.id },
          data: { sessionTokens: ["from-old-deploy"] },
        });

        expect(await validateSession(cookieFor(admin(), "from-old-deploy"))).toBe(true);
        expect(
          await db().userSession.findUnique({ where: { tokenHash: hashSessionToken("from-old-deploy") } })
        ).toMatchObject({ adminId: f.b.admin.id, revokedAt: null });

        // A token the legacy columns no longer hold was signed out there.
        expect(await validateSession(cookieFor(admin(), "never-issued"))).toBe(false);
        expect(
          await db().userSession.findUnique({ where: { tokenHash: hashSessionToken("never-issued") } })
        ).toBeNull();
      });

      it("a revoked session is turned away by the next API request", async () => {
        const { GET } = await import("@/app/api/drivers/route");
        const mocked = await import("@/lib/session");
        const { revokeSession, validateSession } = await realSession();
        vi.mocked(mocked.validateSession).mockImplementation(validateSession);
        try {
          const token = await start({ id: f.a.admin.id, role: "admin" });
          const session = { ...adminSession(f.a), sessionToken: token };
          useSession(session);
          expect((await GET(req("/api/drivers"))).status).toBe(200);

          await revokeSession(session);
          const res = await GET(req("/api/drivers"));
          expect(res.status).toBe(401);
        } finally {
          vi.mocked(mocked.validateSession).mockImplementation(async () => true);
        }
      });

      it("a password reset by the SUPER_ADMIN signs out every device", async () => {
        const { PATCH } = await import("@/app/api/admin/users/route");
        for (let i = 0; i < 3; i++) await start(admin());

        useSession(superAdminSession(f));
        const res = await PATCH(
          req("/api/admin/users", {
            method: "PATCH",
            body: { id: f.b.admin.id, password: CREDENTIALS.admin("B").password },
          })
        );
        expect(res.status).toBe(200);
        expect(await liveOf({ adminId: f.b.admin.id })).toHaveLength(0);
        expect((await db().admin.findUnique({ where: { id: f.b.admin.id } }))?.sessionTokens).toEqual(
          []
        );
      });

      it("changing your own password keeps the device you did it from", async () => {
        const { PATCH } = await import("@/app/api/admin/users/route");
        const { hashSessionToken } = await realSession();
        const sa = { id: f.superAdmin.id, role: "super_admin" as const };
        const here = await start(sa);

        useSession({ ...superAdminSession(f), sessionToken: here });
        const res = await PATCH(
          req("/api/admin/users", {
            method: "PATCH",
            body: { id: f.superAdmin.id, password: CREDENTIALS.superAdmin.password },
          })
        );
        expect(res.status).toBe(200);
        const live = await liveOf({ adminId: f.superAdmin.id });
        expect(live.map((s) => s.tokenHash)).toEqual([hashSessionToken(here)]);
      });

      it("deactivating a driver signs their phone out", async () => {
        const { PUT } = await import("@/app/api/drivers/route");
        const { validateSession } = await realSession();
        const driver = { id: f.a.driver.id, role: "driver" as const };
        const phone = await start(driver);

        useSession(adminSession(f.a));
        expect(
          (await PUT(req("/api/drivers", { method: "PUT", body: { id: driver.id, active: false } })))
            .status
        ).toBe(200);
        expect(await validateSession(cookieFor(driver, phone))).toBe(false);

        await PUT(req("/api/drivers", { method: "PUT", body: { id: driver.id, active: true } }));
      });
    });

    it("a SUPER_ADMIN cannot deactivate themselves", async () => {
      const { PUT } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const res = await PUT(
        req("/api/admin/users", {
          method: "PUT",
          body: { id: f.superAdmin.id, active: false },
        })
      );
      expect(res.status).toBe(400);
    });

    it("an ADMIN cannot deactivate anyone", async () => {
      const { PUT } = await import("@/app/api/admin/users/route");
      useSession(adminSession(f.a));

      const res = await PUT(
        req("/api/admin/users", {
          method: "PUT",
          body: { id: f.b.admin.id, active: false },
        })
      );
      expect(res.status).toBe(403);
    });
  });

  // ── The Users console ────────────────────────────────────────────────
  describe("the Users console", () => {
    it("lists every ADMIN across all scopes, with the workspace each owns", async () => {
      // This is the regression that made the console appear empty: each ADMIN now
      // lives in its own tenant, so a scoped query showed the SUPER_ADMIN only
      // itself.
      const { GET } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const body = await (await GET(req("/api/admin/users"))).json();
      const emails = body.users.map((u: any) => u.email).sort();

      expect(emails).toContain(f.a.admin.email);
      expect(emails).toContain(f.b.admin.email);
      expect(emails).toContain(f.superAdmin.email);

      const rowA = body.users.find((u: any) => u.email === f.a.admin.email);
      expect(rowA.scope.tenantId).toBe(f.a.tenantId);
      expect(rowA.active).toBe(true);
      expect(rowA.scope.counts.drivers).toBe(1);
    });

    it("marks the caller's own row so the UI can block self-destructive actions", async () => {
      const { GET } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const body = await (await GET(req("/api/admin/users"))).json();
      const self = body.users.filter((u: any) => u.isSelf);
      expect(self).toHaveLength(1);
      expect(self[0].email).toBe(f.superAdmin.email);
    });

    it("exposes no scoped business data through the console", async () => {
      const { GET } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const serialized = JSON.stringify(
        await (await GET(req("/api/admin/users"))).json()
      );

      // Counts are fine; actual records are not.
      expect(serialized).not.toContain("Jane Delivery");
      expect(serialized).not.toContain("Acme Trading");
      expect(serialized).not.toContain("INV-1001");
      expect(serialized).not.toContain("onedrive-a@example.test");
      expect(serialized).not.toContain("access-token");
    });

    it("an ADMIN cannot list the console", async () => {
      const { GET } = await import("@/app/api/admin/users/route");
      useSession(adminSession(f.a));

      expect((await GET(req("/api/admin/users"))).status).toBe(403);
    });

    it("refuses to delete an ADMIN whose workspace still holds data", async () => {
      const { DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const res = await DELETE(
        req("/api/admin/users", {
          method: "DELETE",
          body: { id: f.b.admin.id },
        })
      );

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.requiresConfirmation).toBe(true);
      expect(body.counts.drivers).toBe(1);

      // Nothing was deleted.
      expect(
        await db().admin.findUnique({ where: { id: f.b.admin.id } })
      ).not.toBeNull();
      expect(
        await db().driver.findUnique({ where: { id: f.b.driver.id } })
      ).not.toBeNull();
    });

    it("a SUPER_ADMIN cannot delete themselves", async () => {
      const { DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const res = await DELETE(
        req("/api/admin/users", {
          method: "DELETE",
          body: { id: f.superAdmin.id },
        })
      );
      expect(res.status).toBe(400);
    });
  });

  // ── Admin provisioning ───────────────────────────────────────────────
  describe("admin provisioning", () => {
    it("a new ADMIN gets its own scope, not the SUPER_ADMIN's", async () => {
      const { POST } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));

      const res = await POST(
        req("/api/admin/users", {
          method: "POST",
          body: {
            name: "Admin C",
            email: "admin-c@example.test",
            username: "office.c",
            password: "office-c-pass1",
          },
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.scope.tenantId).not.toBe(f.superAdmin.tenantId);
      expect(body.scope.tenantId).not.toBe(f.a.tenantId);
      expect(body.scope.tenantId).not.toBe(f.b.tenantId);

      const admin = await db().admin.findUnique({
        where: { email: "admin-c@example.test" },
      });
      expect(admin?.tenantId).toBe(body.scope.tenantId);
    });

    it("the new ADMIN's first session sees an empty scope", async () => {
      const { GET } = await import("@/app/api/trip-sheet/route");
      const { GET: driversGet } = await import("@/app/api/drivers/route");

      const admin = await db().admin.findUnique({
        where: { email: "admin-c@example.test" },
      });
      expect(admin).not.toBeNull();

      useSession({
        id: admin!.id,
        role: "admin",
        name: admin!.name,
        email: admin!.email,
        tenantId: admin!.tenantId,
        viewTenantId: null,
        sessionToken: "test-token",
        exp: Date.now() + 3_600_000,
      });

      expect((await (await GET(req("/api/trip-sheet"))).json()).tripSheets).toHaveLength(0);
      expect((await (await driversGet(req("/api/drivers"))).json()).drivers).toHaveLength(0);
    });

    it("an ADMIN cannot create another ADMIN", async () => {
      const { POST } = await import("@/app/api/admin/users/route");
      useSession(adminSession(f.a));

      const res = await POST(
        req("/api/admin/users", {
          method: "POST",
          body: {
            name: "Sneaky",
            email: "sneaky@example.test",
            username: "sneaky.one",
            password: "sneaky-pass-1",
          },
        })
      );
      expect(res.status).toBe(403);
    });

    it("signup is closed once an admin exists", async () => {
      const { POST } = await import("@/app/api/auth/signup/route");

      const res = await POST(
        req("/api/auth/signup", {
          method: "POST",
          body: {
            name: "Interloper",
            email: "interloper@example.test",
            username: "interloper",
            password: "interloper-pass1",
          },
        }) as any
      );
      expect(res.status).toBe(403);
    });
  });

  // ── Change feed ──────────────────────────────────────────────────────
  //
  // /api/sync is polled continuously by every signed-in device, so a leak here
  // would not be a one-off disclosure — it would be a standing side channel
  // reporting another ADMIN's delivery activity in near real time.
  describe("change feed", () => {
    it("counts only the caller's own scope", async () => {
      const { GET } = await import("@/app/api/sync/route");

      useSession(adminSession(f.a));
      const a = await (await GET(req("/api/sync"))).json();

      useSession(adminSession(f.b));
      const b = await (await GET(req("/api/sync"))).json();

      // Each scope has exactly one seeded trip sheet and one stop — so a cursor
      // that saw both scopes would report two.
      expect(a.tripSheets).toBe(1);
      expect(a.stops).toBe(1);
      expect(b.tripSheets).toBe(1);
      expect(b.stops).toBe(1);
    });

    it("ADMIN 2 signing a stop does not move ADMIN 1's cursor", async () => {
      const { GET } = await import("@/app/api/sync/route");

      useSession(adminSession(f.a));
      const before = (await (await GET(req("/api/sync"))).json()).cursor;

      // Activity in the other scope, of exactly the kind the feed is meant to
      // notice for its own scope.
      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { status: "SIGNED", signedAt: new Date() },
      });

      useSession(adminSession(f.a));
      const after = (await (await GET(req("/api/sync"))).json()).cursor;

      expect(after).toBe(before);
    });

    it("moves for the scope that actually changed", async () => {
      const { GET } = await import("@/app/api/sync/route");

      useSession(adminSession(f.b));
      const before = (await (await GET(req("/api/sync"))).json()).cursor;

      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { customerName: `Changed ${Date.now()}` },
      });

      useSession(adminSession(f.b));
      const after = (await (await GET(req("/api/sync"))).json()).cursor;

      // Proves the previous test passed because of scoping, not because the
      // cursor is simply insensitive to change.
      expect(after).not.toBe(before);
    });

    it("a DRIVER's cursor covers only their own work", async () => {
      const { GET } = await import("@/app/api/sync/route");

      useSession(driverSession(f.a));
      const body = await (await GET(req("/api/sync"))).json();

      expect(body.tripSheets).toBe(1);
      expect(body.stops).toBe(1);
    });

    it("another scope's driver activity does not wake this driver's device", async () => {
      const { GET } = await import("@/app/api/sync/route");

      useSession(driverSession(f.a));
      const before = (await (await GET(req("/api/sync"))).json()).cursor;

      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { status: "SIGNED", signedAt: new Date() },
      });

      useSession(driverSession(f.a));
      const after = (await (await GET(req("/api/sync"))).json()).cursor;

      expect(after).toBe(before);
    });

    it("requires a session", async () => {
      const { GET } = await import("@/app/api/sync/route");
      useSession(null);

      const res = await GET(req("/api/sync"));
      expect(res.status).toBe(401);
    });
  });

  // ── Dashboard ────────────────────────────────────────────────────────
  //
  // The dashboard is polled all day and aggregates across the whole scope, so a
  // leak here would be a standing one rather than something you have to go
  // looking for.
  describe("dashboard", () => {
    it("counts and lists only the caller's own scope", async () => {
      const { GET } = await import("@/app/api/dashboard/route");

      useSession(adminSession(f.a));
      const a = await (await GET(req("/api/dashboard"))).json();

      // Each scope has exactly one seeded sheet with one stop, so anything that
      // saw both scopes would report two.
      expect(a.stats.totalStops).toBe(1);
      expect(a.stats.activeSheets).toBe(1);
      expect(a.tripSheets.map((t: any) => t.id)).toEqual([f.a.tripSheet.id]);
      expect(a.tripSheets.map((t: any) => t.id)).not.toContain(f.b.tripSheet.id);

      const stopIds = a.tripSheets.flatMap((t: any) => t.stops.map((s: any) => s.id));
      expect(stopIds).not.toContain(f.b.stop.id);

      // Same-name drivers in both scopes: the count, not the name, is the tell.
      expect(a.drivers).toHaveLength(1);
      expect(a.drivers[0].driverId).toBe(f.a.driver.id);
    });

    it("the email queue never surfaces another scope's customer", async () => {
      const { GET } = await import("@/app/api/dashboard/route");

      // A signed stop in B whose confirmation failed — exactly what the queue
      // is built to show its own dispatcher.
      await db().stop.update({
        where: { id: f.b.stop.id },
        data: {
          status: "SIGNED",
          signedAt: new Date(),
          contactId: f.b.contact.id,
          emailStatus: "FAILED",
          emailError: "relay refused",
        },
      });

      useSession(adminSession(f.a));
      const a = await (await GET(req("/api/dashboard"))).json();

      expect(a.emails.queue.map((q: any) => q.stopId)).not.toContain(f.b.stop.id);
      expect(a.emails.failed).toBe(0);
      // ...and the recipient address itself never appears anywhere in A's payload.
      expect(JSON.stringify(a)).not.toContain("acme-b@example.test");

      // B's own dispatcher does see it — proving the assertion above is scoping,
      // not the queue being empty for everyone.
      useSession(adminSession(f.b));
      const b = await (await GET(req("/api/dashboard"))).json();
      expect(b.emails.queue.map((q: any) => q.stopId)).toContain(f.b.stop.id);
      expect(b.emails.failed).toBe(1);

      await db().stop.update({
        where: { id: f.b.stop.id },
        data: {
          status: "PENDING",
          signedAt: null,
          contactId: null,
          emailStatus: "NOT_SENT",
          emailError: null,
        },
      });
    });

    it("is closed to DRIVER sessions", async () => {
      const { GET } = await import("@/app/api/dashboard/route");
      useSession(driverSession(f.a));

      const res = await GET(req("/api/dashboard"));
      expect(res.status).toBe(403);
    });

    it("requires a session", async () => {
      const { GET } = await import("@/app/api/dashboard/route");
      useSession(null);

      const res = await GET(req("/api/dashboard"));
      expect(res.status).toBe(401);
    });
  });

  // ── Completed trip sheet archive ─────────────────────────────────────
  describe("rejected deliveries", () => {
    /** A fresh run per test, so removing a stop never eats a shared fixture. */
    const deploy = async (
      fx: typeof f.a,
      stops: { invoiceNumber: string; invoiceFile?: string; collectionNo?: string }[]
    ) => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      return saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG",
        uploadedBy: fx.admin.id,
        sourceFilename: "rejections.csv",
        stops: stops.map((s, i) => ({
          stopNumber: i + 1,
          invoiceNumber: s.invoiceNumber,
          customerName: "Reject Co",
          address: "1 Refusal Rd",
          nop: 1,
          invoiceFile: s.invoiceFile,
          status: "PENDING",
          collections: s.collectionNo
            ? ([{ collectionNo: s.collectionNo, type: "CREDIT_RETURN", status: "PENDING" }] as any)
            : undefined,
        })),
      });
    };

    it("ADMIN 1 removing ADMIN 2's stop gets 404 and writes nothing anywhere", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
      const tripB = await deploy(f.b, [{ invoiceNumber: "INV-R1" }]);
      useSession(adminSession(f.a));

      const res = await DELETE(
        req(`/api/trip-sheet/stops/${tripB.stops[0].id}`, {
          method: "DELETE",
          body: { reason: "Wrong item sent" },
        }),
        params({ id: tripB.stops[0].id })
      );

      expect(res.status).toBe(404);
      expect(await db().stop.findUnique({ where: { id: tripB.stops[0].id } })).not.toBeNull();
      expect(await db().removedStop.count({ where: { tripSheetId: tripB.id } })).toBe(0);
      await db().tripSheet.delete({ where: { id: tripB.id } });
    });

    it("removes the caller's own stop, records why, and shows it only in their scope", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
      const { GET } = await import("@/app/api/trip-sheet/route");
      const trip = await deploy(f.a, [{ invoiceNumber: "INV-R2" }, { invoiceNumber: "INV-R3" }]);
      useSession(adminSession(f.a));

      const res = await DELETE(
        req(`/api/trip-sheet/stops/${trip.stops[0].id}`, {
          method: "DELETE",
          body: { reason: "Customer rejected — wrong item" },
        }),
        params({ id: trip.stops[0].id })
      );
      expect(res.status).toBe(200);
      expect(await db().stop.findUnique({ where: { id: trip.stops[0].id } })).toBeNull();

      const record = await db().removedStop.findFirst({ where: { tripSheetId: trip.id } });
      expect(record!.tenantId).toBe(f.a.tenantId);
      expect(record!.invoiceNumber).toBe("INV-R2");
      expect(record!.source).toBe("REJECTED");
      expect(record!.reason).toBe("Customer rejected — wrong item");

      const bodyA = await (await GET(req("/api/trip-sheet"))).json();
      const sheetA = bodyA.tripSheets.find((t: any) => t.id === trip.id);
      expect(sheetA.stops.map((s: any) => s.invoiceNumber)).toEqual(["INV-R3"]);
      expect(sheetA.removedStops.map((r: any) => r.invoiceNumber)).toEqual(["INV-R2"]);

      useSession(adminSession(f.b));
      const bodyB = await (await GET(req("/api/trip-sheet"))).json();
      expect(JSON.stringify(bodyB)).not.toContain("INV-R2");

      await db().tripSheet.delete({ where: { id: trip.id } });
      await db().removedStop.deleteMany({ where: { tripSheetId: trip.id } });
    });

    it("requires a reason, refuses a signed stop, and is closed to drivers", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
      const trip = await deploy(f.a, [{ invoiceNumber: "INV-R4" }]);
      const stopId = trip.stops[0].id;
      const call = (body: unknown) =>
        DELETE(
          req(`/api/trip-sheet/stops/${stopId}`, { method: "DELETE", body }),
          params({ id: stopId })
        );

      useSession(driverSession(f.a));
      expect((await call({ reason: "x" })).status).toBe(403);

      useSession(adminSession(f.a));
      expect((await call({ reason: "   " })).status).toBe(400);

      await db().stop.update({ where: { id: stopId }, data: { status: "SIGNED", signedAt: new Date() } });
      expect((await call({ reason: "Too late" })).status).toBe(409);
      expect(await db().stop.findUnique({ where: { id: stopId } })).not.toBeNull();
      expect(await db().removedStop.count({ where: { tripSheetId: trip.id } })).toBe(0);

      await db().tripSheet.delete({ where: { id: trip.id } });
    });

    it("keeps a stop for its collections, and the trip still completes", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
      const { completeTripSheet, getCompletedTripSheets } = await import("@/lib/trip-data");
      const trip = await deploy(f.a, [{ invoiceNumber: "INV-R5", collectionNo: "COL-R5" }]);
      const stopId = trip.stops[0].id;
      useSession(adminSession(f.a));

      const res = await DELETE(
        req(`/api/trip-sheet/stops/${stopId}`, { method: "DELETE", body: { reason: "Damaged" } }),
        params({ id: stopId })
      );
      expect((await res.json()).outcome).toBe("delivery_removed");

      const stop = await db().stop.findUnique({ where: { id: stopId } });
      expect(stop!.invoiceNumber).toBe("");
      expect(stop!.invoiceFile).toBeNull();
      expect(await db().collection.count({ where: { stopId } })).toBe(1);

      // The stop has nothing left to sign; only its collection decides it.
      await db().collection.updateMany({
        where: { stopId },
        data: { status: "NOT_AVAILABLE", exceptionReason: "Closed" },
      });
      expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin A")).success).toBe(true);

      const archived = (await getCompletedTripSheets(f.a.tenantId)).find(
        (c) => c.tripSheetId === trip.id
      );
      expect(archived!.removedStops.map((r) => r.invoiceNumber)).toEqual(["INV-R5"]);
      expect(
        (await getCompletedTripSheets(f.b.tenantId)).some((c) => c.tripSheetId === trip.id)
      ).toBe(false);

      await db().completedTripSheet.deleteMany({ where: { tripSheetId: trip.id } });
      await db().removedStop.deleteMany({ where: { tripSheetId: trip.id } });
    });

    it("3 signed + 2 rejected completes, and the driver is told the run is done", async () => {
      const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
      const { PATCH } = await import("@/app/api/trip-sheet/route");
      const { GET: runGET } = await import("@/app/api/trip-sheet/stops/route");
      const trip = await deploy(
        f.a,
        ["INV-T1", "INV-T2", "INV-T3", "INV-T4", "INV-T5"].map((invoiceNumber) => ({ invoiceNumber }))
      );
      await db().stop.updateMany({
        where: { id: { in: trip.stops.slice(0, 3).map((s) => s.id) } },
        data: { status: "SIGNED", signedAt: new Date(), emailStatus: "SENT" },
      });

      useSession(adminSession(f.a));
      for (const stop of trip.stops.slice(3)) {
        const res = await DELETE(
          req(`/api/trip-sheet/stops/${stop.id}`, { method: "DELETE", body: { reason: "Wrong item sent" } }),
          params({ id: stop.id })
        );
        expect(res.status).toBe(200);
      }

      // The driver's run carries the removals, so the phone can say why two
      // stops vanished and that the run is finished.
      useSession(driverSession(f.a));
      const run = await (await runGET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))).json();
      const sheet = run.tripSheets.find((t: any) => t.id === trip.id);
      expect(sheet.stops).toHaveLength(3);
      expect(sheet.removedStops.map((r: any) => r.invoiceNumber)).toEqual(["INV-T4", "INV-T5"]);

      useSession(adminSession(f.a));
      const done = await PATCH(req("/api/trip-sheet", { method: "PATCH", body: { id: trip.id } }));
      expect(done.status).toBe(200);
      const archived = await db().completedTripSheet.findFirst({ where: { tripSheetId: trip.id } });
      expect(archived!.signedStops).toBe(3);

      await db().completedTripSheet.deleteMany({ where: { tripSheetId: trip.id } });
      await db().removedStop.deleteMany({ where: { tripSheetId: trip.id } });
    });

    it("rejected lines are scoped, shown on the run, and frozen at completion", async () => {
      const { POST, DELETE } = await import("@/app/api/trip-sheet/stops/[id]/rejected-lines/route");
      const { completeTripSheet } = await import("@/lib/trip-data");
      const tripA = await deploy(f.a, [{ invoiceNumber: "INV-R6" }]);
      const tripB = await deploy(f.b, [{ invoiceNumber: "INV-R6" }]);
      const line = { description: "Widget 40mm", quantity: 2, reason: "Wrong size" };
      const post = (stopId: string, body: unknown) =>
        POST(
          req(`/api/trip-sheet/stops/${stopId}/rejected-lines`, { method: "POST", body }),
          params({ id: stopId })
        );

      useSession(adminSession(f.a));
      expect((await post(tripB.stops[0].id, line)).status).toBe(404);
      expect(await db().rejectedLine.count({ where: { stopId: tripB.stops[0].id } })).toBe(0);

      expect((await post(tripA.stops[0].id, { ...line, description: "" })).status).toBe(400);
      const ok = await post(tripA.stops[0].id, line);
      expect(ok.status).toBe(200);
      const { id: lineId } = await ok.json();
      const row = await db().rejectedLine.findUnique({ where: { id: lineId } });
      expect(row!.tenantId).toBe(f.a.tenantId);

      // ADMIN 2 cannot withdraw it by naming their own stop or A's.
      useSession(adminSession(f.b));
      for (const stopId of [tripA.stops[0].id, tripB.stops[0].id]) {
        const res = await DELETE(
          req(`/api/trip-sheet/stops/${stopId}/rejected-lines`, { method: "DELETE", body: { lineId } }),
          params({ id: stopId })
        );
        expect(res.status).toBe(404);
      }
      expect(await db().rejectedLine.count({ where: { id: lineId } })).toBe(1);

      // The driver's run carries it.
      const { GET: runGET } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));
      const run = await (
        await runGET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))
      ).json();
      const runStop = run.stops.find((s: any) => s.id === tripA.stops[0].id);
      expect(runStop.rejectedLines.map((l: any) => l.description)).toEqual(["Widget 40mm"]);

      // Signed: no more lines, and completion freezes the one there is.
      await db().stop.update({
        where: { id: tripA.stops[0].id },
        data: { status: "SIGNED", signedAt: new Date() },
      });
      useSession(adminSession(f.a));
      expect((await post(tripA.stops[0].id, line)).status).toBe(409);
      expect((await completeTripSheet(f.a.tenantId, tripA.id, "Admin A")).success).toBe(true);
      const archived = await db().completedTripSheet.findFirst({ where: { tripSheetId: tripA.id } });
      expect((archived!.stops as any)[0].rejectedLines).toEqual([
        { description: "Widget 40mm", quantity: 2, reason: "Wrong size" },
      ]);

      await db().completedTripSheet.deleteMany({ where: { tripSheetId: tripA.id } });
      await db().tripSheet.delete({ where: { id: tripB.id } });
    });

    it("deleting an invoice takes only the caller's unsigned stops off their runs", async () => {
      const { DELETE } = await import("@/app/api/invoices/route");
      const { POST: usagePOST } = await import("@/app/api/invoices/usage/route");
      // Same filename in both scopes, and a signed stop in A that must stay.
      const tripA = await deploy(f.a, [
        { invoiceNumber: "INV-R7", invoiceFile: "INV-R7.pdf" },
        { invoiceNumber: "INV-R7", invoiceFile: "INV-R7.pdf" },
      ]);
      const tripB = await deploy(f.b, [{ invoiceNumber: "INV-R7", invoiceFile: "INV-R7.pdf" }]);
      await db().stop.update({
        where: { id: tripA.stops[1].id },
        data: { status: "SIGNED", signedAt: new Date() },
      });

      useSession(adminSession(f.a));
      const usage = await (
        await usagePOST(req("/api/invoices/usage", { method: "POST", body: { filenames: ["inv-r7.pdf"] } }))
      ).json();
      expect(usage.usage.map((u: any) => u.stopId).sort()).toEqual(
        [tripA.stops[0].id, tripA.stops[1].id].sort()
      );

      const res = await DELETE(
        req("/api/invoices", {
          method: "DELETE",
          body: { filenames: ["INV-R7.pdf"], mode: "original_only", reason: "Customer rejected" },
        })
      );
      const body = await res.json();
      expect(body.removedStops.map((u: any) => u.stopId)).toEqual([tripA.stops[0].id]);
      expect(body.signedStopsKept.map((u: any) => u.stopId)).toEqual([tripA.stops[1].id]);

      expect(await db().stop.findUnique({ where: { id: tripA.stops[0].id } })).toBeNull();
      expect(await db().stop.findUnique({ where: { id: tripA.stops[1].id } })).not.toBeNull();
      expect(await db().stop.findUnique({ where: { id: tripB.stops[0].id } })).not.toBeNull();
      const record = await db().removedStop.findFirst({ where: { tripSheetId: tripA.id } });
      expect(record!.source).toBe("INVOICE_DELETED");
      expect(record!.reason).toBe("Customer rejected");

      await db().tripSheet.deleteMany({ where: { id: { in: [tripA.id, tripB.id] } } });
      await db().removedStop.deleteMany({ where: { tripSheetId: tripA.id } });
    });
  });

  describe("reallocating stops to another driver", () => {
    const deploy = async (fx: typeof f.a, invoices: string[], withCollectionOn?: string) => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      return saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-OLD",
        uploadedBy: fx.admin.id,
        sourceFilename: "yesterday.csv",
        stops: invoices.map((invoiceNumber, i) => ({
          stopNumber: i + 1,
          invoiceNumber,
          customerName: `Customer ${invoiceNumber}`,
          address: "1 Depot Rd",
          nop: 1,
          status: "PENDING",
          collections:
            invoiceNumber === withCollectionOn
              ? ([{ collectionNo: `COL-${invoiceNumber}`, type: "CREDIT_RETURN", status: "PENDING" }] as any)
              : undefined,
        })),
      });
    };
    const reallocate = async (body: unknown) => {
      const { POST } = await import("@/app/api/trip-sheet/reallocate/route");
      return POST(req("/api/trip-sheet/reallocate", { method: "POST", body }));
    };
    let relief: { id: string; name: string };

    beforeAll(async () => {
      relief = await db().driver.create({
        data: { name: "Relief Driver", tenantId: f.a.tenantId },
        select: { id: true, name: true },
      });
    });

    afterAll(async () => {
      await db().tripSheet.deleteMany({ where: { driverId: relief.id } });
      await db().driver.delete({ where: { id: relief.id } });
    });

    it("refuses another scope's trip or driver with 404 and moves nothing", async () => {
      const tripA = await deploy(f.a, ["INV-M1"]);
      const tripB = await deploy(f.b, ["INV-M1"]);
      useSession(adminSession(f.a));

      // A's trip to B's driver.
      expect(
        (await reallocate({ tripSheetId: tripA.id, stopIds: [tripA.stops[0].id], toDriverId: f.b.driver.id })).status
      ).toBe(404);
      // B's trip (and B's stop) to A's own relief driver.
      expect(
        (await reallocate({ tripSheetId: tripB.id, stopIds: [tripB.stops[0].id], toDriverId: relief.id })).status
      ).toBe(404);
      // A's trip naming B's stop.
      expect(
        (await reallocate({ tripSheetId: tripA.id, stopIds: [tripB.stops[0].id], toDriverId: relief.id })).status
      ).toBe(404);

      expect((await db().stop.findUnique({ where: { id: tripA.stops[0].id } }))!.tripSheetId).toBe(tripA.id);
      expect((await db().stop.findUnique({ where: { id: tripB.stops[0].id } }))!.tripSheetId).toBe(tripB.id);
      expect(await db().reallocatedStop.count()).toBe(0);

      await db().tripSheet.deleteMany({ where: { id: { in: [tripA.id, tripB.id] } } });
    });

    it("moves unsigned stops to a new run for the other driver; the old run then completes", async () => {
      const { PATCH } = await import("@/app/api/trip-sheet/route");
      const { GET: runGET } = await import("@/app/api/trip-sheet/stops/route");
      const trip = await deploy(f.a, ["INV-M2", "INV-M3", "INV-M4"], "INV-M4");
      await db().stop.update({
        where: { id: trip.stops[0].id },
        data: { status: "SIGNED", signedAt: new Date(), emailStatus: "SENT" },
      });
      await db().stop.update({ where: { id: trip.stops[1].id }, data: { status: "IN_PROGRESS" } });
      useSession(adminSession(f.a));

      // A signed stop in the selection refuses the whole request.
      const refused = await reallocate({
        tripSheetId: trip.id,
        stopIds: trip.stops.map((s) => s.id),
        toDriverId: relief.id,
      });
      expect(refused.status).toBe(409);
      expect(await db().tripSheet.count({ where: { driverId: relief.id } })).toBe(0);

      expect(
        (await reallocate({ tripSheetId: trip.id, stopIds: [trip.stops[1].id], toDriverId: f.a.driver.id })).status
      ).toBe(400);

      const res = await reallocate({
        tripSheetId: trip.id,
        stopIds: [trip.stops[1].id, trip.stops[2].id],
        toDriverId: relief.id,
        reason: "Driver absent",
        regNo: "ca 123 456",
      });
      expect(res.status).toBe(200);
      const { toTripSheetId } = await res.json();

      const newTrip = await db().tripSheet.findUnique({ where: { id: toTripSheetId } });
      expect(newTrip!.driverId).toBe(relief.id);
      expect(newTrip!.tenantId).toBe(f.a.tenantId);
      expect(newTrip!.regNo).toBe("CA 123 456");
      const moved = await db().stop.findMany({ where: { tripSheetId: toTripSheetId }, orderBy: { stopNumber: "asc" } });
      expect(moved.map((s) => [s.invoiceNumber, s.stopNumber, s.status])).toEqual([
        ["INV-M3", 1, "PENDING"],
        ["INV-M4", 2, "PENDING"],
      ]);
      // The collection followed its stop.
      expect((await db().collection.findFirst({ where: { stopId: trip.stops[2].id } }))!.tripSheetId).toBe(toTripSheetId);

      // The relief driver's phone has them; the original driver's does not.
      useSession({ ...driverSession(f.a), id: relief.id, name: relief.name });
      const reliefRun = await (await runGET(req(`/api/trip-sheet/stops?driverId=${relief.id}`))).json();
      expect(reliefRun.stops.map((s: any) => s.invoiceNumber).sort()).toEqual(["INV-M3", "INV-M4"]);
      useSession(driverSession(f.a));
      const ownRun = await (await runGET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))).json();
      const ownSheet = ownRun.tripSheets.find((t: any) => t.id === trip.id);
      expect(ownSheet.stops.map((s: any) => s.invoiceNumber)).toEqual(["INV-M2"]);
      expect(ownSheet.reallocatedOut.map((r: any) => r.toDriverName)).toEqual([relief.name, relief.name]);

      // ADMIN 2 sees neither the new run nor the records.
      const { GET } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.b));
      const bodyB = await (await GET(req("/api/trip-sheet"))).json();
      expect(JSON.stringify(bodyB)).not.toContain("INV-M3");
      expect(JSON.stringify(bodyB)).not.toContain("Relief Driver");

      // The original run — only its signed stop left — completes.
      useSession(adminSession(f.a));
      const done = await PATCH(req("/api/trip-sheet", { method: "PATCH", body: { id: trip.id } }));
      expect(done.status).toBe(200);

      await db().completedTripSheet.deleteMany({ where: { tripSheetId: trip.id } });
      await db().tripSheet.deleteMany({ where: { id: toTripSheetId } });
      await db().reallocatedStop.deleteMany({ where: { fromTripSheetId: trip.id } });
    });

    it("a stop whose collection already has an outcome stays with its driver", async () => {
      const trip = await deploy(f.a, ["INV-M7", "INV-M8"], "INV-M8");
      useSession(adminSession(f.a));

      for (const status of ["COLLECTED", "NOT_AVAILABLE"] as const) {
        await db().collection.updateMany({
          where: { stopId: trip.stops[1].id },
          data: { status, exceptionReason: status === "COLLECTED" ? null : "Closed" },
        });
        const res = await reallocate({
          tripSheetId: trip.id,
          stopIds: trip.stops.map((s) => s.id),
          toDriverId: relief.id,
        });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("COLLECTION_DONE");
      }

      // Nothing moved — not even the stop with no collection on it.
      expect(await db().stop.count({ where: { tripSheetId: trip.id } })).toBe(2);
      expect(await db().tripSheet.count({ where: { driverId: relief.id } })).toBe(0);
      expect(await db().reallocatedStop.count({ where: { fromTripSheetId: trip.id } })).toBe(0);

      // The other stop on its own still moves.
      const ok = await reallocate({ tripSheetId: trip.id, stopIds: [trip.stops[0].id], toDriverId: relief.id });
      expect(ok.status).toBe(200);
      const { toTripSheetId } = await ok.json();

      await db().tripSheet.deleteMany({ where: { id: { in: [trip.id, toTripSheetId] } } });
      await db().reallocatedStop.deleteMany({ where: { fromTripSheetId: trip.id } });
    });

    it("a run whose every stop was reallocated can still be completed", async () => {
      const { completeTripSheet } = await import("@/lib/trip-data");
      const trip = await deploy(f.a, ["INV-M5", "INV-M6"]);
      useSession(adminSession(f.a));

      const res = await reallocate({
        tripSheetId: trip.id,
        stopIds: trip.stops.map((s) => s.id),
        toDriverId: relief.id,
      });
      const { toTripSheetId } = await res.json();
      expect(await db().stop.count({ where: { tripSheetId: trip.id } })).toBe(0);
      expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin A")).success).toBe(true);

      await db().completedTripSheet.deleteMany({ where: { tripSheetId: trip.id } });
      await db().tripSheet.deleteMany({ where: { id: toTripSheetId } });
      await db().reallocatedStop.deleteMany({ where: { fromTripSheetId: trip.id } });
    });
  });

  describe("the completed trip sheet archive", () => {
    it("a completed sheet is snapshotted into the caller's scope and no other", async () => {
      const { saveTripSheet, completeTripSheet } = await import("@/lib/trip-data");

      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-A",
        uploadedBy: f.a.admin.id,
        sourceFilename: "archive-me.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "INV-7001",
            customerName: "Archive Co",
            address: "1 Archive Rd",
            nop: 2,
            status: "PENDING",
          },
        ],
      });

      await db().stop.updateMany({
        where: { tripSheetId: trip.id },
        data: { status: "SIGNED", signedAt: new Date(), emailStatus: "SENT" },
      });

      const outcome = await completeTripSheet(f.a.tenantId, trip.id, "Admin A");
      expect(outcome.success).toBe(true);

      // The live sheet is gone; the archive row carries the record.
      expect(await db().tripSheet.findUnique({ where: { id: trip.id } })).toBeNull();

      const archived = await db().completedTripSheet.findFirst({
        where: { tripSheetId: trip.id },
      });
      expect(archived).not.toBeNull();
      expect(archived!.tenantId).toBe(f.a.tenantId);
      expect(archived!.tenantId).not.toBe(f.b.tenantId);
      expect(archived!.totalStops).toBe(1);
      expect(archived!.signedStops).toBe(1);
      expect(archived!.completedBy).toBe("Admin A");
      expect((archived!.stops as any)[0].invoiceNumber).toBe("INV-7001");

      // ADMIN 2's Completed tab must not show it.
      const { GET } = await import("@/app/api/trip-sheet/completed/route");
      useSession(adminSession(f.b));
      const bodyB = await (await GET(req("/api/trip-sheet/completed?range=all"))).json();
      expect(bodyB.completed.map((c: any) => c.id)).not.toContain(archived!.id);

      // ADMIN 1's does.
      useSession(adminSession(f.a));
      const bodyA = await (await GET(req("/api/trip-sheet/completed?range=all"))).json();
      expect(bodyA.completed.map((c: any) => c.id)).toContain(archived!.id);

      await db().completedTripSheet.delete({ where: { id: archived!.id } });
    });

    it("is closed to DRIVER sessions", async () => {
      const { GET } = await import("@/app/api/trip-sheet/completed/route");
      useSession(driverSession(f.a));

      const res = await GET(req("/api/trip-sheet/completed"));
      expect(res.status).toBe(403);
    });

    it("the per-day/per-driver report counts only the caller's own scope", async () => {
      const { GET } = await import("@/app/api/dashboard/completions/route");

      // Identical archive rows in both scopes, completed right now, with
      // deliberately different delivery counts so a leak shows up as a number.
      const archive = async (fx: typeof f.a, deliveries: number) =>
        db().completedTripSheet.create({
          data: {
            tripSheetId: `archived-${fx.tenantId}`,
            driverId: fx.driver.id,
            driverName: fx.driver.name,
            regNo: "REG-X",
            sourceFilename: "report.csv",
            uploadedAt: new Date(),
            uploadedBy: fx.admin.id,
            totalStops: deliveries,
            signedStops: deliveries,
            stops: [],
            tenantId: fx.tenantId,
          },
        });

      const rowA = await archive(f.a, 3);
      const rowB = await archive(f.b, 40);

      useSession(adminSession(f.a));
      const body = await (
        await GET(req("/api/dashboard/completions?range=month&tzOffset=0"))
      ).json();

      expect(body.totals.sheets).toBe(1);
      expect(body.totals.deliveries).toBe(3);
      expect(body.byDriver).toHaveLength(1);
      expect(body.byDriver[0].driverId).toBe(f.a.driver.id);
      // B's 40 must not appear in any bucket, including the day columns.
      expect(body.byDay.reduce((s: number, d: { deliveries: number }) => s + d.deliveries, 0)).toBe(3);
      expect(body.sheets.map((s: { id: string }) => s.id)).not.toContain(rowB.id);
      // The driver dropdown is this scope's roster only.
      expect(body.drivers.map((d: { id: string }) => d.id)).toEqual([f.a.driver.id]);

      await db().completedTripSheet.deleteMany({
        where: { id: { in: [rowA.id, rowB.id] } },
      });
    });

    it("the report is closed to DRIVER sessions", async () => {
      const { GET } = await import("@/app/api/dashboard/completions/route");
      useSession(driverSession(f.a));

      const res = await GET(req("/api/dashboard/completions"));
      expect(res.status).toBe(403);
    });

    // ── Resending from the archive ──────────────────────────────────────
    describe("resending a confirmation from the archive", () => {
      const archivedDelivery = (fx: typeof f.a) =>
        db().completedTripSheet.create({
          data: {
            tripSheetId: `resend-${fx.tenantId}`,
            driverId: fx.driver.id,
            driverName: fx.driver.name,
            sourceFilename: "resend.csv",
            uploadedAt: new Date(),
            uploadedBy: fx.admin.id,
            totalStops: 1,
            signedStops: 1,
            stops: [
              {
                stopNumber: 1,
                invoiceNumber: "INV-RESEND",
                customerName: "Shared Name Traders",
                address: "1 Resend Rd",
                nop: 1,
                signedAt: new Date().toISOString(),
                emailStatus: "FAILED",
              },
            ],
            tenantId: fx.tenantId,
          },
        });

      it("another ADMIN's archive is a 404, and their customer is never emailed", async () => {
        const { POST } = await import("@/app/api/trip-sheet/completed/[id]/resend/route");
        const rowB = await archivedDelivery(f.b);
        const contactB = await db().contact.create({
          data: {
            companyName: "Shared Name Traders",
            email: "b-customer@example.com",
            tenantId: f.b.tenantId,
          },
        });

        useSession(adminSession(f.a));
        const res = await POST(
          req(`/api/trip-sheet/completed/${rowB.id}/resend`, {
            method: "POST",
            body: { stopNumber: 1 },
          }),
          params({ id: rowB.id })
        );
        expect(res.status).toBe(404);
        expect(sentEmails).toHaveLength(0);
        expect(await db().archivedEmailResend.count({ where: { completedTripSheetId: rowB.id } })).toBe(0);

        await db().completedTripSheet.delete({ where: { id: rowB.id } });
        await db().contact.delete({ where: { id: contactB.id } });
      });

      it("resolves the recipient in the caller's own scope, and stops at three", async () => {
        const { POST } = await import("@/app/api/trip-sheet/completed/[id]/resend/route");
        const rowA = await archivedDelivery(f.a);
        // The same company name in both scopes: only A's address may be used.
        const contacts = await Promise.all([
          db().contact.create({
            data: { companyName: "Shared Name Traders", email: "a-customer@example.com", tenantId: f.a.tenantId },
          }),
          db().contact.create({
            data: { companyName: "Shared Name Traders", email: "b-customer@example.com", tenantId: f.b.tenantId },
          }),
        ]);

        useSession(adminSession(f.a));
        const resend = () =>
          POST(
            req(`/api/trip-sheet/completed/${rowA.id}/resend`, {
              method: "POST",
              body: { stopNumber: 1 },
            }),
            params({ id: rowA.id })
          );

        for (let i = 1; i <= 3; i++) {
          const res = await resend();
          expect(res.status).toBe(200);
          expect((await res.json()).used).toBe(i);
        }
        const fourth = await resend();
        expect(fourth.status).toBe(429);

        expect(sentEmails).toHaveLength(3);
        expect(sentEmails.every((e) => e.to === "a-customer@example.com")).toBe(true);

        // The database holds the line too, not just the route.
        await expect(
          db().archivedEmailResend.create({
            data: {
              completedTripSheetId: rowA.id,
              stopNumber: 1,
              attempt: 4,
              recipient: "x@example.com",
              tenantId: f.a.tenantId,
            },
          })
        ).rejects.toThrow();

        // Resends are reported back on A's archive, and the rows go with it.
        const { GET } = await import("@/app/api/trip-sheet/completed/route");
        const body = await (await GET(req("/api/trip-sheet/completed?range=all"))).json();
        const sheet = body.completed.find((c: any) => c.id === rowA.id);
        expect(sheet.stops[0].resends).toBe(3);

        await db().completedTripSheet.delete({ where: { id: rowA.id } });
        expect(await db().archivedEmailResend.count({ where: { completedTripSheetId: rowA.id } })).toBe(0);
        await db().contact.deleteMany({ where: { id: { in: contacts.map((c) => c.id) } } });
      });

      it("a resend row cannot point at another scope's archive", async () => {
        const rowB = await archivedDelivery(f.b);
        await expect(
          db().archivedEmailResend.create({
            data: {
              completedTripSheetId: rowB.id,
              stopNumber: 1,
              attempt: 1,
              recipient: "x@example.com",
              tenantId: f.a.tenantId,
            },
          })
        ).rejects.toThrow();
        await db().completedTripSheet.delete({ where: { id: rowB.id } });
      });

      it("is closed to DRIVER sessions", async () => {
        const { POST } = await import("@/app/api/trip-sheet/completed/[id]/resend/route");
        const rowA = await archivedDelivery(f.a);
        useSession(driverSession(f.a));
        const res = await POST(
          req(`/api/trip-sheet/completed/${rowA.id}/resend`, {
            method: "POST",
            body: { stopNumber: 1 },
          }),
          params({ id: rowA.id })
        );
        expect(res.status).toBe(403);
        expect(sentEmails).toHaveLength(0);
        await db().completedTripSheet.delete({ where: { id: rowA.id } });
      });
    });
  });

  // ── Delivery confirmation email ──────────────────────────────────────
  describe("delivery confirmation email", () => {
    /**
     * Every test here drives a seeded stop through a different email state, and
     * earlier suites now genuinely attempt a send when they sign one. Resetting
     * up front rather than cleaning up afterwards means a failing assertion
     * reports its own problem instead of cascading into the next test.
     */
    beforeEach(async () => {
      for (const stop of [f.a.stop, f.b.stop]) {
        await db().stop.update({
          where: { id: stop.id },
          data: {
            status: "PENDING",
            signedAt: null,
            contactId: null,
            emailStatus: "NOT_SENT",
            emailSentAt: null,
            emailLastAttemptAt: null,
            emailError: null,
            emailAttempts: 0,
          },
        });
      }
    });

    it("cannot be sent to another scope's customer", async () => {
      const { POST } = await import("@/app/api/invoices/[id]/notify/route");

      await db().stop.update({
        where: { id: f.b.stop.id },
        data: { status: "SIGNED", signedAt: new Date(), contactId: f.b.contact.id },
      });

      useSession(adminSession(f.a));
      const res = await POST(
        req(`/api/invoices/${f.b.stop.id}/notify`, {
          method: "POST",
          body: { driverName: "Jane Delivery" },
        }),
        params({ id: f.b.stop.id })
      );

      // 404, never 403 — a 403 would confirm the stop exists somewhere else.
      expect(res.status).toBe(404);

      // No mail was addressed to B's customer, and nothing was recorded against
      // B's stop.
      expect(sentEmails).toHaveLength(0);
      const after = await db().stop.findUnique({ where: { id: f.b.stop.id } });
      expect(after?.emailAttempts).toBe(0);
      expect(after?.emailStatus).toBe("NOT_SENT");
    });

    it("a stop with no contact email is parked for the dispatcher, not retried forever", async () => {
      const { sendStopDeliveryConfirmation } = await import("@/lib/delivery-notify");

      await db().stop.update({
        where: { id: f.a.stop.id },
        data: { status: "SIGNED", signedAt: new Date(), contactId: null },
      });

      const result = await sendStopDeliveryConfirmation(f.a.tenantId, f.a.stop.id);
      expect(result.outcome).toBe("no_email");
      expect(result.sent).toBe(false);

      const row = await db().stop.findUnique({ where: { id: f.a.stop.id } });
      expect(row?.emailStatus).toBe("NO_EMAIL");
      // No claim was taken, so nothing counted as an attempt.
      expect(row?.emailAttempts).toBe(0);
    });

    it("an unsigned stop is never emailed", async () => {
      const { sendStopDeliveryConfirmation } = await import("@/lib/delivery-notify");

      const result = await sendStopDeliveryConfirmation(f.a.tenantId, f.a.stop.id);
      expect(result.outcome).toBe("not_signed");

      const row = await db().stop.findUnique({ where: { id: f.a.stop.id } });
      expect(row?.emailAttempts).toBe(0);
    });

    it("a claim already in flight is not sent a second time", async () => {
      const { sendStopDeliveryConfirmation } = await import("@/lib/delivery-notify");

      // Exactly the state the automatic send leaves behind while it works: a
      // fresh SENDING claim. A dispatcher pressing Send at this moment must not
      // put a second copy in the customer's inbox.
      await db().stop.update({
        where: { id: f.a.stop.id },
        data: {
          status: "SIGNED",
          signedAt: new Date(),
          contactId: f.a.contact.id,
          emailStatus: "SENDING",
          emailLastAttemptAt: new Date(),
          emailAttempts: 1,
        },
      });

      const result = await sendStopDeliveryConfirmation(f.a.tenantId, f.a.stop.id, {
        force: true,
      });
      expect(result.outcome).toBe("in_flight");
      expect(sentEmails).toHaveLength(0);

      const row = await db().stop.findUnique({ where: { id: f.a.stop.id } });
      expect(row?.emailAttempts).toBe(1);
    });

    it("a stale claim is recoverable — a crashed attempt does not strand a stop", async () => {
      const { sendStopDeliveryConfirmation } = await import("@/lib/delivery-notify");

      await db().stop.update({
        where: { id: f.a.stop.id },
        data: {
          status: "SIGNED",
          signedAt: new Date(),
          contactId: f.a.contact.id,
          emailStatus: "SENDING",
          // Older than the lease: whatever held this is not coming back.
          emailLastAttemptAt: new Date(Date.now() - 10 * 60 * 1000),
          emailAttempts: 1,
        },
      });

      const result = await sendStopDeliveryConfirmation(f.a.tenantId, f.a.stop.id);
      expect(result.outcome).toBe("sent");

      // Addressed to this scope's contact, not the identically-named one in B.
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].to).toBe("acme-a@example.test");

      const row = await db().stop.findUnique({ where: { id: f.a.stop.id } });
      expect(row?.emailAttempts).toBe(2);
      expect(row?.emailStatus).toBe("SENT");
      expect(row?.emailSentAt).not.toBeNull();
    });
  });

  // ── Contacts added after a delivery was already signed ────────────────
  /**
   * Stop.contactId used to be written only when a trip sheet was deployed, so a
   * customer who was not yet in Contacts left the delivery unreachable: marked
   * "no address on file", and un-rescuable, because the send path resolves the
   * recipient through Stop.contact and therefore just re-marked it. Adding the
   * contact now repairs the link.
   */
  describe("rescuing a delivery whose contact arrived late", () => {
    /** A signed delivery for a company that does not exist in Contacts yet. */
    async function orphanSignedStop(
      fx: Fixtures["a"],
      customerName: string,
      signedAt: Date
    ) {
      return db().stop.create({
        data: {
          stopNumber: 90,
          invoiceNumber: `INV-ORPHAN-${fx.tenantId.slice(0, 6)}`,
          customerName,
          address: "Somewhere",
          tripSheetId: fx.tripSheet.id,
          tenantId: fx.tenantId,
          status: "SIGNED",
          signedAt,
          contactId: null,
          emailStatus: "NO_EMAIL",
        },
        select: { id: true },
      });
    }

    beforeEach(() => {
      sentEmails.length = 0;
    });

    it("links the stop and re-arms it once the customer is added", async () => {
      const { POST } = await import("@/app/api/contacts/route");
      const stop = await orphanSignedStop(f.a, "Late Arrival Ltd", new Date());

      useSession(adminSession(f.a));
      const res = await POST(
        req("/api/contacts", {
          method: "POST",
          body: { companyName: "Late Arrival Ltd", email: "late@example.test" },
        })
      );
      expect(res.status).toBe(201);

      const body = await res.json();
      expect(body.relinked.nowSendable).toBe(1);
      expect(body.relinked.sendableStopIds).toContain(stop.id);

      const row = await db().stop.findUnique({ where: { id: stop.id } });
      expect(row?.contactId).toBe(body.id);
      // NO_EMAIL was a statement about the world, and the world changed.
      expect(row?.emailStatus).toBe("NOT_SENT");
      expect(row?.emailRelinkedAt).not.toBeNull();

      await db().stop.delete({ where: { id: stop.id } });
    });

    it("the rescued delivery can then actually be sent — the old dead end", async () => {
      const { POST: createContact } = await import("@/app/api/contacts/route");
      const { POST: notify } = await import("@/app/api/invoices/[id]/notify/route");
      const stop = await orphanSignedStop(f.a, "Second Chance Co", new Date());

      useSession(adminSession(f.a));
      await createContact(
        req("/api/contacts", {
          method: "POST",
          body: { companyName: "Second Chance Co", email: "second@example.test" },
        })
      );

      // Before the fix this returned {skipped: true, reason: 'No email on file'}
      // however many times it was pressed.
      const res = await notify(
        req(`/api/invoices/${stop.id}/notify`, { method: "POST", body: {} }),
        params({ id: stop.id })
      );
      const body = await res.json();

      expect(body.success).toBe(true);
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].to).toBe("second@example.test");

      await db().stop.delete({ where: { id: stop.id } });
    });

    it("never reaches across scopes to link another ADMIN's stop", async () => {
      const { POST } = await import("@/app/api/contacts/route");
      // Both scopes have a signed delivery for an identically named company —
      // the normal case, since these are real trading names.
      const stopA = await orphanSignedStop(f.a, "Shared Name Ltd", new Date());
      const stopB = await orphanSignedStop(f.b, "Shared Name Ltd", new Date());

      useSession(adminSession(f.a));
      const body = await (
        await POST(
          req("/api/contacts", {
            method: "POST",
            body: { companyName: "Shared Name Ltd", email: "shared-a@example.test" },
          })
        )
      ).json();

      expect(body.relinked.sendableStopIds).toEqual([stopA.id]);

      // B's identically-named delivery is untouched: still unlinked, still
      // NO_EMAIL, and pointed at nothing in A's scope.
      const rowB = await db().stop.findUnique({ where: { id: stopB.id } });
      expect(rowB?.contactId).toBeNull();
      expect(rowB?.emailStatus).toBe("NO_EMAIL");
      expect(rowB?.emailRelinkedAt).toBeNull();

      await db().stop.deleteMany({ where: { id: { in: [stopA.id, stopB.id] } } });
    });

    it("surfaces a rescued delivery in the queue however old it is", async () => {
      const { GET } = await import("@/app/api/dashboard/route");
      const { POST } = await import("@/app/api/contacts/route");

      // Signed well beyond the untried-queue age bound. Without the exemption
      // the repair would be invisible and the customer never confirmed.
      const longAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
      const stop = await orphanSignedStop(f.a, "Ancient Delivery Co", longAgo);

      useSession(adminSession(f.a));
      await POST(
        req("/api/contacts", {
          method: "POST",
          body: { companyName: "Ancient Delivery Co", email: "ancient@example.test" },
        })
      );

      const body = await (await GET(req("/api/dashboard?tzOffset=0"))).json();
      const queued = body.emails.queue.find(
        (q: { stopId: string }) => q.stopId === stop.id
      );

      expect(queued).toBeDefined();
      expect(queued.sendable).toBe(true);
      expect(queued.relinked).toBe(true);
      expect(queued.recipient).toBe("ancient@example.test");

      await db().stop.delete({ where: { id: stop.id } });
    });

    it("leaves a stop alone when the new contact has no address either", async () => {
      const { POST } = await import("@/app/api/contacts/route");
      const stop = await orphanSignedStop(f.a, "No Address Ltd", new Date());

      useSession(adminSession(f.a));
      const body = await (
        await POST(
          req("/api/contacts", {
            method: "POST",
            // Added, but nobody filled in an email — the delivery is still stuck.
            body: { companyName: "No Address Ltd", phone: "+27 11 555 0000" },
          })
        )
      ).json();

      expect(body.relinked.nowSendable).toBe(0);

      const row = await db().stop.findUnique({ where: { id: stop.id } });
      // Linked, so editing the contact later is enough to finish the job...
      expect(row?.contactId).toBe(body.id);
      // ...but still correctly reported as having nowhere to send.
      expect(row?.emailStatus).toBe("NO_EMAIL");
      expect(row?.emailRelinkedAt).toBeNull();

      await db().stop.delete({ where: { id: stop.id } });
    });
  });

  // ── Missing invoices on deploy ───────────────────────────────────────
  //
  // A stop is never deployed without its invoice PDF: the signature is embedded
  // ON the invoice, so a stop without one leaves no physical record of the
  // delivery. These tests hold that as a rule rather than a prompt — it cannot
  // be switched off by a request, and it is decided inside the caller's own
  // scope, against the caller's own invoice folder.
  //
  // The stubbed Graph returns an empty folder to everyone, so every invoice
  // named on a sheet is missing here. That is the case under test.
  describe("missing invoices", () => {
    const deployForm = (
      driverName: string,
      extra: Record<string, string> = {}
    ) => {
      const form = new FormData();
      form.append("file", tripSheetCsv(driverName, "INV-2001"));
      form.append("action", "deploy");
      for (const [key, value] of Object.entries(extra)) form.append(key, value);
      return form;
    };

    it("refuses the deploy and writes nothing", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const before = await db().tripSheet.count({
        where: { tenantId: f.a.tenantId },
      });

      const res = await POST(
        formReq("/api/trip-sheet", deployForm(f.a.driver.name))
      );
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.code).toBe("MISSING_INVOICES");
      expect(
        body.missingInvoices.map((m: { invoiceNumber: string }) => m.invoiceNumber)
      ).toEqual(["INV-2001"]);

      expect(
        await db().tripSheet.count({ where: { tenantId: f.a.tenantId } })
      ).toBe(before);
    });

    it("cannot be overridden from the request", async () => {
      // There is deliberately no escape hatch. If this test ever fails,
      // someone has reintroduced one — see CLAUDE.md, "Missing Invoices".
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const overrideAttempts: Record<string, string>[] = [
        { allowMissing: "true" },
        { allowMissing: "1" },
        { force: "true" },
      ];

      for (const extra of overrideAttempts) {
        const res = await POST(
          formReq("/api/trip-sheet", deployForm(f.a.driver.name, extra))
        );
        expect(res.status).toBe(409);
      }
    });

    it("lets the deploy through once the stop is skipped", async () => {
      // Skipping drops the stop from the run entirely, so nothing goes out
      // unrecorded — which is why it is an acceptable way past the gate.
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.a));

      const res = await POST(
        formReq(
          "/api/trip-sheet",
          deployForm(f.a.driver.name, {
            skipInvoices: JSON.stringify(["INV-2001"]),
          })
        )
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.deployed).toBe(true);
      expect(body.totalStops).toBe(0);
    });

    it("decides the gate in the caller's own scope", async () => {
      // Both scopes have a driver of this name and a stop with this invoice
      // number, so the refusal can only name the right driver by scoping.
      const { POST } = await import("@/app/api/trip-sheet/route");
      useSession(adminSession(f.b));

      const res = await POST(
        formReq("/api/trip-sheet", deployForm(f.b.driver.name))
      );
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.missingInvoices).toHaveLength(1);
      expect(body.missingInvoices[0].driverName).toBe(f.b.driver.name);

      // B being refused wrote nothing into A.
      expect(
        await db().tripSheet.count({ where: { tenantId: f.a.tenantId } })
      ).toBe(1);
    });
  });

  // ── Already on a live run (the double deploy) ────────────────────────
  //
  // ts-103573 was deployed to the same driver twice, 51s apart: nothing
  // checked whether the sheet's deliveries were already out. Each test gets
  // its own live stop — the shared fixture stop may have been signed by then.
  describe("already on a live run", () => {
    const sheet = (driverName: string, invoiceNumber: string, extra: Record<string, string> = {}) => {
      const form = new FormData();
      form.append("file", tripSheetCsv(driverName, invoiceNumber));
      for (const [key, value] of Object.entries(extra)) form.append(key, value);
      return form;
    };
    const liveStop = (fx: typeof f.a, invoiceNumber: string) =>
      db().stop.create({
        data: {
          tripSheetId: fx.tripSheet.id,
          stopNumber: 90,
          customerName: "Acme Trading",
          address: "1 Test Street",
          invoiceNumber,
          tenantId: fx.tenantId,
        },
        select: { id: true },
      });

    it("the preview names it, and the deploy refuses it, writing nothing", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      const stop = await liveStop(f.a, "INV-7700");
      try {
        useSession(adminSession(f.a));
        const preview = await (await POST(formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7700")))).json();
        expect(preview.preview.alreadyOnRun).toEqual([
          expect.objectContaining({ invoiceNumber: "INV-7700", driverName: f.a.driver.name, sourceFilename: "route-a.csv" }),
        ]);

        const before = await db().tripSheet.count({ where: { tenantId: f.a.tenantId } });
        const res = await POST(formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7700", { action: "deploy" })));
        const body = await res.json();
        expect(res.status).toBe(409);
        expect(body.code).toBe("ALREADY_ON_RUN");
        expect(body.alreadyOnRun.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual(["INV-7700"]);
        expect(await db().tripSheet.count({ where: { tenantId: f.a.tenantId } })).toBe(before);
        expect(await db().stop.count({ where: { tenantId: f.a.tenantId, invoiceNumber: "INV-7700" } })).toBe(1);
      } finally {
        await db().stop.delete({ where: { id: stop.id } });
      }
    });

    it("skipping it gets past this gate (the missing-PDF gate still applies)", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      const stop = await liveStop(f.a, "INV-7700");
      try {
        useSession(adminSession(f.a));
        const res = await POST(
          formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7700", {
            action: "deploy",
            skipInvoices: JSON.stringify(["INV-7700"]),
          }))
        );
        expect(res.status).toBe(200);
        expect((await res.json()).totalStops).toBe(0);
      } finally {
        await db().stop.delete({ where: { id: stop.id } });
      }
    });

    it("another scope's live run never counts — not in the preview, not at deploy", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      const stop = await liveStop(f.b, "INV-7701");
      try {
        useSession(adminSession(f.a));
        const preview = await (await POST(formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7701")))).json();
        expect(preview.preview.alreadyOnRun).toEqual([]);

        // A's deploy goes on to A's own gates (no PDF here), never B's run.
        const body = await (await POST(formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7701", { action: "deploy" })))).json();
        expect(body.code).toBe("MISSING_INVOICES");
        expect(JSON.stringify(body)).not.toContain(f.b.tripSheet.id);

        // And B sees its own.
        useSession(adminSession(f.b));
        const forB = await (await POST(formReq("/api/trip-sheet", sheet(f.b.driver.name, "INV-7701")))).json();
        expect(forB.preview.alreadyOnRun).toHaveLength(1);
      } finally {
        await db().stop.delete({ where: { id: stop.id } });
      }
    });

    it("a signed stop on a live run is left to the already-signed check", async () => {
      const { POST } = await import("@/app/api/trip-sheet/route");
      const stop = await liveStop(f.a, "INV-7702");
      await db().stop.update({ where: { id: stop.id }, data: { status: "SIGNED", signedAt: new Date() } });
      try {
        useSession(adminSession(f.a));
        const preview = await (await POST(formReq("/api/trip-sheet", sheet(f.a.driver.name, "INV-7702")))).json();
        expect(preview.preview.alreadyOnRun).toEqual([]);
        expect(preview.preview.alreadySigned.map((s: { invoiceNumber: string }) => s.invoiceNumber)).toContain("INV-7702");
      } finally {
        await db().stop.delete({ where: { id: stop.id } });
      }
    });
  });

  // ── Invoice upload ───────────────────────────────────────────────────
  //
  // Uploading is how a dispatcher resolves a missing invoice, so it writes into
  // the invoice folder the parser reads from. Which folder that is must come
  // from the session and nothing else.
  describe("invoice upload", () => {
    it("tells each ADMIN only their own destination", async () => {
      const { GET } = await import("@/app/api/invoices/upload/route");

      useSession(adminSession(f.a));
      const a = await (await GET(req("/api/invoices/upload"))).json();

      useSession(adminSession(f.b));
      const b = await (await GET(req("/api/invoices/upload"))).json();

      expect(a.destination).toContain("Invoices-A");
      expect(a.destination).not.toContain("Invoices-B");
      expect(b.destination).toContain("Invoices-B");
      expect(b.destination).not.toContain("Invoices-A");
    });

    it("is closed to drivers", async () => {
      const { POST } = await import("@/app/api/invoices/upload/route");
      useSession(driverSession(f.a));

      const form = new FormData();
      form.append("file", pdfFile("INV-3001.pdf"));

      expect((await POST(formReq("/api/invoices/upload", form))).status).toBe(403);
    });

    it("writes with the caller's own token, into the caller's own folder", async () => {
      const { POST } = await import("@/app/api/invoices/upload/route");
      useSession(adminSession(f.a));

      const form = new FormData();
      form.append("file", pdfFile("INV-3001.pdf"));
      // The stub answers 200 to everything, so the existence probe would read
      // as a clash. Overwrite takes the test past it, to the write itself.
      form.append("overwrite", "true");

      expect((await POST(formReq("/api/invoices/upload", form))).status).toBe(200);

      const writes = graphCalls.filter((c) => c.url.includes("/content"));
      expect(writes.length).toBeGreaterThan(0);
      for (const call of writes) {
        expect(call.token).toBe("access-token-A");
        expect(call.url).toContain("invoice-folder-A");
        expect(call.url).not.toContain("invoice-folder-B");
      }
    });

    it("names the saved file after the invoice number, not the upload", async () => {
      // Matching is by filename, so a scan stored under its camera name would
      // leave the stop exactly as unmatched as it was.
      const { POST } = await import("@/app/api/invoices/upload/route");
      useSession(adminSession(f.a));

      const form = new FormData();
      form.append("file", pdfFile("scan_0042.pdf"));
      form.append("invoiceNumber", "INV-2001");
      form.append("overwrite", "true");

      const body = await (
        await POST(formReq("/api/invoices/upload", form))
      ).json();

      expect(body.filename).toBe("INV-2001.pdf");
    });

    it("refuses a non-PDF however it is named, without reaching Graph", async () => {
      const { POST } = await import("@/app/api/invoices/upload/route");
      useSession(adminSession(f.a));

      const form = new FormData();
      form.append(
        "file",
        new File([Buffer.from("PK a zip in disguise")], "INV-4.pdf", {
          type: "application/pdf",
        })
      );

      expect((await POST(formReq("/api/invoices/upload", form))).status).toBe(400);
      expect(graphCalls.filter((c) => c.url.includes("/content"))).toHaveLength(0);
    });
  });

  // ── Invoice registry ────────────────────────────────────────────────
  describe("invoice registry", () => {
    it("an upload registers the invoice in the uploader's scope only", async () => {
      const { POST } = await import("@/app/api/invoices/upload/route");
      useSession(adminSession(f.a));

      const form = new FormData();
      form.append("file", pdfFile("scan.pdf"));
      form.append("invoiceNumber", "INV-2026-7001");
      form.append("overwrite", "true");
      expect((await POST(formReq("/api/invoices/upload", form))).status).toBe(200);

      const inA = await db().invoice.findFirst({
        where: { tenantId: f.a.tenantId, invoiceNoNormalized: "7001" },
      });
      expect(inA).toMatchObject({ pdfFilename: "INV-2026-7001.pdf", isStub: false });
      expect(
        await db().invoice.count({ where: { tenantId: f.b.tenantId, invoiceNoNormalized: "7001" } })
      ).toBe(0);
    });

    it("the same invoice number is a separate record per scope", async () => {
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const a = await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8800" }], null);
      const b = await ensureInvoices(f.b.tenantId, [{ invoiceNo: "IV-8800" }], null);

      expect(a.get("8800")).toBeDefined();
      expect(b.get("8800")).toBeDefined();
      expect(a.get("8800")).not.toBe(b.get("8800"));
    });

    it("ADMIN 2 correcting ADMIN 1's invoice by id gets 404 and changes nothing", async () => {
      const { PATCH } = await import("@/app/api/invoice-records/[id]/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const id = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8801", customerName: "Acme Trading" }], null)).get("8801")!;

      useSession(adminSession(f.b));
      const res = await PATCH(
        req(`/api/invoice-records/${id}`, { method: "PATCH", body: { customerName: "Hijacked" } }),
        params({ id })
      );
      expect(res.status).toBe(404);
      expect((await db().invoice.findUnique({ where: { id } }))?.customerName).toBe("Acme Trading");
    });

    it("lets the owner correct it, marks the date MANUAL, and is closed to drivers", async () => {
      const { PATCH } = await import("@/app/api/invoice-records/[id]/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const id = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8802" }], null)).get("8802")!;

      useSession(driverSession(f.a));
      expect(
        (await PATCH(req(`/api/invoice-records/${id}`, { method: "PATCH", body: { invoiceDate: "2026-10-14" } }), params({ id }))).status
      ).toBe(403);

      useSession(adminSession(f.a));
      const res = await PATCH(
        req(`/api/invoice-records/${id}`, { method: "PATCH", body: { invoiceDate: "14/10/2026" } }),
        params({ id })
      );
      expect(res.status).toBe(200);
      const row = await db().invoice.findUnique({ where: { id } });
      expect(row?.invoiceDate?.toISOString().slice(0, 10)).toBe("2026-10-14");
      expect(row?.headerSource).toBe("MANUAL");
    });

    it("bulk correction: another scope's invoices are never read or written; each row is conditional on what the grid showed", async () => {
      const bulk = await import("@/app/api/invoice-records/bulk/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const ids = await ensureInvoices(
        f.a.tenantId,
        [
          { invoiceNo: "IV-8810", customerName: "Acme Trading" },
          { invoiceNo: "IV-8811", customerName: "Beta Spares" },
        ],
        null
      );
      const [a1, a2] = [ids.get("8810")!, ids.get("8811")!];
      const post = (edits: object[]) => bulk.POST(req("/api/invoice-records/bulk", { method: "POST", body: { edits } }));

      // B: A's ids read as nothing, and every write is not found.
      useSession(adminSession(f.b));
      expect((await (await bulk.GET(req(`/api/invoice-records/bulk?ids=${a1},${a2}`))).json()).rows).toEqual([]);
      const theirs = await (await post([{ id: a1, original: { customerName: "Acme Trading" }, changes: { customerName: "Hijacked" } }])).json();
      expect(theirs.results).toEqual([expect.objectContaining({ id: a1, outcome: "not_found" })]);
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a1 } })).customerName).toBe("Acme Trading");
      useSession(driverSession(f.a));
      expect((await bulk.GET(req(`/api/invoice-records/bulk?ids=${a1}`))).status).toBe(403);
      expect((await post([])).status).toBe(403);

      useSession(adminSession(f.a));
      const rows = (await (await bulk.GET(req(`/api/invoice-records/bulk?ids=${a2},${a1}`))).json()).rows;
      expect(rows.map((r: { id: string }) => r.id)).toEqual([a2, a1]);
      expect(rows[1].values).toEqual({ invoiceDate: "", customerName: "Acme Trading", deliverToName: "", billToName: "" });

      // A trip sheet renames a2's customer after the grid opened.
      await db().invoice.update({ where: { id: a2 }, data: { customerName: "Beta Spares (Pty) Ltd" } });
      const res = await post([
        { id: a1, original: rows[1].values, changes: { invoiceDate: "2026-11-30", deliverToName: "Acme Trading" } },
        { id: a2, original: rows[0].values, changes: { customerName: "Beta" } },
        { id: "not-an-invoice", original: {}, changes: { customerName: "X" } },
      ]);
      expect(res.status).toBe(200);
      const { results } = await res.json();
      expect(results.map((r: { outcome: string }) => r.outcome)).toEqual(["saved", "changed", "not_found"]);
      expect(results[1].values.customerName).toBe("Beta Spares (Pty) Ltd");

      expect(await db().invoice.findUniqueOrThrow({ where: { id: a1 } })).toMatchObject({ deliverToName: "Acme Trading", headerSource: "MANUAL" });
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a1 } })).invoiceDate?.toISOString().slice(0, 10)).toBe("2026-11-30");
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a2 } })).customerName).toBe("Beta Spares (Pty) Ltd");

      // A date that is not one: refused for that row only.
      const bad = await (await post([{ id: a2, original: { invoiceDate: "" }, changes: { invoiceDate: "31/02/2026" } }])).json();
      expect(bad.results).toEqual([expect.objectContaining({ outcome: "invalid", field: "invoiceDate" })]);

      // A trip sheet's name with a double space is not "changed meanwhile".
      await db().invoice.update({ where: { id: a2 }, data: { customerName: "BETA  SPARES" } });
      const spaced = (await (await bulk.GET(req(`/api/invoice-records/bulk?ids=${a2}`))).json()).rows[0];
      expect(spaced.values.customerName).toBe("BETA  SPARES");
      const fixed = await (await post([{ id: a2, original: spaced.values, changes: { customerName: "Beta Spares" } }])).json();
      expect(fixed.results).toEqual([expect.objectContaining({ outcome: "saved" })]);
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a2 } })).customerName).toBe("Beta Spares");

      // The one-invoice form changing only the customer still marks the read
      // fields it sent as shown a person's.
      const { PATCH } = await import("@/app/api/invoice-records/[id]/route");
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a2 } })).headerSource).toBeNull();
      const confirmed = await PATCH(
        req(`/api/invoice-records/${a2}`, { method: "PATCH", body: { customerName: "Beta Spares Ltd", deliverToName: "", billToName: "" } }),
        params({ id: a2 })
      );
      expect(confirmed.status).toBe(200);
      expect(await db().invoice.findUniqueOrThrow({ where: { id: a2 } })).toMatchObject({ customerName: "Beta Spares Ltd", headerSource: "MANUAL" });

      // A bulk row ticked "right as shown" leaves the misread list with nothing changed.
      const a3 = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8812", customerName: "Gamma" }], null)).get("8812")!;
      await db().invoice.update({ where: { id: a3 }, data: { headerSource: "TEXT" } });
      const asShown = (await (await bulk.GET(req(`/api/invoice-records/bulk?ids=${a3}`))).json()).rows[0];
      expect(asShown.note).toBe("No date was read");
      const ok = await (await post([{ id: a3, original: asShown.values, changes: {}, confirm: true }])).json();
      expect(ok.results).toEqual([expect.objectContaining({ outcome: "saved" })]);
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a3 } })).headerSource).toBe("MANUAL");
      // Without the tick, nothing to change is nothing done.
      const a4 = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8813", customerName: "Delta" }], null)).get("8813")!;
      await db().invoice.update({ where: { id: a4 }, data: { headerSource: "TEXT" } });
      const untouched = (await (await bulk.GET(req(`/api/invoice-records/bulk?ids=${a4}`))).json()).rows[0];
      expect((await (await post([{ id: a4, original: untouched.values, changes: {} }])).json()).results).toEqual([
        expect.objectContaining({ outcome: "unchanged" }),
      ]);
      expect((await db().invoice.findUniqueOrThrow({ where: { id: a4 } })).headerSource).toBe("TEXT");
    });

    it("reads an invoice's lines once, in the owner's scope only", async () => {
      const { creditNotePdf } = await import("./helpers/credit-note-fixture");
      const upload = (await import("@/app/api/invoices/upload/route")).POST;
      const lines = await import("@/app/api/invoice-records/[id]/lines/route");
      useSession(adminSession(f.a));

      const pdf = await creditNotePdf({ layout: "CR-407710", documentTitle: "TAX INVOICE", creditNo: "634573", invoiceNo: null });
      const form = new FormData();
      form.append("file", new File([new Uint8Array(pdf)], "scan.pdf", { type: "application/pdf" }));
      form.append("invoiceNumber", "IV-634573");
      form.append("overwrite", "true");
      expect((await upload(formReq("/api/invoices/upload", form))).status).toBe(200);
      const id = (await db().invoice.findFirst({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: "634573" } }))!.id;

      // Another scope's id is 404 on both verbs, and a driver is not office.
      useSession(adminSession(f.b));
      expect((await lines.GET(req(`/api/invoice-records/${id}/lines`), params({ id }))).status).toBe(404);
      expect((await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).status).toBe(403);
      expect(await db().invoice.findUnique({ where: { id }, select: { linesAttempts: true } })).toEqual({ linesAttempts: 0 });

      // The scope's OneDrive serves the file — through its own token only.
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      const downloads: (string | null)[] = [];
      fetchMock.mockImplementation(async (url: any, init: any) => {
        if (!String(url).includes("/content")) return original(url, init);
        downloads.push(init?.headers?.Authorization ?? null);
        return new Response(new Uint8Array(pdf), { status: 200, headers: { "Content-Type": "application/pdf" } });
      });
      useSession(adminSession(f.a));
      let first;
      try {
        first = await (await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).json();
      } finally {
        fetchMock.mockImplementation(original);
      }
      expect(first.error).toBeNull();
      expect(downloads).toEqual(["Bearer access-token-A"]);
      expect(first).toMatchObject({ outcome: "READ", status: "OK", source: "TEXT", issues: [], stale: false });
      expect(first.lines.map((l: { itemCode: string; qty: number }) => [l.itemCode, l.qty])).toEqual([
        ["220740I", 1],
        ["431456M", 1],
        ["0986AH0250", 2],
      ]);
      expect(await db().invoiceLine.count({ where: { invoiceId: id, tenantId: f.a.tenantId } })).toBe(3);
      // One download filled the unread header too.
      const row = await db().invoice.findUnique({ where: { id } });
      expect(row?.headerSource).toBe("TEXT");
      expect(row?.invoiceDate?.toISOString().slice(0, 10)).toBe("2025-11-25");

      // The same file is never read twice.
      const again = await (await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).json();
      expect(again.outcome).toBe("CACHED");
      expect((await db().invoice.findUnique({ where: { id } }))?.linesAttempts).toBe(1);

      // Lines typed by hand are never replaced by an ordinary read.
      await db().invoice.update({ where: { id }, data: { linesSource: "MANUAL" } });
      const unforced = await (await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).json();
      expect(unforced.outcome).toBe("MANUAL");
      expect((await db().invoice.findUnique({ where: { id } }))?.linesAttempts).toBe(1);
    });

    it("lets the office type an invoice's lines in, in its own scope only", async () => {
      const lines = await import("@/app/api/invoice-records/[id]/lines/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const id = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8804" }], null)).get("8804")!;
      // A stub: no PDF to read, so the lines can only be typed in.
      await db().invoice.update({ where: { id }, data: { pdfFilename: null, isStub: true } });
      const put = (body: unknown) => lines.PUT(req(`/api/invoice-records/${id}/lines`, { method: "PUT", body }), params({ id }));
      const typed = [
        { itemCode: "220788", description: "30A MINI FUSE", qty: "10", uom: "EACH", nett: 125 },
        { itemCode: "", description: "", qty: "" },
        { itemCode: "618ABG", description: "BATTERY", qty: 1 },
      ];

      useSession(adminSession(f.b));
      expect((await put({ lines: typed, basedOn: null })).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await put({ lines: typed, basedOn: null })).status).toBe(403);
      expect(await db().invoiceLine.count({ where: { invoiceId: id } })).toBe(0);

      useSession(adminSession(f.a));
      expect((await put({ lines: [{ description: "X", qty: 0 }], basedOn: null })).status).toBe(400);
      expect((await put({ lines: typed })).status).toBe(400); // basedOn is required

      const saved = await put({ lines: typed, basedOn: null });
      expect(saved.status).toBe(200);
      const view = await saved.json();
      expect(view).toMatchObject({ outcome: "SAVED", status: "OK", source: "MANUAL", issues: [] });
      expect(view.lines.map((l: { lineNo: number; itemCode: string; qty: number }) => [l.lineNo, l.itemCode, l.qty])).toEqual([
        [1, "220788", 10],
        [2, "618ABG", 1],
      ]);
      // Written in the owner's scope; nothing priced is a column to write.
      const rows = await db().invoiceLine.findMany({ where: { invoiceId: id }, orderBy: { lineNo: "asc" } });
      expect(rows.every((r) => r.tenantId === f.a.tenantId)).toBe(true);
      expect(Object.keys(rows[0])).not.toContain("nett");
      const audit = await db().auditLog.findFirst({ where: { entityId: id, tenantId: f.a.tenantId }, orderBy: { createdAt: "desc" } });
      expect(audit?.details).toMatch(/2 lines entered by hand/);

      // An editor opened on what was there before is told it changed, not obeyed.
      const stale = await put({ lines: [{ description: "Other", qty: 5 }], basedOn: null });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "LINES_CHANGED", source: "MANUAL", lines: [{ itemCode: "220788" }, { itemCode: "618ABG" }] });
      expect(await db().invoiceLine.count({ where: { invoiceId: id } })).toBe(2);

      // One opened on the saved lines replaces them.
      const again = await put({ lines: [{ description: "Other", qty: 5 }], basedOn: view.readAt });
      expect(again.status).toBe(200);
      expect((await again.json()).lines).toMatchObject([{ lineNo: 1, description: "Other", qty: 5 }]);
    });

    it("a forced re-read may replace lines typed by hand, and a failed one keeps them", async () => {
      const { creditNotePdf } = await import("./helpers/credit-note-fixture");
      const lines = await import("@/app/api/invoice-records/[id]/lines/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const id = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-634574", pdfFilename: "IV-634574.pdf" }], null)).get("634574")!;
      useSession(adminSession(f.a));
      expect(
        (await lines.PUT(req(`/api/invoice-records/${id}/lines`, { method: "PUT", body: { lines: [{ description: "Typed", qty: 7 }], basedOn: null } }), params({ id }))).status
      ).toBe(200);

      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      const forceRead = async (serve: () => Response) => {
        fetchMock.mockImplementation(async (url: any, init: any) => (String(url).includes("/content") ? serve() : original(url, init)));
        try {
          return await (await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: { force: true } }), params({ id }))).json();
        } finally {
          fetchMock.mockImplementation(original);
        }
      };

      // The PDF cannot be downloaded: the typed lines stay, the failure is said.
      const failed = await forceRead(() => new Response("gone", { status: 404 }));
      expect(failed).toMatchObject({ outcome: "FAILED", source: "MANUAL", status: "OK", lines: [{ description: "Typed", qty: 7 }] });
      expect(failed.error).toBeTruthy();

      // It can: the read replaces them, and that is audited.
      const pdf = await creditNotePdf({ layout: "CR-407710", documentTitle: "TAX INVOICE", creditNo: "634574", invoiceNo: null });
      const read = await forceRead(() => new Response(new Uint8Array(pdf), { status: 200, headers: { "Content-Type": "application/pdf" } }));
      expect(read).toMatchObject({ outcome: "READ", source: "TEXT", status: "OK" });
      expect(read.lines).toHaveLength(3);
      const audit = await db().auditLog.findFirst({ where: { entityId: id, tenantId: f.a.tenantId }, orderBy: { createdAt: "desc" } });
      expect(audit?.details).toMatch(/typed by hand replaced by a re-read/);
    });

    it("an invoice with no PDF on file reads nothing", async () => {
      const lines = await import("@/app/api/invoice-records/[id]/lines/route");
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const id = (await ensureInvoices(f.a.tenantId, [{ invoiceNo: "IV-8803" }], null)).get("8803")!;
      await db().invoice.update({ where: { id }, data: { pdfFilename: null, isStub: true } });

      useSession(adminSession(f.a));
      const body = await (await lines.POST(req(`/api/invoice-records/${id}/lines`, { method: "POST", body: {} }), params({ id }))).json();
      expect(body).toMatchObject({ outcome: "NO_PDF", status: null, lines: [] });
    });

    it("a driver's stops carry only their own scope's invoice dates", async () => {
      // B registers the SAME invoice number as A's fixture stop, with a date.
      const { ensureInvoices } = await import("@/lib/invoice-registry");
      const bId = (await ensureInvoices(f.b.tenantId, [{ invoiceNo: f.b.stop.invoiceNumber }], null)).values().next().value!;
      await db().invoice.update({ where: { id: bId }, data: { invoiceDate: new Date("2026-01-02") } });

      const { GET } = await import("@/app/api/trip-sheet/stops/route");
      useSession(driverSession(f.a));
      const body = await (await GET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))).json();

      for (const stop of body.stops) expect(stop.invoiceDate).not.toBe("2026-01-02");
    });
  });

  // ── Collections outlive their trip ──────────────────────────────────
  describe("collections outlive their trip", () => {
    /**
     * Deploy a one-stop run carrying a collection, record its outcome, and
     * complete it. Returns the collection's id and the archive row.
     */
    async function completedRunWithCollection(
      fx: typeof f.a,
      opts: { collectionNo: string; signedFilePath?: string | null; signedIncludesSource?: boolean; sourceFilePath?: string | null }
    ) {
      const { saveTripSheet, completeTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-C",
        uploadedBy: fx.admin.id,
        sourceFilename: `${opts.collectionNo}.csv`,
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "Keep Co",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              {
                id: "preview-id", // the preview's own id; saveTripSheet assigns the real one
                collectionNo: opts.collectionNo,
                type: "CREDIT_RETURN",
                originalInvoiceNo: "INV-5550",
                status: "PENDING",
                expectedQty: 2,
              },
            ],
          },
        ],
      });

      const collection = await db().collection.findFirstOrThrow({
        where: { tripSheetId: trip.id, collectionNo: opts.collectionNo },
      });
      await db().collection.update({
        where: { id: collection.id },
        data: {
          status: "COLLECTED",
          collectedQty: 2,
          collectedAt: new Date(),
          driverId: fx.driver.id,
          signature: "data:image/png;base64,AAAA",
          signedByName: "Customer",
          signedFilePath: opts.signedFilePath === undefined ? `${opts.collectionNo}_signed.pdf` : opts.signedFilePath,
          signedIncludesSource: opts.signedIncludesSource ?? false,
          sourceFilePath: opts.sourceFilePath ?? null,
        },
      });

      const outcome = await completeTripSheet(fx.tenantId, trip.id, "Admin");
      expect(outcome.success).toBe(true);
      const archive = await db().completedTripSheet.findFirstOrThrow({ where: { tripSheetId: trip.id } });
      return { tripId: trip.id, collectionId: collection.id, archive };
    }

    it("keeps the row, detached and linked to its archive, in its own scope", async () => {
      const { tripId, collectionId, archive } = await completedRunWithCollection(f.a, { collectionNo: "KEEP-1" });

      expect(await db().tripSheet.findUnique({ where: { id: tripId } })).toBeNull();
      const row = await db().collection.findUnique({ where: { id: collectionId } });
      expect(row).toMatchObject({
        tenantId: f.a.tenantId,
        tripSheetId: null,
        stopId: null,
        completedTripSheetId: archive.id,
        customerName: "Keep Co",
        status: "COLLECTED",
        invoiceNoNormalized: "5550",
        // Its signed PDF is filed, so the PNG went.
        signature: null,
      });
      expect(row!.invoiceId).not.toBeNull();
      expect((archive.collections as any[])[0].collectionId).toBe(collectionId);
      expect(await db().collection.count({ where: { tenantId: f.b.tenantId, collectionNo: "KEEP-1" } })).toBe(0);
    });

    it("keeps the signature when the signed PDF was never filed", async () => {
      const { collectionId } = await completedRunWithCollection(f.a, { collectionNo: "KEEP-2", signedFilePath: null });
      const row = await db().collection.findUnique({ where: { id: collectionId } });
      expect(row?.signature).toBe("data:image/png;base64,AAAA");
    });

    it("the collections report lists an archived collection once, to its own scope only", async () => {
      await completedRunWithCollection(f.a, { collectionNo: "KEEP-3" });
      const { listCollections } = await import("@/lib/trip-data");

      const a = await listCollections(f.a.tenantId, { includeArchived: true });
      expect(a.filter((r) => r.collectionNo === "KEEP-3")).toHaveLength(1);
      expect(a.find((r) => r.collectionNo === "KEEP-3")?.archived).toBe(true);

      const b = await listCollections(f.b.tenantId, { includeArchived: true });
      expect(b.some((r) => r.collectionNo === "KEEP-3")).toBe(false);
    });

    it("is no driver's once archived, and its outcome cannot be re-recorded", async () => {
      const { collectionId } = await completedRunWithCollection(f.a, { collectionNo: "KEEP-4" });
      const { GET, PUT } = await import("@/app/api/collections/[id]/route");

      useSession(driverSession(f.a));
      expect((await GET(req(`/api/collections/${collectionId}`), params({ id: collectionId }))).status).toBe(404);

      useSession(adminSession(f.a));
      expect((await GET(req(`/api/collections/${collectionId}`), params({ id: collectionId }))).status).toBe(200);
      const res = await PUT(
        req(`/api/collections/${collectionId}`, {
          method: "PUT",
          body: { status: "REFUSED", exceptionReason: "changed my mind" },
        }),
        params({ id: collectionId })
      );
      expect(res.status).toBe(409);

      useSession(adminSession(f.b));
      expect((await GET(req(`/api/collections/${collectionId}`), params({ id: collectionId }))).status).toBe(404);
    });

    it("drops out of the driver's cursor", async () => {
      const { buildSyncCursor } = await import("@/lib/sync-cursor");
      const before = await buildSyncCursor(f.a.tenantId, { driverId: f.a.driver.id });
      await completedRunWithCollection(f.a, { collectionNo: "KEEP-5" });
      const after = await buildSyncCursor(f.a.tenantId, { driverId: f.a.driver.id });
      expect(after.collections).toBe(before.collections);
    });

    it("removes a settled original from Pending, through the caller's own connection only", async () => {
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      // Name lookups inside Pending find the document; everything else as usual.
      fetchMock.mockImplementation(async (url: any, init: any) => {
        if (String(url).includes("Pending")) {
          const auth: string | undefined = init?.headers?.Authorization;
          graphCalls.push({ url: String(url), token: auth ? auth.replace("Bearer ", "") : null });
          return new Response(JSON.stringify({ id: "pending-item-KEEP-6", name: "KEEP-6.pdf" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return original(url, init);
      });

      try {
        await completedRunWithCollection(f.a, {
          collectionNo: "KEEP-6",
          signedIncludesSource: true,
          sourceFilePath: "KEEP-6.pdf",
        });
        const deletes = graphCalls.filter((c) => c.url.endsWith("/items/pending-item-KEEP-6"));
        expect(deletes).toHaveLength(1);
        expect(deletes[0].token).toBe("access-token-A");

        // Not when the signed copy does not contain the original.
        graphCalls.length = 0;
        await completedRunWithCollection(f.a, {
          collectionNo: "KEEP-7",
          signedIncludesSource: false,
          sourceFilePath: "KEEP-7.pdf",
        });
        expect(graphCalls.some((c) => c.url.includes("/items/pending-item"))).toBe(false);
      } finally {
        fetchMock.mockImplementation(original);
      }
    });

    it("a workspace holding archived collections can still be purged", async () => {
      const { POST, DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const created = await (
        await POST(
          req("/api/admin/users", {
            method: "POST",
            body: { name: "Admin P", email: "admin-p@example.test", username: "office.p", password: "office-p-pass1" },
          })
        )
      ).json();
      const tenantId: string = created.scope.tenantId;
      const admin = await db().admin.findUniqueOrThrow({ where: { email: "admin-p@example.test" } });
      const driver = await db().driver.create({ data: { name: "Purge Driver", tenantId } });

      await completedRunWithCollection(
        { ...f.a, tenantId, admin: { id: admin.id, name: admin.name, email: admin.email }, driver: { id: driver.id, name: driver.name } },
        { collectionNo: "PURGE-1" }
      );
      expect(await db().collection.count({ where: { tenantId, tripSheetId: null } })).toBe(1);

      const res = await DELETE(
        req("/api/admin/users", { method: "DELETE", body: { id: admin.id, deleteScopeData: true } })
      );
      expect(res.status).toBe(200);
      expect(await db().collection.count({ where: { tenantId } })).toBe(0);
      expect(await db().invoice.count({ where: { tenantId } })).toBe(0);
    });
  });

  // ── Collection sheets ───────────────────────────────────────────────
  describe("collection sheets", () => {
    /** A live run in `fx`'s scope carrying collection 1797 against invoice 130522. */
    async function liveCollection(fx: typeof f.a, collectionNo = "1797") {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-S",
        uploadedBy: fx.admin.id,
        sourceFilename: `sheet-${collectionNo}.csv`,
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "VISA AUTO ELECTRICAL",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              {
                id: "preview-id",
                collectionNo,
                type: "CREDIT_RETURN",
                originalInvoiceNo: "130522",
                status: "PENDING",
                expectedQty: 1,
              },
            ],
          },
        ],
      });
      return db().collection.findFirstOrThrow({ where: { tripSheetId: trip.id, collectionNo } });
    }

    /** Graph serves the fixture sheet for downloads from Pending/, and records every call. */
    async function withSheetOnGraph<T>(run: () => Promise<T>): Promise<T> {
      const { collectionSheetPdf } = await import("./helpers/collection-sheet-fixture");
      const pdf = await collectionSheetPdf();
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const auth: string | undefined = init?.headers?.Authorization;
        if (u.includes("Pending")) {
          graphCalls.push({ url: `${init?.method ?? "GET"} ${u}`, token: auth ? auth.replace("Bearer ", "") : null });
          if (init?.method === "PUT") {
            return new Response(JSON.stringify({ id: "uploaded-sheet", name: "1797.pdf" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (u.includes(":/content")) {
            return new Response(new Uint8Array(pdf), { status: 200, headers: { "Content-Type": "application/pdf" } });
          }
          // The "is a sheet already there?" check: no.
          return new Response("{}", { status: 404 });
        }
        return original(url, init);
      });
      try {
        return await run();
      } finally {
        fetchMock.mockImplementation(original);
      }
    }

    const sheetForm = async () => {
      const { collectionSheetPdf } = await import("./helpers/collection-sheet-fixture");
      const form = new FormData();
      form.append("file", new File([new Uint8Array(await collectionSheetPdf())], "scan.pdf", { type: "application/pdf" }));
      return form;
    };

    describe("uploading and deleting on the Collections tab", () => {
      const upload = async (file: File, overwrite = false) => {
        const { POST } = await import("@/app/api/collections/sheets/route");
        const form = new FormData();
        form.append("file", file);
        if (overwrite) form.append("overwrite", "true");
        return POST(formReq("/api/collections/sheets", form));
      };
      const removeSheet = async (name: string) => {
        const { DELETE } = await import("@/app/api/collections/sheets/[name]/route");
        return DELETE(
          req(`/api/collections/sheets/${encodeURIComponent(name)}`, { method: "DELETE" }),
          params({ name: encodeURIComponent(name) })
        );
      };
      const printedSheet = async (number: string) => {
        const { collectionSheetPdf } = await import("./helpers/collection-sheet-fixture");
        return new File([new Uint8Array(await collectionSheetPdf({ number }))], "camera-scan.pdf", { type: "application/pdf" });
      };

      it("goes by the number printed on it, and attaches only in the caller's own scope", async () => {
        const mine = await liveCollection(f.a, "77001");
        const theirs = await liveCollection(f.b, "77001");
        useSession(adminSession(f.a));

        const res = await withSheetOnGraph(async () => upload(await printedSheet("077001")));
        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body).toMatchObject({ outcome: "saved", filename: "77001.pdf", fromFilename: false });
        expect(body.attached.map((a: any) => a.id)).toEqual([mine.id]);

        // Stored under the printed number, through ADMIN 1's connection only.
        const stored = graphCalls.filter((c) => c.url.includes("77001.pdf"));
        expect(stored.length).toBeGreaterThan(0);
        expect(graphCalls.every((c) => c.token === "access-token-A" || c.token === null)).toBe(true);
        expect(await db().collection.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ sourceFilePath: "77001.pdf" });
        // Attached for the driver to view — never read into lines.
        expect(await db().collectionLine.count({ where: { collectionId: mine.id } })).toBe(0);

        // ADMIN 2's collection with the same number is another scope's business.
        expect(await db().collection.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ sourceFilePath: null });
        expect(await db().collectionLine.count({ where: { collectionId: theirs.id } })).toBe(0);
      });

      it("waits in the folder when no pending collection has that number, and creates none", async () => {
        const before = await db().collection.count({ where: { tenantId: f.a.tenantId } });
        useSession(adminSession(f.a));
        const res = await withSheetOnGraph(async () => upload(await printedSheet("88002")));
        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ filename: "88002.pdf", attached: [] });
        expect(await db().collection.count({ where: { tenantId: f.a.tenantId } })).toBe(before);
      });

      it("refuses what is not a PDF, and a PDF with no number to go by", async () => {
        useSession(adminSession(f.a));
        const notPdf = await upload(new File([Buffer.from("hello")], "77001.pdf", { type: "application/pdf" }));
        expect(notPdf.status).toBe(400);
        const noNumber = await upload(pdfFile("holiday photos.pdf"));
        expect(noNumber.status).toBe(422);
      });

      it("a driver can neither upload nor delete", async () => {
        useSession(driverSession(f.a));
        await expect(upload(pdfFile("77001.pdf")).then((r) => r.status)).resolves.toBe(403);
        await expect(removeSheet("77001.pdf").then((r) => r.status)).resolves.toBe(403);
      });

      it("deletes through the caller's own connection, and refuses a sheet a live collection needs", async () => {
        const live = await liveCollection(f.a, "77003");
        await db().collection.update({ where: { id: live.id }, data: { sourceFilePath: "77003.pdf" } });
        useSession(adminSession(f.a));
        const needed = await removeSheet("77003.pdf");
        expect(needed.status).toBe(409);
        expect((await needed.json()).collectionNos).toEqual(["77003"]);

        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        const deleted: { url: string; token: string | undefined }[] = [];
        fetchMock.mockImplementation(async (url: any, init: any) => {
          const u = String(url);
          if (init?.method === "DELETE") {
            deleted.push({ url: u, token: init?.headers?.Authorization });
            return new Response(null, { status: 204 });
          }
          if (u.includes("Pending") && u.includes("spare.pdf")) {
            return new Response(JSON.stringify({ id: "spare-item", name: "spare.pdf" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return original(url, init);
        });
        try {
          expect((await removeSheet("spare.pdf")).status).toBe(200);
          // Nothing is reachable outside the folder's own name.
          for (const name of ["../Signed/x.pdf", "Signed/x.pdf", "..\\x.pdf"]) {
            expect((await removeSheet(name)).status, name).toBe(404);
          }
        } finally {
          fetchMock.mockImplementation(original);
        }
        expect(deleted).toHaveLength(1);
        expect(deleted[0].url).toContain("spare-item");
        expect(deleted[0].token).toBe("Bearer access-token-A");
      });
    });

    it("an attached sheet is stored through the caller's own connection, in the caller's scope, and not read into lines", async () => {
      const collection = await liveCollection(f.a);
      const { POST } = await import("@/app/api/collections/[id]/sheet/route");
      useSession(adminSession(f.a));

      const res = await withSheetOnGraph(async () =>
        POST(formReq(`/api/collections/${collection.id}/sheet`, await sheetForm()), params({ id: collection.id }))
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, filename: "1797.pdf" });

      const pendingCalls = graphCalls.filter((c) => c.url.includes("Pending"));
      expect(pendingCalls.length).toBeGreaterThan(0);
      for (const call of pendingCalls) {
        expect(call.token).toBe("access-token-A");
        expect(call.url).toContain("collections-folder-A");
      }
      expect(await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).toMatchObject({ sourceFilePath: "1797.pdf" });
      expect(await db().collectionLine.count({ where: { collectionId: collection.id } })).toBe(0);
    });

    it("ADMIN 2 cannot attach a sheet to ADMIN 1's collection — 404, nothing written", async () => {
      const collection = await liveCollection(f.a, "1798");
      const { POST } = await import("@/app/api/collections/[id]/sheet/route");
      useSession(adminSession(f.b));

      const attach = await withSheetOnGraph(async () =>
        POST(formReq(`/api/collections/${collection.id}/sheet`, await sheetForm()), params({ id: collection.id }))
      );
      expect(attach.status).toBe(404);
      expect(graphCalls.some((c) => c.url.includes("Pending"))).toBe(false);
      expect(await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).toMatchObject({ sourceFilePath: null });
    });

    it("is closed to drivers", async () => {
      const collection = await liveCollection(f.a, "1799");
      const { POST } = await import("@/app/api/collections/[id]/sheet/route");
      useSession(driverSession(f.a));
      const res = await withSheetOnGraph(async () =>
        POST(formReq(`/api/collections/${collection.id}/sheet`, await sheetForm()), params({ id: collection.id }))
      );
      expect(res.status).toBe(403);
    });

    it("refuses a collection whose outcome is already recorded", async () => {
      const collection = await liveCollection(f.a, "1800");
      await db().collection.update({
        where: { id: collection.id },
        data: { status: "REFUSED", exceptionReason: "Customer refused", collectedAt: new Date() },
      });
      const { POST } = await import("@/app/api/collections/[id]/sheet/route");
      useSession(adminSession(f.a));
      const res = await withSheetOnGraph(async () =>
        POST(formReq(`/api/collections/${collection.id}/sheet`, await sheetForm()), params({ id: collection.id }))
      );
      expect(res.status).toBe(409);
    });

    it("a driver sees the lines read-only on their own collection", async () => {
      const collection = await liveCollection(f.a, "1801");
      await db().collectionLine.create({
        data: { tenantId: f.a.tenantId, collectionId: collection.id, lineNo: 1, description: "12V REG", qtyListed: 2 },
      });
      const { GET } = await import("@/app/api/collections/[id]/route");

      useSession(driverSession(f.a));
      const body = await (await GET(req(`/api/collections/${collection.id}`), params({ id: collection.id }))).json();
      expect(body.collection.lines).toEqual([
        { lineNo: 1, itemCode: null, shortName: null, description: "12V REG", qtyListed: 2, type: "CREDIT_RETURN", isExtra: false },
      ]);
    });

    it("a line cannot be attached to another scope's collection", async () => {
      const collection = await liveCollection(f.a, "1802");
      await expect(
        db().collectionLine.create({
          data: { tenantId: f.b.tenantId, collectionId: collection.id, lineNo: 1, description: "X", qtyListed: 1 },
        })
      ).rejects.toThrow();
    });

    // ── An Excel collection: the row's invoice, view the sheet, sign ──
    // A 1×1 PNG: a real image, so the receipt can embed it.
    const SIGNATURE =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const put = async (id: string, body: object) => {
      const { PUT } = await import("@/app/api/collections/[id]/route");
      return PUT(req(`/api/collections/${id}`, { method: "PUT", body }), params({ id }));
    };

    /**
     * Graph for the signing: Pending/ serves `sheet` (the office's PDF, or
     * bytes that are no PDF, or nothing), and the receipt uploaded to Signed/
     * is kept so its text can be read.
     */
    /** What signingOnGraph has filed into Collections/Signed, by name. */
    const filedOnGraph = new Map<string, Buffer>();
    async function signingOnGraph<T>(sheet: Buffer | "missing", run: () => Promise<T>) {
      const receipts: Buffer[] = [];
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const auth: string | undefined = init?.headers?.Authorization;
        if (u.includes("Pending") || u.includes("Signed")) {
          graphCalls.push({ url: `${init?.method ?? "GET"} ${u}`, token: auth ? auth.replace("Bearer ", "") : null });
        }
        // Collections/Signed, found by path: the receipt is uploaded into it.
        if ((init?.method ?? "GET") === "GET" && /:\/Signed(\?|$)/i.test(u)) {
          return new Response(JSON.stringify({ id: "Signed-folder", name: "Signed", folder: { childCount: 0 } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // A filed document read back by name (the slip route serves the filed copy).
        const filedName = (init?.method ?? "GET") === "GET" ? /\/Signed\/([^/:]+):\/content/i.exec(u)?.[1] : undefined;
        if (filedName) {
          const filed = filedOnGraph.get(decodeURIComponent(filedName));
          return filed
            ? new Response(new Uint8Array(filed), { status: 200, headers: { "Content-Type": "application/pdf" } })
            : new Response("{}", { status: 404 });
        }
        if (init?.method === "PUT" && u.includes("Signed-folder")) {
          receipts.push(Buffer.from(init.body as Uint8Array));
          const uploadedAs = /Signed-folder:\/([^/:]+):\/content/i.exec(u)?.[1];
          if (uploadedAs) filedOnGraph.set(decodeURIComponent(uploadedAs), Buffer.from(init.body as Uint8Array));
          return new Response(JSON.stringify({ id: "signed-receipt", name: "receipt.pdf" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("Pending") && u.includes(":/content")) {
          return sheet === "missing"
            ? new Response("{}", { status: 404 })
            : new Response(new Uint8Array(sheet), { status: 200, headers: { "Content-Type": "application/pdf" } });
        }
        return original(url, init);
      });
      try {
        const result = await run();
        return { result, receipts };
      } finally {
        fetchMock.mockImplementation(original);
      }
    }
    const receiptText = async (pdf: Buffer) => {
      const { extractPageItems } = await import("@/lib/invoice-header");
      return (await extractPageItems(pdf, 10)).map((p) => p.map((i) => i.str).join(" ")).join("\n");
    };

    it("a sheet saved after deploy is noticed by the office poll: which file only, never read, the caller's scope only", async () => {
      const mine = await liveCollection(f.a, "1888");
      const theirs = await liveCollection(f.b, "1888");
      const { attachWaitingCollectionSheets } = await import("@/lib/collection-sheet-lookup");
      const calls: string[] = [];
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        calls.push(`${init?.method ?? "GET"} ${u} ${init?.headers?.Authorization ?? ""}`);
        if (u.includes("/items/collections-folder-A/children")) {
          return new Response(JSON.stringify({ value: [{ id: "sheet-1888", name: "CRCOL-1888.pdf", file: {} }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return original(url, init);
      });
      try {
        expect(await attachWaitingCollectionSheets(f.a.tenantId)).toBe(1);
      } finally {
        fetchMock.mockImplementation(original);
      }
      expect(await db().collection.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({
        sourceFilePath: "CRCOL-1888.pdf",
        sourceFileId: "sheet-1888",
      });
      // The other scope's collection of the same number is untouched.
      expect((await db().collection.findUniqueOrThrow({ where: { id: theirs.id } })).sourceFilePath).toBeNull();
      // Matched by name: nothing downloaded, and only A's folder with A's token.
      expect(calls.some((c) => c.includes("/content"))).toBe(false);
      expect(calls.every((c) => !c.includes("collections-folder-B") && !c.includes("access-token-B"))).toBe(true);
      // Nothing left without its sheet that the folder could answer: no write.
      expect(await attachWaitingCollectionSheets(f.a.tenantId)).toBe(0);

      // Once 1888 is collected, a later trip reusing the number never gets
      // last time's sheet.
      await db().collection.update({ where: { id: mine.id }, data: { status: "COLLECTED", collectedAt: new Date() } });
      const later = await liveCollection(f.a, "1888");
      fetchMock.mockImplementation(async (url: any, init: any) => {
        if (String(url).includes("/items/collections-folder-A/children")) {
          return new Response(JSON.stringify({ value: [{ id: "sheet-1888", name: "CRCOL-1888.pdf", file: {} }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return original(url, init);
      });
      try {
        await attachWaitingCollectionSheets(f.a.tenantId);
      } finally {
        fetchMock.mockImplementation(original);
      }
      expect((await db().collection.findUniqueOrThrow({ where: { id: later.id } })).sourceFilePath).toBeNull();
    });

    it("an Excel row records its collection against that row's invoice, in the caller's scope only", async () => {
      const collection = await liveCollection(f.a, "1960");
      expect(collection).toMatchObject({ collectionSource: "PDF", originalInvoiceNo: "130522", invoiceNoNormalized: "130522" });
      const invoice = await db().invoice.findUniqueOrThrow({ where: { id: collection.invoiceId! } });
      expect(invoice).toMatchObject({ tenantId: f.a.tenantId, invoiceNoNormalized: "130522" });
      // Another scope's collections never point at it, whatever their numbers.
      expect(await db().collection.count({ where: { tenantId: f.b.tenantId, invoiceId: invoice.id } })).toBe(0);
    });

    it("a custom collection with no invoice is recorded with none", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-S",
        uploadedBy: f.a.admin.id,
        sourceFilename: "SX-CUSTOM.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "VISA AUTO ELECTRICAL",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              {
                id: "preview-id",
                collectionNo: "SX-CUSTOM-C1",
                type: "NON_CREDIT_UPLIFT",
                upliftSubtype: "EQUIPMENT_OR_CRATES",
                collectionSource: "DATA",
                originalInvoiceNo: null,
                status: "PENDING",
                expectedQty: 2,
                lines: [{ lineNo: 1, description: "Plastic crate", qtyListed: 2, type: "NON_CREDIT_UPLIFT" }],
              } as any,
            ],
          },
        ],
      });
      const row = await db().collection.findFirstOrThrow({ where: { tripSheetId: trip.id } });
      expect(row).toMatchObject({
        tenantId: f.a.tenantId,
        collectionSource: "DATA",
        originalInvoiceNo: null,
        invoiceNoNormalized: null,
        invoiceId: null,
      });
    });

    it("signs an Excel collection with no counts: COLLECTED, a Collection Receipt with COLLECTNO and the sheet's items, filed with the caller's connection", async () => {
      const { collectionSheetPdf } = await import("./helpers/collection-sheet-fixture");
      const collection = await liveCollection(f.a, "1961");
      await db().collection.update({ where: { id: collection.id }, data: { sourceFilePath: "1961.pdf" } });
      useSession(driverSession(f.a));

      const { result: res, receipts } = await signingOnGraph(await collectionSheetPdf(), () =>
        put(collection.id, { signedByName: "J Smith", signatureImage: SIGNATURE })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ documentError: null });

      const row = await db().collection.findUniqueOrThrow({ where: { id: collection.id } });
      expect(row).toMatchObject({ status: "COLLECTED", signedByName: "J Smith", hasVariance: false });
      expect(row.signedFilePath).toBeTruthy();
      // Nothing was stored off the sheet.
      expect(await db().collectionLine.count({ where: { collectionId: collection.id } })).toBe(0);

      expect(receipts).toHaveLength(1);
      const text = await receiptText(receipts[0]);
      expect(text).toContain("Collection Receipt");
      expect(text).toContain("1961");
      expect(text).toContain("130522");
      expect(text).toContain("VISA AUTO ELECTRICAL");
      expect(text).toContain("REG-S");
      expect(text).toContain("12V HYBRID REG (MONARK)");

      const signedCalls = graphCalls.filter((c) => c.url.includes("Signed"));
      expect(signedCalls.length).toBeGreaterThan(0);
      expect(signedCalls.every((c) => c.token === "access-token-A")).toBe(true);
    });

    it("signing clears what a sheet read before the release left, and frees the sheet once the run is done", async () => {
      const collection = await liveCollection(f.a, "1963");
      await db().collection.update({
        where: { id: collection.id },
        data: { sourceFilePath: "1963.pdf", hasVariance: true, failReason: "SHORT" },
      });
      // Lines read off the sheet by the previous release.
      await db().collectionLine.create({
        data: { tenantId: f.a.tenantId, collectionId: collection.id, lineNo: 1, description: "OLD LINE", qtyListed: 4, type: "CREDIT_RETURN" },
      });
      useSession(driverSession(f.a));
      const { result: res } = await signingOnGraph("missing", () =>
        put(collection.id, { signedByName: "J Smith", signatureImage: SIGNATURE })
      );
      expect(res.status).toBe(200);
      const row = await db().collection.findUniqueOrThrow({ where: { id: collection.id } });
      expect(row).toMatchObject({ status: "COLLECTED", hasVariance: false, failReason: null, sheetSource: "RECEIPT", signedIncludesSource: false });
      expect(await db().collectionLine.count({ where: { collectionId: collection.id } })).toBe(0);

      const { deleteCollectionDocument } = await import("@/lib/collections");
      // Still on a live run: the driver may be reading it.
      expect(await deleteCollectionDocument(f.a.tenantId, "1963.pdf")).toMatchObject({ outcome: "in_use" });
      // Run done (archived): the receipt is the record, the sheet the office's.
      await db().collection.update({ where: { id: collection.id }, data: { tripSheetId: null, stopId: null } });
      expect(await deleteCollectionDocument(f.a.tenantId, "1963.pdf")).not.toMatchObject({ outcome: "in_use" });

      // One signed before the release whose receipt could not embed the sheet
      // still depends on it.
      const old = await liveCollection(f.a, "1964");
      await db().collection.update({
        where: { id: old.id },
        data: { sourceFilePath: "1964.pdf", status: "COLLECTED", signedIncludesSource: false, tripSheetId: null, stopId: null },
      });
      expect(await deleteCollectionDocument(f.a.tenantId, "1964.pdf")).toMatchObject({ outcome: "in_use" });
    });

    it("signs when the sheet is missing: the receipt says 'Items as per collection sheet'", async () => {
      const collection = await liveCollection(f.a, "1962");
      useSession(driverSession(f.a));

      const { result: res, receipts } = await signingOnGraph("missing", () =>
        put(collection.id, { signedByName: "J Smith", signatureImage: SIGNATURE })
      );
      expect(res.status).toBe(200);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("COLLECTED");
      expect(await receiptText(receipts[0])).toContain("Items as per collection sheet 1962");
    });

    it("signs when the sheet cannot be read: the receipt falls back the same way", async () => {
      const collection = await liveCollection(f.a, "1963");
      await db().collection.update({ where: { id: collection.id }, data: { sourceFilePath: "1963.pdf" } });
      useSession(driverSession(f.a));

      const { result: res, receipts } = await signingOnGraph(Buffer.from("not a pdf at all"), () =>
        put(collection.id, { signedByName: "J Smith", signatureImage: SIGNATURE })
      );
      expect(res.status).toBe(200);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("COLLECTED");
      expect(await receiptText(receipts[0])).toContain("Items as per collection sheet 1963");
    });

    it("an Excel collection has no failed path at the door: no signature is 400 and nothing changes", async () => {
      const collection = await liveCollection(f.a, "1964");
      useSession(driverSession(f.a));
      expect((await put(collection.id, { mode: "FAILED", failReason: "CUSTOMER_REFUSED" })).status).toBe(400);
      expect((await put(collection.id, { status: "REFUSED", exceptionReason: "Customer refused" })).status).toBe(400);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("PENDING");
    });

    it("ADMIN 2 signing ADMIN 1's Excel collection gets 404 and changes nothing", async () => {
      const collection = await liveCollection(f.a, "1965");
      useSession(adminSession(f.b));
      const { result: res, receipts } = await signingOnGraph("missing", () =>
        put(collection.id, { signedByName: "X", signatureImage: SIGNATURE })
      );
      expect(res.status).toBe(404);
      expect(receipts).toHaveLength(0);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("PENDING");
    });

    // ── Confirm-by-exception: builder (DATA) collections only ──
    /** A live DATA collection with three booked lines. */
    async function collectionWithLines(fx: typeof f.a, collectionNo: string) {
      const collection = await liveCollection(fx, collectionNo);
      await db().collection.update({ where: { id: collection.id }, data: { collectionSource: "DATA" } });
      await db().collectionLine.createMany({
        data: [
          { tenantId: fx.tenantId, collectionId: collection.id, lineNo: 1, itemCode: "CABLE 7COR", description: "0.75MM 7COR CABLE", qtyListed: 1 },
          { tenantId: fx.tenantId, collectionId: collection.id, lineNo: 2, itemCode: "REG", description: "12V HYBRID REG", qtyListed: 1 },
          { tenantId: fx.tenantId, collectionId: collection.id, lineNo: 3, itemCode: "RELAY", description: "12V 5PIN RELAY", qtyListed: 2 },
        ],
      });
      return collection;
    }

    it("Not as listed records the counts, the reasons and the extras on the driver's own collection", async () => {
      const collection = await collectionWithLines(f.a, "1900");
      useSession(driverSession(f.a));

      const res = await put(collection.id, {
        mode: "NOT_AS_LISTED",
        lines: [{ lineNo: 3, qtyCollected: 1, diffReason: "DAMAGED", diffNote: "one cracked" }],
        extras: [{ description: "Plastic crate", qty: 1 }],
        signedByName: "J Smith",
        signatureImage: SIGNATURE,
      });
      expect(res.status).toBe(200);

      const row = await db().collection.findUniqueOrThrow({ where: { id: collection.id } });
      expect(row).toMatchObject({ status: "PARTIAL", hasVariance: true, collectedQty: 4, failReason: null });
      const lines = await db().collectionLine.findMany({ where: { collectionId: collection.id }, orderBy: { lineNo: "asc" } });
      expect(lines.map((l) => [l.lineNo, l.qtyListed, l.qtyCollected, l.diffReason, l.isExtra, l.tenantId])).toEqual([
        [1, 1, 1, null, false, f.a.tenantId],
        [2, 1, 1, null, false, f.a.tenantId],
        [3, 2, 1, "DAMAGED", false, f.a.tenantId],
        [4, 0, 1, null, true, f.a.tenantId],
      ]);
    });

    it("Collection failed records no signature, nothing collected, and refused as REFUSED", async () => {
      const collection = await collectionWithLines(f.a, "1901");
      useSession(driverSession(f.a));

      const res = await put(collection.id, { mode: "FAILED", failReason: "CUSTOMER_REFUSED" });
      expect(res.status).toBe(200);
      const row = await db().collection.findUniqueOrThrow({ where: { id: collection.id } });
      expect(row).toMatchObject({ status: "REFUSED", failReason: "CUSTOMER_REFUSED", signature: null, hasVariance: false });
      const collected = await db().collectionLine.findMany({ where: { collectionId: collection.id }, select: { qtyCollected: true } });
      expect(collected.every((l) => l.qtyCollected === 0)).toBe(true);
    });

    it("ADMIN 2 recording an outcome on ADMIN 1's collection gets 404 and changes nothing", async () => {
      const collection = await collectionWithLines(f.a, "1902");
      useSession(adminSession(f.b));

      const res = await put(collection.id, { mode: "AS_LISTED", signedByName: "X", signatureImage: SIGNATURE });
      expect(res.status).toBe(404);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("PENDING");
      expect(
        await db().collectionLine.count({ where: { collectionId: collection.id, qtyCollected: { not: null } } })
      ).toBe(0);
    });

    it("refuses an impossible count, and a mode on a collection with no lines", async () => {
      const withLines = await collectionWithLines(f.a, "1903");
      const withoutLines = await liveCollection(f.a, "1904");
      await db().collection.update({ where: { id: withoutLines.id }, data: { collectionSource: "DATA" } });
      useSession(driverSession(f.a));

      const tooMany = await put(withLines.id, {
        mode: "NOT_AS_LISTED",
        lines: [{ lineNo: 1, qtyCollected: 5 }],
        signedByName: "J",
        signatureImage: SIGNATURE,
      });
      expect(tooMany.status).toBe(400);
      expect((await put(withoutLines.id, { mode: "AS_LISTED", signedByName: "J", signatureImage: SIGNATURE })).status).toBe(400);
    });

    // ── The Signex collection slip (session 11) ──
    const slipOf = async (id: string) => {
      const { GET } = await import("@/app/api/collections/[id]/slip/route");
      return GET(req(`/api/collections/${id}/slip`), params({ id }));
    };

    it("a builder collection's slip is built for the office and its own driver only; an Excel collection has none", async () => {
      const mine = await collectionWithLines(f.a, "1905");
      const excel = await liveCollection(f.a, "1906");
      const colleague = await db().driver.create({ data: { tenantId: f.a.tenantId, name: "Slip Colleague" } });
      try {
        useSession(adminSession(f.a));
        const office = await slipOf(mine.id);
        expect(office.status).toBe(200);
        expect(office.headers.get("Content-Type")).toBe("application/pdf");
        expect(office.headers.get("Cache-Control")).toBe("no-store");
        const text = await receiptText(Buffer.from(await office.arrayBuffer()));
        expect(text).toContain("Collection Slip");
        expect(text).toContain("1905");
        expect(text).toContain("TO COLLECT");
        expect(text).toContain("12V HYBRID REG");
        expect(text).not.toContain("Signed by");

        const sheet = await slipOf(excel.id);
        expect(sheet.status).toBe(404);
        expect(await sheet.text()).toContain("office's collection sheet");

        useSession(driverSession(f.a));
        expect((await slipOf(mine.id)).status).toBe(200);
        // Another driver of the same branch: not their run.
        useSession({ ...driverSession(f.a), id: colleague.id, name: colleague.name });
        expect((await slipOf(mine.id)).status).toBe(404);

        // Another scope: not found, never forbidden.
        useSession(adminSession(f.b));
        const foreign = await slipOf(mine.id);
        expect(foreign.status).toBe(404);
        expect(await foreign.text()).toBe("Collection not found.");
      } finally {
        await db().driver.delete({ where: { id: colleague.id } });
      }
    });

    it("confirming a builder collection files the signed slip, and the slip then shows what came back", async () => {
      const collection = await collectionWithLines(f.a, "1907");
      useSession(driverSession(f.a));
      const { result: res, receipts } = await signingOnGraph("missing", () =>
        put(collection.id, {
          mode: "NOT_AS_LISTED",
          lines: [{ lineNo: 3, qtyCollected: 1, diffReason: "DAMAGED", diffNote: "one cracked" }],
          signedByName: "J Smith",
          signatureImage: SIGNATURE,
        })
      );
      expect(res.status).toBe(200);
      expect((await res.json()).documentError).toBeNull();
      expect(receipts).toHaveLength(1);
      const filed = await receiptText(receipts[0]);
      expect(filed).toContain("Collection Slip");
      expect(filed).toContain("PARTIALLY COLLECTED");
      expect(filed).toContain("Expected 2 · Collected 1 · Damaged — one cracked");
      expect(filed).toContain("Signed by J Smith");
      expect(filed).toContain("Generated by Signex");
      const row = await db().collection.findUniqueOrThrow({ where: { id: collection.id } });
      expect(row).toMatchObject({ signedFilePath: "1907_PARTIAL.pdf", signedIncludesSource: false });

      // Once filed, the slip route serves the filed copy itself — a rebuild
      // after completion (signature cleared, run detached) would not match it.
      useSession(adminSession(f.a));
      const { result: served } = await signingOnGraph("missing", () => slipOf(collection.id));
      expect(served.status).toBe(200);
      expect(Buffer.from(await served.arrayBuffer()).equals(receipts[0])).toBe(true);
    });

    it("an outcome given as a box count prints that count on the slip, not counts an earlier record left on the lines", async () => {
      const collection = await collectionWithLines(f.a, "1908");
      await db().collection.update({ where: { id: collection.id }, data: { expectedQty: 5 } });
      useSession(driverSession(f.a));
      await signingOnGraph("missing", () =>
        put(collection.id, {
          mode: "NOT_AS_LISTED",
          lines: [{ lineNo: 3, qtyCollected: 1, diffReason: "DAMAGED" }],
          extras: [{ description: "Plastic crate", qty: 1 }],
          signedByName: "J Smith",
          signatureImage: SIGNATURE,
        })
      );

      // The office re-records it the direct way (as a phone on the old screen does).
      useSession(adminSession(f.a));
      const { result: res, receipts } = await signingOnGraph("missing", () =>
        put(collection.id, {
          status: "PARTIAL",
          collectedQty: 3,
          exceptionReason: "Two boxes not ready",
          signedByName: "J Smith",
          signatureImage: SIGNATURE,
        })
      );
      expect(res.status).toBe(200);
      const lines = await db().collectionLine.findMany({ where: { collectionId: collection.id } });
      expect(lines.every((l) => !l.isExtra && l.qtyCollected === null && l.diffReason === null)).toBe(true);
      const filed = await receiptText(receipts[0]);
      expect(filed).toContain("BOXES COLLECTED");
      expect(filed).toContain("3 of 5");
      expect(filed).not.toContain("Expected 2 · Collected 1");
      expect(filed).not.toContain("Plastic crate");
    });

    // ── Removing a collection from the run ──
    const removeCollection = async (id: string, body: object) => {
      const { DELETE } = await import("@/app/api/collections/[id]/route");
      return DELETE(req(`/api/collections/${id}`, { method: "DELETE", body }), params({ id }));
    };

    it("removes a pending collection, its empty stop, and keeps a record in the caller's scope", async () => {
      const collection = await liveCollection(f.a, "1950");
      useSession(adminSession(f.a));

      const res = await removeCollection(collection.id, { reason: "Customer cancelled the collection" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ outcome: "removed", stopRemoved: true });

      expect(await db().collection.findUnique({ where: { id: collection.id } })).toBeNull();
      expect(await db().stop.findUnique({ where: { id: collection.stopId! } })).toBeNull();
      const record = await db().removedCollection.findFirstOrThrow({ where: { collectionNo: "1950" } });
      expect(record).toMatchObject({
        tenantId: f.a.tenantId,
        tripSheetId: collection.tripSheetId,
        reason: "Customer cancelled the collection",
        stopRemoved: true,
        customerName: "VISA AUTO ELECTRICAL",
      });
      expect(await db().removedCollection.count({ where: { tenantId: f.b.tenantId } })).toBe(0);

      // A run emptied this way can still be closed out.
      const { completeTripSheet } = await import("@/lib/trip-data");
      expect((await completeTripSheet(f.a.tenantId, collection.tripSheetId!, "Admin")).success).toBe(true);
    });

    it("keeps a stop that still has a delivery", async () => {
      const collection = await liveCollection(f.a, "1951");
      await db().stop.update({ where: { id: collection.stopId! }, data: { invoiceNumber: "INV-1951" } });
      useSession(adminSession(f.a));

      const res = await removeCollection(collection.id, { reason: "Rebooked for another day" });
      expect(await res.json()).toMatchObject({ outcome: "removed", stopRemoved: false });
      expect(await db().stop.findUnique({ where: { id: collection.stopId! } })).not.toBeNull();
    });

    it("ADMIN 2 removing ADMIN 1's collection gets 404 and nothing changes; drivers are refused", async () => {
      const collection = await liveCollection(f.a, "1952");

      useSession(adminSession(f.b));
      expect((await removeCollection(collection.id, { reason: "x" })).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await removeCollection(collection.id, { reason: "x" })).status).toBe(403);

      expect(await db().collection.findUnique({ where: { id: collection.id } })).not.toBeNull();
      expect(await db().removedCollection.count({ where: { collectionNo: "1952" } })).toBe(0);
    });

    it("refuses without a reason, and once the driver has recorded the outcome", async () => {
      const collection = await liveCollection(f.a, "1953");
      useSession(adminSession(f.a));
      expect((await removeCollection(collection.id, { reason: "  " })).status).toBe(400);

      await db().collection.update({
        where: { id: collection.id },
        data: { status: "REFUSED", exceptionReason: "Customer refused", collectedAt: new Date() },
      });
      expect((await removeCollection(collection.id, { reason: "Customer cancelled" })).status).toBe(409);
      expect(await db().collection.findUnique({ where: { id: collection.id } })).not.toBeNull();
    });

    it("a phone on the previous screen still records an Excel collection as signed", async () => {
      const collection = await liveCollection(f.a, "1905");
      useSession(driverSession(f.a));
      const res = await put(collection.id, {
        status: "COLLECTED",
        collectedQty: 1,
        signedByName: "J",
        signatureImage: SIGNATURE,
      });
      expect(res.status).toBe(200);
      expect((await db().collection.findUniqueOrThrow({ where: { id: collection.id } })).status).toBe("COLLECTED");
    });
  });

  // ── Credit notes ─────────────────────────────────────────────────────
  describe("credit notes", () => {
    /**
     * A collection against invoice 384281 that has come back: the battery on
     * CR-407712, one collected. Each scope gets its own — same numbers on
     * purpose, so a note can only ever find the caller's.
     */
    async function collectedAgainst384281(fx: typeof f.a, collectionNo: string) {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-CN",
        uploadedBy: fx.admin.id,
        sourceFilename: `credit-${collectionNo}.csv`,
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "HELDERBERG MOTOR SPARES",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              {
                id: "preview-id",
                collectionNo,
                type: "CREDIT_RETURN",
                originalInvoiceNo: "384281",
                status: "PENDING",
                expectedQty: 1,
              },
            ],
          },
        ],
      });
      const collection = await db().collection.findFirstOrThrow({ where: { tripSheetId: trip.id, collectionNo } });
      await db().collectionLine.create({
        data: {
          tenantId: fx.tenantId,
          collectionId: collection.id,
          lineNo: 1,
          itemCode: "618ABG",
          shortName: "BATTERY",
          description: "BATT BM-618B41LB1 41AH 360CCA",
          qtyListed: 1,
          qtyCollected: 1,
        },
      });
      await db().collection.update({
        where: { id: collection.id },
        data: {
          status: "COLLECTED",
          collectedQty: 1,
          collectedAt: new Date(),
          driverId: fx.driver.id,
        },
      });
      return collection;
    }

    const notePdf = async (opts: { creditNo?: string; invoiceNo?: string | null } = {}) => {
      const { creditNotePdf } = await import("./helpers/credit-note-fixture");
      return creditNotePdf(opts);
    };

    const ingest = async (fx: typeof f.a, itemId: string, opts: { creditNo?: string; invoiceNo?: string | null } = {}) => {
      const { ingestCreditNote } = await import("@/lib/credit-intake");
      return ingestCreditNote(
        fx.tenantId,
        { itemId, filename: `CR-${opts.creditNo ?? "407712"}-C007H014.pdf`, subfolder: "Originals", lastModified: new Date().toISOString() },
        await notePdf(opts)
      );
    };

    beforeAll(async () => {
      for (const [fx, label] of [[f.a, "A"], [f.b, "B"]] as const) {
        await db().cloudAccount.updateMany({
          where: { tenantId: fx.tenantId },
          data: { creditsFolderItemId: `credits-folder-${label}`, creditsFolderPath: `/Credits-${label}` },
        });
      }
    });

    it("matches a note to the caller's own invoice only — never to a collection, never another scope's", async () => {
      await collectedAgainst384281(f.a, "CN-1");
      await collectedAgainst384281(f.b, "CN-1");

      const result = await ingest(f.a, "item-a-407712");
      // The invoice is registered (a stub) but its delivery was never signed:
      // a warning only, so the note is ready to sign.
      expect(result).toMatchObject({ outcome: "read", status: "RECEIVED" });
      expect((result as { issues: { code: string }[] }).issues.map((i) => i.code)).toEqual(["INVOICE_NOT_SIGNED"]);

      const note = await db().creditNote.findFirstOrThrow({
        where: { sourceItemId: "item-a-407712" },
        include: { collections: true, lines: true, invoice: true },
      });
      expect(note.tenantId).toBe(f.a.tenantId);
      expect(note.invoice?.tenantId).toBe(f.a.tenantId);
      expect(note.collections).toEqual([]);
      expect(note.lines).toHaveLength(1);
      expect(note.lines[0].tenantId).toBe(f.a.tenantId);
      expect(await db().creditNoteCollection.count()).toBe(0);
      expect(await db().creditNote.count({ where: { tenantId: f.b.tenantId } })).toBe(0);
    });

    it("rejects a second note with a credit number already received — within one scope only", async () => {
      const first = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });

      const again = await ingest(f.a, "item-a-407712-copy");
      expect(again).toMatchObject({ outcome: "duplicate", duplicateOf: first.id });
      const copy = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712-copy" } });
      expect(copy).toMatchObject({ status: "REJECTED", creditNoClaim: null, creditNoNormalized: "407712" });

      // The same number is another scope's own business.
      const inB = await ingest(f.b, "item-b-407712");
      expect(inB.outcome).toBe("read");
      expect(await db().creditNote.count({ where: { tenantId: f.b.tenantId, status: "REJECTED" } })).toBe(0);
    });

    it("the list carries only the caller's notes, and is closed to drivers", async () => {
      const { GET } = await import("@/app/api/credit-notes/route");

      useSession(adminSession(f.b));
      const body = await (await GET(req("/api/credit-notes"))).json();
      expect(body.creditNotes.map((n: { id: string }) => n.id).sort()).toEqual(
        (await db().creditNote.findMany({ where: { tenantId: f.b.tenantId }, select: { id: true } })).map((n) => n.id).sort()
      );
      expect(body.folder.path).toBe("/Credits-B");
      expect(body.counts.REJECTED).toBe(0);

      // The filter bar's shape reads the same scope, and so does its CSV.
      const paged = await (await GET(req("/api/credit-notes?view=page"))).json();
      expect(paged.creditNotes.map((n: { id: string }) => n.id).sort()).toEqual(
        body.creditNotes.map((n: { id: string }) => n.id).sort()
      );
      const csv = await (await GET(req("/api/credit-notes?view=page&format=csv"))).text();
      expect(csv.trim().split("\r\n")).toHaveLength(body.creditNotes.length + 1);

      useSession(driverSession(f.a));
      expect((await GET(req("/api/credit-notes"))).status).toBe(403);
      expect((await GET(req("/api/credit-notes?view=page"))).status).toBe(403);
    });

    it("ADMIN 2 reading, re-reading or opening ADMIN 1's note gets 404 and changes nothing", async () => {
      const route = await import("@/app/api/credit-notes/[id]/route");
      const doc = await import("@/app/api/credit-notes/[id]/document/route");
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });

      useSession(adminSession(f.b));
      const id = note.id;
      expect((await route.GET(req(`/api/credit-notes/${id}`), params({ id }))).status).toBe(404);
      expect(
        (await route.PUT(req(`/api/credit-notes/${id}`, { method: "PUT", body: { action: "reread" } }), params({ id }))).status
      ).toBe(404);
      expect((await doc.GET(req(`/api/credit-notes/${id}/document`), params({ id }))).status).toBe(404);
      expect(graphCalls.some((c) => c.token === "access-token-B")).toBe(false);
    });

    it("a note shows the caller's own collections against its invoice, for information — never another scope's", async () => {
      const { GET, PUT } = await import("@/app/api/credit-notes/[id]/route");
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });
      await collectedAgainst384281(f.b, "CN-2");
      useSession(adminSession(f.a));

      const body = await (await GET(req(`/api/credit-notes/${note.id}`), params({ id: note.id }))).json();
      expect(body.creditNote.invoiceCollections.map((c: { collectionNo: string }) => c.collectionNo)).toEqual(["CN-1"]);
      const mine = await db().collection.findMany({ where: { collectionNo: "CN-1" }, select: { id: true, tenantId: true } });
      expect(body.creditNote.invoiceCollections[0].id).toBe(mine.find((c) => c.tenantId === f.a.tenantId)!.id);

      // Nothing to link any more: the old actions are refused and write nothing.
      for (const action of ["link", "unlink"]) {
        const res = await PUT(
          req(`/api/credit-notes/${note.id}`, { method: "PUT", body: { action, collectionId: mine[0].id } }),
          params({ id: note.id })
        );
        expect(res.status).toBe(400);
      }
      expect(await db().creditNoteCollection.count()).toBe(0);
    });

    it("a folder check lists and downloads with the caller's own connection only", async () => {
      const pdf = await notePdf({ creditNo: "407800" });
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const auth: string | undefined = init?.headers?.Authorization;
        graphCalls.push({ url: `${init?.method ?? "GET"} ${u}`, token: auth ? auth.replace("Bearer ", "") : null });
        if (u.includes("items/credits-folder-A/children")) {
          return new Response(
            JSON.stringify({
              value: [{ id: "folder-cn-1", name: "CR-407800-C007H014.pdf", size: pdf.length, lastModifiedDateTime: new Date().toISOString(), file: { mimeType: "application/pdf" } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (u.includes("items/folder-cn-1/content")) {
          return new Response(new Uint8Array(pdf), { status: 200, headers: { "Content-Type": "application/pdf" } });
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      });
      try {
        const { POST } = await import("@/app/api/credit-notes/sync/route");
        useSession(adminSession(f.a));
        const res = await POST(req("/api/credit-notes/sync", { method: "POST" }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ outcome: "checked", inFolder: 1, read: 1 });
      } finally {
        fetchMock.mockImplementation(original);
      }

      const tokens = new Set(graphCalls.map((c) => c.token).filter(Boolean));
      expect([...tokens]).toEqual(["access-token-A"]);
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "folder-cn-1" } });
      expect(note).toMatchObject({ tenantId: f.a.tenantId, creditNo: "407800", sourceFolder: "root" });
      expect(await db().creditNote.count({ where: { tenantId: f.b.tenantId, sourceItemId: "folder-cn-1" } })).toBe(0);
    });
    // ── Signing off ──
    const SIGNATURE_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

    /** Graph serves the fixture note for any download, accepts uploads and deletes, and records every call. */
    async function withCreditGraph<T>(run: () => Promise<T>): Promise<T> {
      const pdf = await notePdf();
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const auth: string | undefined = init?.headers?.Authorization;
        graphCalls.push({ url: `${method} ${u}`, token: auth ? auth.replace("Bearer ", "") : null });
        if (method === "GET" && u.endsWith("/content")) {
          return new Response(new Uint8Array(pdf), { status: 200, headers: { "Content-Type": "application/pdf" } });
        }
        if (method === "PUT") {
          return new Response(JSON.stringify({ id: "signed-copy-1", name: "signed.pdf" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ value: [], id: "folder-x" }), { status: 200, headers: { "Content-Type": "application/json" } });
      });
      try {
        return await run();
      } finally {
        fetchMock.mockImplementation(original);
      }
    }

    const sign = async (id: string, body: object) => {
      const { POST } = await import("@/app/api/credit-notes/[id]/sign/route");
      return POST(req(`/api/credit-notes/${id}/sign`, { method: "POST", body }), params({ id }));
    };

    it("ADMIN 2 signing ADMIN 1's note gets 404, a driver 403, and nothing is signed", async () => {
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });
      useSession(adminSession(f.b));
      expect((await sign(note.id, { signedByName: "Intruder", signatureImage: SIGNATURE_PNG })).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await sign(note.id, { signedByName: "Driver", signatureImage: SIGNATURE_PNG })).status).toBe(403);
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).status).toBe("RECEIVED");
    });

    it("signs under the caller's login, files with the caller's connection, and records the invoice warnings", async () => {
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });
      // The customer is a contact in both scopes; only the caller's own is emailed.
      await db().contact.createMany({
        data: [
          { tenantId: f.a.tenantId, companyName: "Helderberg Motor Spares", email: "helderberg-a@example.test", contactPerson: "Pieter" },
          { tenantId: f.b.tenantId, companyName: "Helderberg Motor Spares", email: "helderberg-b@example.test" },
        ],
      });
      creditEmails.length = 0;
      useSession(adminSession(f.a));
      expect((await sign(note.id, { signedByName: "T", signatureImage: SIGNATURE_PNG })).status).toBe(400);

      const res = await withCreditGraph(() => sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ outcome: "signed", filed: true, filingError: null });

      const signed = await db().creditNote.findUniqueOrThrow({ where: { id: note.id } });
      expect(signed).toMatchObject({
        status: "SIGNED",
        signedByName: "Thabo Mokoena",
        signedByLogin: f.a.admin.name,
        signedFileId: "signed-copy-1",
        signedFilename: "CN407712_INV384281_COLCN-1.pdf",
        signedIncludesSource: true,
        originalRemoved: true,
        signature: null,
      });
      // Signed past a warning with no reason, and the warning frozen with it.
      expect(signed.acknowledgement).toBeNull();
      expect((signed.acknowledgedIssues as { code: string }[]).map((i) => i.code)).toEqual(["INVOICE_NOT_SIGNED"]);
      expect(await db().creditNoteAllocation.count({ where: { creditNoteId: note.id } })).toBe(0);

      const tokens = new Set(graphCalls.map((c) => c.token).filter(Boolean));
      expect([...tokens]).toEqual(["access-token-A"]);
      expect(graphCalls.some((c) => c.url.startsWith("DELETE") && c.url.includes("item-a-407712"))).toBe(true);

      // The customer was emailed the signed copy, from the caller's own contacts.
      expect(creditEmails).toHaveLength(1);
      expect(creditEmails[0]).toMatchObject({ to: "helderberg-a@example.test", creditNo: "407712" });
      expect(creditEmails[0].attachment?.subarray(0, 5).toString()).toBe("%PDF-");
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({
        emailStatus: "SENT",
        emailRecipient: "helderberg-a@example.test",
        emailAttempts: 1,
      });

      // Signed is settled: a second signature is refused.
      expect((await sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG })).status).toBe(409);

      // The office's Send: another scope's note is 404, a driver 403; a resend needs force.
      const { POST: notify } = await import("@/app/api/credit-notes/[id]/notify/route");
      const send = (body: object) => notify(req(`/api/credit-notes/${note.id}/notify`, { method: "POST", body }), params({ id: note.id }));
      useSession(adminSession(f.b));
      expect((await withCreditGraph(() => send({ force: true }))).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await withCreditGraph(() => send({ force: true }))).status).toBe(403);
      useSession(adminSession(f.a));
      expect(await (await withCreditGraph(() => send({}))).json()).toMatchObject({ outcome: "already_sent" });
      expect(await (await withCreditGraph(() => send({ force: true }))).json()).toMatchObject({ outcome: "sent", recipient: "helderberg-a@example.test" });
      expect(creditEmails.map((e) => e.to)).toEqual(["helderberg-a@example.test", "helderberg-a@example.test"]);
    });

    /** A live run in `fx`'s scope delivering `invoiceNo`, unsigned. */
    async function onLiveRun(fx: typeof f.a, invoiceNo: string) {
      const { saveTripSheet } = await import("@/lib/trip-data");
      return saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-CN",
        uploadedBy: fx.admin.id,
        sourceFilename: `delivery-${invoiceNo}.csv`,
        stops: [
          { stopNumber: 1, invoiceNumber: invoiceNo, customerName: "HELDERBERG MOTOR SPARES", address: "", nop: 1, status: "PENDING" },
        ],
      });
    }
    const codesOf = async (itemId: string) =>
      ((await db().creditNote.findFirstOrThrow({ where: { sourceItemId: itemId } })).issues as { code: string }[]).map((i) => i.code);

    it("signs against an invoice that never had a collection: warned and recorded, never blocked", async () => {
      // The caller's invoice, delivered and signed; another scope's collection
      // against the same number must not count for the caller.
      await onLiveRun(f.a, "384500");
      await db().stop.updateMany({ where: { tenantId: f.a.tenantId, invoiceNumber: "384500" }, data: { status: "SIGNED", signedAt: new Date() } });
      const { saveTripSheet } = await import("@/lib/trip-data");
      const other = await saveTripSheet(f.b.tenantId, {
        driverId: f.b.driver.id,
        driverName: f.b.driver.name,
        regNo: "REG-B",
        uploadedBy: f.b.admin.id,
        sourceFilename: "other-384500.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "HELDERBERG MOTOR SPARES",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [{ id: "preview-id", collectionNo: "CN-B-500", type: "CREDIT_RETURN", originalInvoiceNo: "384500", status: "PENDING", expectedQty: 1 }],
          },
        ],
      });
      await db().collection.updateMany({ where: { tripSheetId: other.id }, data: { status: "COLLECTED", collectedAt: new Date() } });

      await ingest(f.a, "item-a-407901", { creditNo: "407901", invoiceNo: "384500" });
      expect(await codesOf("item-a-407901")).toEqual(["NO_COLLECTION"]);
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407901" } });
      expect(note.status).toBe("RECEIVED");

      useSession(adminSession(f.a));
      const res = await withCreditGraph(() => sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG }));
      expect(res.status).toBe(200);
      const row = await db().creditNote.findUniqueOrThrow({ where: { id: note.id } });
      expect(row.status).toBe("SIGNED");
      expect((row.acknowledgedIssues as { code: string }[]).map((i) => i.code)).toEqual(["NO_COLLECTION"]);
    });

    it("signs against an invoice still on a live run: names the run, records it, never blocks", async () => {
      await onLiveRun(f.a, "384600");
      await ingest(f.a, "item-a-407902", { creditNo: "407902", invoiceNo: "384600" });
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407902" } });
      expect(note.status).toBe("RECEIVED");
      expect(await codesOf("item-a-407902")).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);
      expect(JSON.stringify(note.issues)).toContain(f.a.driver.name);

      // The list row carries the warnings.
      const { GET } = await import("@/app/api/credit-notes/route");
      useSession(adminSession(f.a));
      const list = await (await GET(req("/api/credit-notes?view=page&q=407902"))).json();
      expect(list.creditNotes[0].chainWarnings.map((w: { code: string }) => w.code)).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);

      // A screen that loaded before the run went out showed only "no collection":
      // refused, nothing signed, the warnings as they are now returned.
      const shown = (note.issues as { code: string; message: string }[]).map((i) => i.message);
      const stale = await withCreditGraph(() =>
        sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG, shownWarnings: shown.slice(1) })
      );
      expect(stale.status).toBe(409);
      const staleBody = await stale.json();
      expect(staleBody.code).toBe("WARNINGS_CHANGED");
      expect(staleBody.issues.map((i: { code: string }) => i.code)).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).status).toBe("RECEIVED");

      const res = await withCreditGraph(() =>
        sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG, shownWarnings: shown })
      );
      expect(res.status).toBe(200);
      const row = await db().creditNote.findUniqueOrThrow({ where: { id: note.id } });
      expect((row.acknowledgedIssues as { code: string }[]).map((i) => i.code)).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);

      // Another scope's run of the same number says nothing about B's own notes.
      await ingest(f.b, "item-b-407902", { creditNo: "407902", invoiceNo: "384600" });
      expect(await codesOf("item-b-407902")).toEqual(["INVOICE_UNKNOWN", "NO_COLLECTION"]);
    });

    it("signs against an invoice Signex has never seen: a warning, no invoice linked", async () => {
      await ingest(f.a, "item-a-407903", { creditNo: "407903", invoiceNo: "999123" });
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407903" } });
      expect(note).toMatchObject({ status: "RECEIVED", invoiceId: null });
      expect(await codesOf("item-a-407903")).toEqual(["INVOICE_UNKNOWN", "NO_COLLECTION"]);

      useSession(adminSession(f.a));
      const res = await withCreditGraph(() => sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG }));
      expect(res.status).toBe(200);
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).status).toBe("SIGNED");
    });

    it("never says an invoice is not signed when its signed copy could not be looked up", async () => {
      const { reassessCreditNote } = await import("@/lib/credit-intake");
      // A delivered invoice whose trip has been completed: the only proof is its
      // signed copy in signed/, looked up by name (the index is not ready).
      await db().invoice.create({
        data: { tenantId: f.a.tenantId, invoiceNo: "IV-384700", invoiceNoNormalized: "384700", pdfFilename: "IV-384700.pdf" },
      });
      const account = await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId } });
      await db().cloudAccount.update({ where: { id: account.id }, data: { invoiceIndexReadyAt: null } });

      let answer: "fail" | "none" | "filed" = "fail";
      const lookups: string[] = [];
      const onSignedCopy = async <T,>(run: () => Promise<T>): Promise<T> => {
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url: any, init: any) => {
          const u = decodeURIComponent(String(url));
          if ((init?.method ?? "GET") === "GET" && /:\/signed\/IV-384700\.pdf/i.test(u)) {
            lookups.push(`${u} ${init?.headers?.Authorization ?? ""}`);
            if (answer === "fail") return new Response("upstream", { status: 500 });
            if (answer === "none") return new Response("{}", { status: 404 });
            return new Response(JSON.stringify({ id: "signed-384700", name: "IV-384700.pdf", file: {} }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return original(url, init);
        });
        try {
          return await run();
        } finally {
          fetchMock.mockImplementation(original);
        }
      };

      try {
        // The lookup fails: no warning, rather than "not signed" on a guess.
        await onSignedCopy(() => ingest(f.a, "item-a-407904", { creditNo: "407904", invoiceNo: "384700" }));
        expect(await codesOf("item-a-407904")).toEqual(["NO_COLLECTION"]);
        expect(lookups.length).toBeGreaterThan(0);
        expect(lookups.every((l) => l.includes("access-token-A"))).toBe(true);
        const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407904" } });

        // No signed copy, for certain: the warning.
        answer = "none";
        await onSignedCopy(() => reassessCreditNote(f.a.tenantId, note.id));
        expect(await codesOf("item-a-407904")).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);

        // The folder look could not tell: the list keeps what the note said.
        await reassessCreditNote(f.a.tenantId, note.id, new Map([["384700", null]]));
        expect(await codesOf("item-a-407904")).toEqual(["INVOICE_NOT_SIGNED", "NO_COLLECTION"]);

        // Opening it reads afresh: a failed lookup drops the warning again.
        answer = "fail";
        await onSignedCopy(() => reassessCreditNote(f.a.tenantId, note.id));
        expect(await codesOf("item-a-407904")).toEqual(["NO_COLLECTION"]);

        // Filed: proven, no warning.
        answer = "filed";
        await onSignedCopy(() => reassessCreditNote(f.a.tenantId, note.id));
        expect(await codesOf("item-a-407904")).toEqual(["NO_COLLECTION"]);
      } finally {
        await db().cloudAccount.update({ where: { id: account.id }, data: { invoiceIndexReadyAt: account.invoiceIndexReadyAt } });
      }
    });

    it("rejecting is the owner's alone, needs a reason, and frees the credit number", async () => {
      const { PUT } = await import("@/app/api/credit-notes/[id]/route");
      const theirs = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-b-407712" } });

      useSession(adminSession(f.a));
      expect(
        (await PUT(req(`/api/credit-notes/${theirs.id}`, { method: "PUT", body: { action: "reject", reason: "Not ours" } }), params({ id: theirs.id }))).status
      ).toBe(404);

      useSession(adminSession(f.b));
      expect(
        (await PUT(req(`/api/credit-notes/${theirs.id}`, { method: "PUT", body: { action: "reject", reason: "" } }), params({ id: theirs.id }))).status
      ).toBe(400);
      const ok = await PUT(
        req(`/api/credit-notes/${theirs.id}`, { method: "PUT", body: { action: "reject", reason: "Raised against the wrong customer" } }),
        params({ id: theirs.id })
      );
      expect(ok.status).toBe(200);
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({
        status: "REJECTED",
        creditNoClaim: null,
        rejectReason: "Raised against the wrong customer",
        rejectedBy: f.b.admin.name,
      });
    });
    it("typing in what was not read: the caller's own note only, conditional on what was opened, kept over a re-read", async () => {
      const { GET, PUT } = await import("@/app/api/credit-notes/[id]/route");
      const { ingestCreditNote } = await import("@/lib/credit-intake");
      const put = (id: string, body: object) => PUT(req(`/api/credit-notes/${id}`, { method: "PUT", body }), params({ id }));
      const reread = (opts: { discardCorrections?: boolean } = {}) =>
        notePdf({ creditNo: "407950", invoiceNo: null }).then((pdf) =>
          ingestCreditNote(
            f.a.tenantId,
            { itemId: "item-a-407950", filename: "CR-407950.pdf", subfolder: "Originals", lastModified: new Date().toISOString() },
            pdf,
            opts
          )
        );

      // A note whose invoice could not be read: nothing linked, sent for review.
      expect(await reread()).toMatchObject({ outcome: "read", status: "NEEDS_REVIEW" });
      const note = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407950" } });
      expect(note).toMatchObject({ tenantId: f.a.tenantId, invoiceNo: null, invoiceId: null, correctedFields: [] });

      useSession(adminSession(f.a));
      const opened = (await (await GET(req(`/api/credit-notes/${note.id}`), params({ id: note.id }))).json()).creditNote;
      expect(opened.version).toEqual(expect.any(String));

      // Another scope's ADMIN: 404, and nothing is written. A driver: 403.
      useSession(adminSession(f.b));
      expect((await put(note.id, { action: "correct", basedOn: opened.version, details: { invoiceNo: "384281" } })).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await put(note.id, { action: "correct", basedOn: opened.version, details: { invoiceNo: "384281" } })).status).toBe(403);
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ invoiceNo: null, correctedFields: [] });

      useSession(adminSession(f.a));
      // Not a number Signex can key on.
      expect((await put(note.id, { action: "correct", basedOn: opened.version, details: { invoiceNo: "ABC" } })).status).toBe(400);
      // A credit number the caller's own signed note holds: refused, neither note rejected.
      const dup = await put(note.id, { action: "correct", basedOn: opened.version, details: { creditNo: "CR-407712" } });
      expect(dup.status).toBe(409);
      expect((await dup.json()).code).toBe("DUPLICATE_CREDIT_NO");
      expect(await db().creditNote.count({ where: { tenantId: f.a.tenantId, status: "REJECTED", sourceItemId: "item-a-407950" } })).toBe(0);

      // The invoice typed in links the caller's own invoice row (B holds one with the same number).
      const saved = await put(note.id, {
        action: "correct",
        basedOn: opened.version,
        details: { invoiceNo: "IV-384281", deliverToName: "Helderberg Motor Spares", creditNo: "407950" },
      });
      expect(saved.status).toBe(200);
      expect((await saved.json()).creditNote).toMatchObject({ invoiceNo: "IV-384281", correctedFields: ["invoiceNo", "deliverToName"] });
      const corrected = await db().creditNote.findUniqueOrThrow({ where: { id: note.id }, include: { invoice: true } });
      expect(corrected).toMatchObject({ invoiceNoNormalized: "384281", correctedBy: f.a.admin.name });
      expect(corrected.invoice?.tenantId).toBe(f.a.tenantId);
      expect(((corrected.issues as unknown as { code: string }[]) ?? []).map((i) => i.code)).not.toContain("INVOICE_NO_UNREAD");
      const audit = await db().auditLog.findFirstOrThrow({ where: { action: "CREDIT_NOTE_CORRECT", entityId: note.id } });
      expect(audit.tenantId).toBe(f.a.tenantId);

      // A form (or a sign screen) opened before that save is refused, and told what is there now.
      const stale = await put(note.id, { action: "correct", basedOn: opened.version, details: { accountNo: "X1" } });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "NOTE_CHANGED", creditNote: { invoiceNo: "IV-384281" } });
      const staleSign = await sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG, acknowledgement: "Checked by hand", version: opened.version });
      expect(staleSign.status).toBe(409);
      expect((await staleSign.json()).code).toBe("NOTE_CHANGED");
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).status).not.toBe("SIGNED");

      // The file re-saved and read again: what was typed stays, the rest is the read's.
      await reread();
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({
        invoiceNo: "IV-384281",
        invoiceNoNormalized: "384281",
        deliverToName: "Helderberg Motor Spares",
        correctedFields: ["invoiceNo", "deliverToName"],
      });

      // Each field remembers who typed it: a colleague's later fix names only theirs.
      const current = (await (await GET(req(`/api/credit-notes/${note.id}`), params({ id: note.id }))).json()).creditNote;
      const { correctCreditNote } = await import("@/lib/credit-correction");
      expect(await correctCreditNote(f.a.tenantId, note.id, { details: { accountNo: "C9" }, basedOn: current.version }, "Bob")).toMatchObject({
        outcome: "saved",
      });
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).correctedFieldBy).toEqual({
        invoiceNo: f.a.admin.name,
        deliverToName: f.a.admin.name,
        accountNo: "Bob",
      });

      // The file re-saved as something that cannot be read: typed values kept,
      // but the note is flagged — its lines came from the earlier copy.
      const unreadable = (lastModified: string) =>
        ingestCreditNote(
          f.a.tenantId,
          { itemId: "item-a-407950", filename: "CR-407950.pdf", subfolder: "Originals", lastModified },
          Buffer.from("not a pdf at all")
        );
      const resavedAt = new Date(Date.now() + 60_000).toISOString();
      expect(await unreadable(resavedAt)).toMatchObject({ outcome: "unread" });
      const flagged = await db().creditNote.findUniqueOrThrow({ where: { id: note.id } });
      expect(flagged).toMatchObject({ status: "NEEDS_REVIEW", invoiceNo: "IV-384281", accountNo: "C9" });
      expect(flagged.readError).toEqual(expect.any(String));
      const reopened = (await (await GET(req(`/api/credit-notes/${note.id}`), params({ id: note.id }))).json()).creditNote;
      expect(reopened.version).not.toBe(current.version);
      const blocked = await sign(note.id, { signedByName: "Thabo Mokoena", signatureImage: SIGNATURE_PNG, acknowledgement: "Checked by hand", version: reopened.version });
      expect(blocked.status).toBe(400);
      // The same file again (nothing re-saved): nothing more happens.
      expect(await unreadable(resavedAt)).toMatchObject({ outcome: "unread" });
      // The office confirms the details as they stand: the flag clears, nothing marked typed.
      // Saving nothing without saying so is not a confirmation.
      expect((await put(note.id, { action: "correct", basedOn: reopened.version, details: {} })).status).toBe(200);
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).readError).toEqual(expect.any(String));
      expect((await put(note.id, { action: "correct", basedOn: reopened.version, details: {}, confirm: true })).status).toBe(200);
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({
        readError: null,
        correctedFields: ["invoiceNo", "accountNo", "deliverToName"],
      });

      // "Read again", asked to replace what was typed: the read's values, nothing typed.
      await reread({ discardCorrections: true });
      expect(await db().creditNote.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({
        invoiceNo: null,
        invoiceId: null,
        correctedFields: [],
        correctedBy: null,
        correctedFieldBy: null,
        correctedAt: null,
      });

      // Out of the way of the backup's register below.
      expect((await put(note.id, { action: "reject", reason: "Test note" })).status).toBe(200);
    });

    it("bulk correction: the caller's own live notes only, each row on its own version", async () => {
      const bulk = await import("@/app/api/credit-notes/bulk/route");
      const { ingestCreditNote } = await import("@/lib/credit-intake");
      for (const creditNo of ["407960", "407961"]) {
        await ingestCreditNote(
          f.a.tenantId,
          { itemId: `item-a-${creditNo}`, filename: `CR-${creditNo}.pdf`, subfolder: "Originals", lastModified: new Date().toISOString() },
          await notePdf({ creditNo, invoiceNo: null })
        );
      }
      const [n1, n2] = await Promise.all(
        ["item-a-407960", "item-a-407961"].map((sourceItemId) => db().creditNote.findFirstOrThrow({ where: { sourceItemId } }))
      );
      const signedA = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });
      const post = (edits: object[]) => bulk.POST(req("/api/credit-notes/bulk", { method: "POST", body: { edits } }));

      // B: A's notes are not there, and nothing is written.
      useSession(adminSession(f.b));
      expect((await (await bulk.GET(req(`/api/credit-notes/bulk?ids=${n1.id},${n2.id}`))).json()).rows).toEqual([]);
      const needsReviewB = (await (await bulk.GET(req("/api/credit-notes/bulk?needsReview=1"))).json()).rows;
      expect(needsReviewB.every((r: { id: string }) => r.id !== n1.id && r.id !== n2.id)).toBe(true);
      const theirs = await (await post([{ id: n1.id, version: "x", changes: { invoiceNo: "384281" } }])).json();
      expect(theirs.results).toEqual([expect.objectContaining({ outcome: "not_found" })]);
      useSession(driverSession(f.a));
      expect((await bulk.GET(req(`/api/credit-notes/bulk?ids=${n1.id}`))).status).toBe(403);

      useSession(adminSession(f.a));
      // A signed note is never offered.
      const rows = (await (await bulk.GET(req(`/api/credit-notes/bulk?ids=${n1.id},${n2.id},${signedA.id}`))).json()).rows;
      expect(rows.map((r: { id: string }) => r.id).sort()).toEqual([n1.id, n2.id].sort());
      const row = (id: string) => rows.find((r: { id: string }) => r.id === id);
      expect(row(n1.id).values.invoiceNo).toBe("");

      // n2 is corrected on its own panel after the grid opened.
      const { correctCreditNote } = await import("@/lib/credit-correction");
      await correctCreditNote(f.a.tenantId, n2.id, { details: { accountNo: "C1" }, basedOn: row(n2.id).version }, "someone else");

      const res = await post([
        // A lines key is ignored: the grid never edits lines.
        { id: n1.id, version: row(n1.id).version, changes: { invoiceNo: "IV-384281", deliverToName: "Helderberg Motor Spares", lines: [] } },
        { id: n2.id, version: row(n2.id).version, changes: { invoiceNo: "384281" } },
        { id: signedA.id, version: "x", changes: { invoiceNo: "1" } },
      ]);
      const { results } = await res.json();
      expect(results.map((r: { outcome: string }) => r.outcome)).toEqual(["saved", "changed", "closed"]);
      expect(results[1].values.accountNo).toBe("C1");

      const saved = await db().creditNote.findUniqueOrThrow({ where: { id: n1.id }, include: { lines: true, invoice: true } });
      expect(saved).toMatchObject({ invoiceNoNormalized: "384281", correctedFields: ["invoiceNo", "deliverToName"] });
      expect(saved.invoice?.tenantId).toBe(f.a.tenantId);
      expect(saved.lines.length).toBeGreaterThan(0);
      expect(((saved.issues as unknown as { code: string }[]) ?? []).map((i) => i.code)).not.toContain("INVOICE_NO_UNREAD");
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: n2.id } })).invoiceNo).toBeNull();
      expect((await db().creditNote.findUniqueOrThrow({ where: { id: signedA.id } })).status).toBe("SIGNED");

      // A duplicate credit number is refused for its row only.
      const dup = await (await post([{ id: n2.id, version: results[1].version, changes: { creditNo: "407960" } }])).json();
      expect(dup.results).toEqual([expect.objectContaining({ outcome: "duplicate", field: "creditNo" })]);

      // Out of the way of the backup's register below.
      const { PUT } = await import("@/app/api/credit-notes/[id]/route");
      for (const id of [n1.id, n2.id]) {
        expect((await PUT(req(`/api/credit-notes/${id}`, { method: "PUT", body: { action: "reject", reason: "Test note" } }), params({ id }))).status).toBe(200);
      }
    });

    // ── Backups of signed credit notes ──
    it("a backup of signed credit notes reads the caller's own Signed/ and registers only the caller's notes", async () => {
      const mine = await db().creditNote.findFirstOrThrow({ where: { sourceItemId: "item-a-407712" } });
      expect(mine.status).toBe("SIGNED");
      const filename = mine.signedFilename!;

      // B holds a signed note filed under the SAME name, signed by someone else.
      await db().creditNote.create({
        data: {
          tenantId: f.b.tenantId,
          creditNo: "407712",
          creditNoNormalized: "407712",
          status: "SIGNED",
          signedByName: "Someone In B",
          signedFilename: filename,
          sourceItemId: "b-signed-copy",
          sourceFilename: "CR-407712.pdf",
          sourceFolder: "Signed",
        },
      });

      const pdf = await notePdf();
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const auth: string | undefined = init?.headers?.Authorization;
        graphCalls.push({ url: `${init?.method ?? "GET"} ${u}`, token: auth ? auth.replace("Bearer ", "") : null });
        const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        if (u.includes("items/credits-folder-A/children")) return json({ value: [{ id: "signed-A", name: "Signed", folder: { childCount: 1 } }] });
        // Signed/ found by path in one request (findChildFolderId, #61).
        if (u.toLowerCase().endsWith("items/credits-folder-a:/signed")) return json({ id: "signed-A", name: "Signed", folder: { childCount: 1 } });
        if (u.includes("items/signed-A/children")) {
          return json({ value: [{ id: "signed-file-A", name: filename, size: pdf.length, lastModifiedDateTime: new Date().toISOString(), file: { mimeType: "application/pdf" } }] });
        }
        if (u.includes("items/signed-file-A/content")) return new Response(new Uint8Array(pdf), { status: 200 });
        return json({ value: [] });
      });

      let listed, zipBuffer;
      try {
        const { getBackupableCreditNotes, createBackupZip } = await import("@/lib/backup");
        listed = await getBackupableCreditNotes(f.a.tenantId);
        zipBuffer = await createBackupZip(f.a.tenantId, [], [], [], [filename]);
      } finally {
        fetchMock.mockImplementation(original);
      }

      expect(listed).toEqual([expect.objectContaining({ filename, creditNo: "407712", invoiceNo: "384281" })]);
      expect([...new Set(graphCalls.map((c) => c.token).filter(Boolean))]).toEqual(["access-token-A"]);

      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(zipBuffer);
      const names = Object.keys(zip.files);
      expect(names.some((n) => n.endsWith(`Credit-Notes/${filename}`))).toBe(true);
      const registerName = names.find((n) => n.endsWith("Credit-Notes/credit-register.csv"))!;
      const register = await zip.file(registerName)!.async("string");
      const lines = register.replace(/^﻿/, "").trimEnd().split("\r\n");
      expect(lines).toHaveLength(2); // header + A's one note
      expect(register).toContain("Thabo Mokoena");
      expect(register).not.toContain("Someone In B");
    });

    // ── Deleting credit notes (and their PDFs) ──
    it("delete: the caller's own notes only, their own PDFs, signed ones only when confirmed, nothing half deleted", async () => {
      const route = await import("@/app/api/credit-notes/delete/route");
      const post = (body: object) => route.POST(req("/api/credit-notes/delete", { method: "POST", body }));
      const base = { status: "RECEIVED" as const, sourceFolder: "Originals" };
      const live = await db().creditNote.create({
        data: {
          tenantId: f.a.tenantId,
          ...base,
          creditNo: "408801",
          creditNoNormalized: "408801",
          creditNoClaim: "408801",
          sourceItemId: "del-live",
          sourceFilename: "CR-408801 copy.pdf",
          lines: { create: [{ lineNo: 1, description: "Battery", qty: 1 }] },
        },
      });
      const signed = await db().creditNote.create({
        data: {
          tenantId: f.a.tenantId,
          creditNo: "408802",
          creditNoNormalized: "408802",
          creditNoClaim: "408802",
          status: "SIGNED",
          signedAt: new Date(Date.now() - 3600_000),
          signedByName: "Thabo",
          sourceItemId: "del-signed-original",
          sourceFilename: "CR-408802.pdf",
          sourceFolder: "Signed",
          originalRemoved: true,
          signedFileId: "del-signed-copy",
          signedFilename: "CN408802_INV384281_COL.pdf",
        },
      });
      // Signed a moment ago, its signed copy not filed yet.
      const filing = await db().creditNote.create({
        data: {
          tenantId: f.a.tenantId,
          creditNo: "408803",
          creditNoNormalized: "408803",
          creditNoClaim: "408803",
          status: "SIGNED",
          signedAt: new Date(),
          sourceItemId: "del-filing",
          sourceFilename: "CR-408803.pdf",
          sourceFolder: "Originals",
        },
      });

      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      const deletes: { url: string; token: string | null }[] = [];
      let failSignedCopy = true;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        if (init?.method === "DELETE") {
          const auth: string | undefined = init?.headers?.Authorization;
          deletes.push({ url: u, token: auth ? auth.replace("Bearer ", "") : null });
          if (u.endsWith("items/del-signed-copy") && failSignedCopy) return new Response("boom", { status: 500 });
          return new Response(null, { status: 204 });
        }
        return original(url, init);
      });

      try {
        // B: A's notes are simply not there; nothing is deleted anywhere.
        useSession(adminSession(f.b));
        const theirs = await (await post({ ids: [live.id, signed.id], confirmSigned: true })).json();
        expect(theirs.results).toEqual([
          { id: live.id, outcome: "not_found" },
          { id: signed.id, outcome: "not_found" },
        ]);
        expect(deletes).toEqual([]);
        useSession(driverSession(f.a));
        expect((await post({ ids: [live.id] })).status).toBe(403);

        useSession(adminSession(f.a));
        expect((await post({ ids: Array.from({ length: 26 }, (_, i) => `x${i}`) })).status).toBe(400);
        expect((await post({ ids: [] })).status).toBe(400);

        // Not confirmed: the live note goes (its PDF too, with A's own token);
        // the signed one is asked about, the one being filed is held.
        const first = await (await post({ ids: [live.id, signed.id, filing.id], reason: "Duplicate of 408800" })).json();
        expect(first.results).toEqual([
          expect.objectContaining({ id: live.id, outcome: "deleted", files: 1 }),
          expect.objectContaining({ id: signed.id, outcome: "needs_confirm" }),
          expect.objectContaining({ id: filing.id, outcome: "needs_confirm" }),
        ]);
        expect(deletes).toEqual([{ url: expect.stringMatching(/items\/del-live$/), token: "access-token-A" }]);
        expect(await db().creditNote.findFirst({ where: { id: live.id } })).toBeNull();
        expect(await db().creditNoteLine.count({ where: { creditNoteId: live.id } })).toBe(0);
        const audit = await db().auditLog.findFirstOrThrow({ where: { tenantId: f.a.tenantId, entity: "credit_note", entityId: live.id } });
        expect(audit.action).toBe("FILE_DELETE");
        expect(audit.metadata).toMatchObject({ creditNo: "408801", status: "RECEIVED", filenames: ["CR-408801 copy.pdf"], reason: "Duplicate of 408800" });

        // Confirmed, but the signed copy will not delete: nothing of it goes.
        deletes.length = 0;
        const failed = await (await post({ ids: [signed.id, filing.id], confirmSigned: true })).json();
        expect(failed.results).toEqual([
          expect.objectContaining({ id: signed.id, outcome: "failed", error: expect.stringContaining("Nothing was deleted") }),
          expect.objectContaining({ id: filing.id, outcome: "busy" }),
        ]);
        expect(await db().creditNote.findFirst({ where: { id: signed.id } })).not.toBeNull();
        expect(await db().creditNote.findFirst({ where: { id: filing.id } })).not.toBeNull();
        // The original was replaced by the signed copy: only the copy is asked for.
        expect(deletes.map((d) => d.url)).toEqual([expect.stringMatching(/items\/del-signed-copy$/)]);

        failSignedCopy = false;
        const second = await (await post({ ids: [signed.id], confirmSigned: true })).json();
        expect(second.results).toEqual([expect.objectContaining({ id: signed.id, outcome: "deleted", files: 1 })]);
        expect(await db().creditNote.findFirst({ where: { id: signed.id } })).toBeNull();
        // Its number is free again.
        expect(await db().creditNote.count({ where: { creditNoClaim: "408802" } })).toBe(0);
      } finally {
        fetchMock.mockImplementation(original);
        await db().creditNote.deleteMany({ where: { id: { in: [live.id, signed.id, filing.id] } } });
      }
    });
  });
  // ── Courier: Active / Completed, and delete from the list ──────
  describe("who a collection receipt names", () => {
    it("the branch's company, then the branch; never the installation's COMPANY_NAME", async () => {
      const { readCollectionDeclaration } = await import("@/lib/config");
      const tenant = await db().tenant.findUniqueOrThrow({ where: { id: f.a.tenantId } });
      const before = process.env.COMPANY_NAME;
      process.env.COMPANY_NAME = "Signex";
      const company = await db().company.create({ data: { name: "Receipt Holdings" } });
      try {
        await db().tenant.update({ where: { id: f.a.tenantId }, data: { companyName: "Receipt Branch" } });
        expect(await readCollectionDeclaration(f.a.tenantId)).toContain("approval by Receipt Branch.");

        await db().tenant.update({ where: { id: f.a.tenantId }, data: { companyId: company.id } });
        const text = await readCollectionDeclaration(f.a.tenantId);
        expect(text).toContain("approval by Receipt Holdings.");
        expect(text).not.toContain("Signex");
        // Scope B has no company: its own name, not scope A's company.
        expect(await readCollectionDeclaration(f.b.tenantId)).not.toContain("Receipt Holdings");
      } finally {
        await db().tenant.update({ where: { id: f.a.tenantId }, data: { companyId: tenant.companyId, companyName: tenant.companyName } });
        await db().company.delete({ where: { id: company.id } });
        if (before === undefined) delete process.env.COMPANY_NAME;
        else process.env.COMPANY_NAME = before;
      }
    });
  });

  describe("the Courier tabs", () => {
    const sheet = (fx: typeof f.a, no: string, status: "AWAITING_COLLECTION" | "COLLECTED" | "DELIVERED") =>
      db().courierTripSheet.create({
        data: {
          tenantId: fx.tenantId,
          courierSheetNo: no,
          sheetDate: new Date("2026-11-03"),
          customerName: "TAB MOTORS",
          status,
          sourceFileName: `cts-${no}.xlsx`,
          importedById: fx.admin.id,
        },
      });

    it("sorts by status, completes a sheet when the courier signs, and deletes only before the handover", async () => {
      const open = await sheet(f.a, "TAB-1", "AWAITING_COLLECTION");
      const signed = await sheet(f.a, "TAB-2", "AWAITING_COLLECTION");
      const done = await sheet(f.a, "TAB-3", "DELIVERED");
      const other = await sheet(f.b, "TAB-4", "DELIVERED");
      const { GET } = await import("@/app/api/courier/route");
      const { DELETE } = await import("@/app/api/courier/[id]/route");
      useSession(adminSession(f.a));
      const list = async (tab: string) => {
        const body = await (await GET(req(`/api/courier?view=page&q=TAB-&tab=${tab}`))).json();
        return body.sheets.map((s: { courierSheetNo: string }) => s.courierSheetNo).sort();
      };
      try {
        expect(await list("active")).toEqual(["TAB-1", "TAB-2"]);
        expect(await list("completed")).toEqual(["TAB-3"]);

        // The courier signing (COLLECTED) is what completes it — nothing waits on the customer.
        await db().courierTripSheet.update({ where: { id: signed.id }, data: { status: "COLLECTED" } });
        expect(await list("active")).toEqual(["TAB-1"]);
        expect(await list("completed")).toEqual(["TAB-2", "TAB-3"]);

        const del = (id: string) => DELETE(req(`/api/courier/${id}`, { method: "DELETE" }), params({ id }));
        expect((await del(done.id)).status).toBe(409);
        expect((await del(other.id)).status).toBe(404);
        expect((await del(open.id)).status).toBe(200);
        expect(await list("active")).toEqual([]);
        expect(await db().courierTripSheet.count({ where: { id: { in: [done.id, other.id] } } })).toBe(2);
      } finally {
        await db().courierTripSheet.deleteMany({ where: { courierSheetNo: { startsWith: "TAB-" } } });
      }
    });
  });

  // ── The office's decision on a credit return ─────────────────────────
  describe("a collection once the driver has signed: done, no decision", () => {
    /** A one-stop run whose CR collection the driver has just brought back. */
    async function collectedCR(fx: typeof f.a, collectionNo: string, originalInvoiceNo: string | null = "555001") {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-RV",
        uploadedBy: fx.admin.id,
        sourceFilename: `review-${collectionNo}.csv`,
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "REVIEW MOTORS",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              { id: "preview-id", collectionNo, type: "CREDIT_RETURN", originalInvoiceNo, status: "PENDING", expectedQty: 1 },
            ],
          },
        ],
      });
      const collection = await db().collection.findFirstOrThrow({ where: { tripSheetId: trip.id, collectionNo } });
      await db().collection.update({
        where: { id: collection.id },
        data: { status: "COLLECTED", collectedQty: 1, collectedAt: new Date(), driverId: fx.driver.id, signedByName: "Customer" },
      });
      return { trip, collection };
    }

    it("the trip completes and the collection is Completed at once — nothing waits on the office", async () => {
      const { trip, collection } = await collectedCR(f.a, "RV-1");
      const { GET } = await import("@/app/api/collections/route");
      useSession(adminSession(f.a));
      const rows = async (tab: string) =>
        (await (await GET(req(`/api/collections?view=page&q=RV-1&tab=${tab}`))).json()).collections.map((c: any) => c.rowId);

      expect(await rows("active")).toEqual([]);
      expect(await rows("completed")).toEqual([collection.id]);
      const { completeTripSheet } = await import("@/lib/trip-data");
      expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin")).success).toBe(true);
      expect(await rows("completed")).toEqual([collection.id]);

      // The counts no longer carry an approval queue; another scope sees nothing.
      const body = await (await GET(req("/api/collections?view=page&q=RV-1"))).json();
      expect(body.counts.awaitingApproval).toBeUndefined();
      useSession(adminSession(f.b));
      expect(await rows("completed")).toEqual([]);
    });

    it("the Collections badge counts only what is still to collect on a live run, per scope", async () => {
      const { navBadges } = await import("@/lib/nav-badges");
      const { trip } = await collectedCR(f.a, "RV-BADGE");
      const before = await navBadges(f.a.tenantId);
      await db().collection.updateMany({ where: { tripSheetId: trip.id }, data: { status: "PENDING", collectedAt: null } });
      expect((await navBadges(f.a.tenantId)).collections).toBe(before.collections + 1);
      const inB = await navBadges(f.b.tenantId);
      await db().collection.updateMany({ where: { tripSheetId: trip.id }, data: { status: "COLLECTED", collectedAt: new Date() } });
      expect((await navBadges(f.b.tenantId)).collections).toBe(inB.collections);
    });

    it("the list carries each line's reason, live and archived, in the caller's scope only", async () => {
      const { trip, collection } = await collectedCR(f.a, "RV-REASON");
      await db().collectionLine.create({
        data: {
          tenantId: f.a.tenantId,
          collectionId: collection.id,
          lineNo: 1,
          itemCode: "REG",
          description: "12V REG",
          qtyListed: 2,
          qtyCollected: 1,
          diffReason: "DAMAGED",
          reasonCode: "ORDERED IN ERROR",
        },
      });
      const { GET } = await import("@/app/api/collections/route");
      const { completeTripSheet } = await import("@/lib/trip-data");
      const find = async () => {
        const body = await (await GET(req("/api/collections?view=page&q=RV-REASON"))).json();
        return body.collections.filter((c: any) => c.rowId === collection.id);
      };
      const expected = { item: "REG", sheetReason: "ORDERED IN ERROR", difference: "Listed 2 · Collected 1 · Damaged" };

      useSession(adminSession(f.a));
      expect((await find())[0]).toMatchObject({ archived: false, reasonLines: [expected] });
      expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin")).success).toBe(true);
      expect((await find())[0]).toMatchObject({ archived: true, reasonLines: [expected] });
      // The reason is searchable, and the CSV spells it out.
      const byReason = await (await GET(req("/api/collections?view=page&q=ORDERED"))).json();
      expect(byReason.collections.map((c: any) => c.rowId)).toContain(collection.id);
      const csv = await (await GET(req("/api/collections?view=page&q=RV-REASON&format=csv"))).text();
      expect(csv).toContain("ORDERED IN ERROR");

      useSession(adminSession(f.b));
      expect(await find()).toEqual([]);
    });

    it("the signed receipt's flag reaches the list, the trip card and the archive", async () => {
      const { trip, collection } = await collectedCR(f.a, "RV-9", "384321");
      await db().collection.update({
        where: { id: collection.id },
        data: { signedIncludesSource: true, signedFilePath: "RV-9-signed.pdf", sourceFilePath: "RV-9.pdf" },
      });
      const { listCollections, completeTripSheet, getCompletedTripSheets } = await import("@/lib/trip-data");
      const flagOf = async () =>
        (await listCollections(f.a.tenantId, {})).find((c) => c.collectionNo === "RV-9")?.signedIncludesSource;

      expect(await flagOf()).toBe(true);
      expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin")).success).toBe(true);
      expect(await flagOf()).toBe(true);
      const archived = (await getCompletedTripSheets(f.a.tenantId)).flatMap((t) => t.collections).find((c) => c.collectionNo === "RV-9");
      expect(archived?.signedIncludesSource).toBe(true);
    });

  });
  // ── The invoice chain ────────────────────────────────────────────────
  describe("the invoice chain", () => {
    it("shows only the caller's own collections and credit notes, and is 404 to another scope", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      // The same invoice number collected in both scopes.
      for (const [fx, no] of [[f.a, "CH-A"], [f.b, "CH-B"]] as const) {
        await saveTripSheet(fx.tenantId, {
          driverId: fx.driver.id,
          driverName: fx.driver.name,
          regNo: "REG-CH",
          uploadedBy: fx.admin.id,
          sourceFilename: `chain-${no}.csv`,
          stops: [
            {
              stopNumber: 1,
              invoiceNumber: "",
              customerName: "CHAIN MOTORS",
              address: "",
              nop: 0,
              status: "PENDING",
              collections: [{ id: "preview-id", collectionNo: no, type: "CREDIT_RETURN", originalInvoiceNo: "777001", status: "PENDING", expectedQty: 1 }],
            },
          ],
        });
      }
      const invA = await db().invoice.findFirstOrThrow({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: "777001" } });

      const { GET } = await import("@/app/api/invoice-records/[id]/route");
      useSession(adminSession(f.a));
      const res = await GET(req(`/api/invoice-records/${invA.id}`), params({ id: invA.id }));
      expect(res.status).toBe(200);
      const chain = await res.json();
      expect(chain.collections.map((c: { collectionNo: string }) => c.collectionNo)).toEqual(["CH-A"]);
      expect(chain.status).toBe("COLLECTION_PENDING");

      useSession(adminSession(f.b));
      expect((await GET(req(`/api/invoice-records/${invA.id}`), params({ id: invA.id }))).status).toBe(404);
      useSession(driverSession(f.a));
      expect((await GET(req(`/api/invoice-records/${invA.id}`), params({ id: invA.id }))).status).toBe(403);
    });

    it("chain statuses for a page of invoices read only the caller's scope", async () => {
      const { chainStatuses } = await import("@/lib/invoice-chain");
      const invA = await db().invoice.findFirstOrThrow({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: "777001" } });
      // B asking about A's invoice id sees nothing of it.
      const forB = await chainStatuses(f.b.tenantId, [invA.id], new Map([[invA.id, true]]));
      expect(forB.get(invA.id)).toBe("DELIVERED");
      const forA = await chainStatuses(f.a.tenantId, [invA.id], new Map([[invA.id, true]]));
      expect(forA.get(invA.id)).toBe("COLLECTION_PENDING");
    });
  });
  // ── Exceptions ───────────────────────────────────────────────────────
  describe("the exceptions screen", () => {
    it("lists only the caller's own exceptions, and is closed to drivers", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-EX",
        uploadedBy: f.a.admin.id,
        sourceFilename: "exceptions.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "EXCEPTION MOTORS",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [{ id: "preview-id", collectionNo: "EX-FAIL", type: "CREDIT_RETURN", originalInvoiceNo: "888001", status: "PENDING", expectedQty: 1 }],
          },
        ],
      });
      const collection = await db().collection.findFirstOrThrow({ where: { tripSheetId: trip.id, collectionNo: "EX-FAIL" } });
      await db().collection.update({
        where: { id: collection.id },
        data: { status: "NOT_AVAILABLE", exceptionReason: "Customer not ready", collectedAt: new Date(), driverId: f.a.driver.id },
      });

      const { GET } = await import("@/app/api/exceptions/route");
      const failedIn = async () => {
        const body = await (await GET(req("/api/exceptions"))).json();
        return body.lists.find((l: { key: string }) => l.key === "failed_collection").rows.map((r: { number: string }) => r.number);
      };

      useSession(adminSession(f.a));
      expect(await failedIn()).toContain("EX-FAIL");
      const csv = await (await GET(req("/api/exceptions?format=csv"))).text();
      expect(csv).toContain("EX-FAIL");

      useSession(adminSession(f.b));
      expect(await failedIn()).not.toContain("EX-FAIL");
      expect(await (await GET(req("/api/exceptions?format=csv"))).text()).not.toContain("EX-FAIL");

      useSession(driverSession(f.a));
      expect((await GET(req("/api/exceptions"))).status).toBe(403);
    });

    it("a credit return is credited by a signed note on its invoice — the caller's own note only", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-EX",
        uploadedBy: f.a.admin.id,
        sourceFilename: "exceptions-uncredited.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "EXCEPTION MOTORS",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [{ id: "preview-id", collectionNo: "EX-OLD", type: "CREDIT_RETURN", originalInvoiceNo: "888002", status: "PENDING", expectedQty: 1 }],
          },
        ],
      });
      await db().collection.updateMany({
        where: { tripSheetId: trip.id },
        data: { status: "COLLECTED", collectedAt: new Date(Date.now() - 30 * 86_400_000), driverId: f.a.driver.id },
      });
      const signedNote = (tenantId: string, itemId: string) =>
        db().creditNote.create({
          data: {
            tenantId,
            creditNo: "488002",
            creditNoNormalized: "488002",
            invoiceNo: "888002",
            invoiceNoNormalized: "888002",
            status: "SIGNED",
            signedAt: new Date(),
            sourceItemId: itemId,
            sourceFilename: "CR-488002.pdf",
            sourceFolder: "Signed",
          },
        });

      const { GET } = await import("@/app/api/exceptions/route");
      const uncredited = async () => {
        const body = await (await GET(req("/api/exceptions"))).json();
        return body.lists.find((l: { key: string }) => l.key === "uncredited").rows.map((r: { number: string }) => r.number);
      };
      useSession(adminSession(f.a));

      // Another scope's signed note on the same number credits nothing here.
      await signedNote(f.b.tenantId, "ex-note-b");
      expect(await uncredited()).toContain("EX-OLD");
      await signedNote(f.a.tenantId, "ex-note-a");
      expect(await uncredited()).not.toContain("EX-OLD");

      // A second return on the same invoice, back after that note was signed,
      // is still waiting for a credit.
      const second = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-EX",
        uploadedBy: f.a.admin.id,
        sourceFilename: "exceptions-uncredited-2.csv",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "",
            customerName: "EXCEPTION MOTORS",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [{ id: "preview-id", collectionNo: "EX-LATER", type: "CREDIT_RETURN", originalInvoiceNo: "888002", status: "PENDING", expectedQty: 1 }],
          },
        ],
      });
      // Came back 10 days ago, after the cutoff; the note was signed before it.
      await db().creditNote.updateMany({
        where: { tenantId: f.a.tenantId, sourceItemId: "ex-note-a" },
        data: { signedAt: new Date(Date.now() - 20 * 86_400_000) },
      });
      await db().collection.updateMany({
        where: { tripSheetId: second.id },
        data: { status: "COLLECTED", collectedAt: new Date(Date.now() - 10 * 86_400_000), driverId: f.a.driver.id },
      });
      const after = await uncredited();
      expect(after).toContain("EX-LATER");
      expect(after).not.toContain("EX-OLD");
    });
  });
  // ── The audit log ───────────────────────────────────────────────────
  describe("the audit log", () => {
    const latest = (where: Record<string, unknown>) =>
      db().auditLog.findFirst({ where, orderBy: { createdAt: "desc" } });

    it("is append-only: the database refuses to rewrite or erase an entry", async () => {
      const row = await db().auditLog.create({
        data: { action: "CONFIG_UPDATE", entity: "config", details: "original", tenantId: f.a.tenantId },
      });
      await expect(
        db().auditLog.update({ where: { id: row.id }, data: { details: "rewritten" } })
      ).rejects.toThrow(/append-only/);
      await expect(db().auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
      expect((await db().auditLog.findUnique({ where: { id: row.id } }))?.details).toBe("original");
    });

    it("names who did it — the session's account, role and device — without the caller passing it", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      useSession(adminSession(f.a));
      const before = (await db().driver.findUniqueOrThrow({ where: { id: f.a.driver.id } })).name;

      const res = await PUT(
        req("/api/drivers", { method: "PUT", body: { id: f.a.driver.id, name: "Audit Rename" } })
      );
      expect(res.status).toBe(200);

      const entry = await latest({ action: "DRIVER_UPDATE", entityId: f.a.driver.id });
      expect(entry).toMatchObject({
        actorId: f.a.admin.id,
        actorRole: "ADMIN",
        deviceId: "test-device",
        tenantId: f.a.tenantId,
        metadata: { name: { from: before, to: "Audit Rename" } },
      });

      await PUT(req("/api/drivers", { method: "PUT", body: { id: f.a.driver.id, name: before } }));
    });

    it("records a failed sign-in against the account, and an unknown name without recording it", async () => {
      const { login } = await import("@/lib/accounts");

      expect((await login(CREDENTIALS.admin("A").username, "not-the-password1")).success).toBe(false);
      expect(await latest({ action: "LOGIN_FAILED", entityId: f.a.admin.id })).toMatchObject({
        entity: "admin",
        userName: CREDENTIALS.admin("A").username,
        details: "Wrong password",
        tenantId: f.a.tenantId,
        actorId: null,
      });

      // Possibly a password typed into the username box: not written down.
      expect((await login("maybe.a.password1", "whatever-pass1")).success).toBe(false);
      const unknown = await latest({ action: "LOGIN_FAILED", entity: "auth" });
      expect(unknown).toMatchObject({ details: "Unknown username", userName: null, tenantId: null });
    });

    it("records the right password for a deactivated account as a refused sign-in", async () => {
      const { login } = await import("@/lib/accounts");
      await db().admin.update({ where: { id: f.b.admin.id }, data: { active: false } });
      try {
        expect((await login(CREDENTIALS.admin("B").username, CREDENTIALS.admin("B").password)).success).toBe(false);
        expect(await latest({ action: "LOGIN_FAILED", entityId: f.b.admin.id })).toMatchObject({
          details: "Account deactivated",
        });
      } finally {
        await db().admin.update({ where: { id: f.b.admin.id }, data: { active: true } });
      }
    });

    it("logs a sign-in once the session has started, as the account signing in", async () => {
      const { POST } = await import("@/app/api/auth/login/route");
      useSession(null);
      const res = await POST(
        req("/api/auth/login", {
          method: "POST",
          body: { username: CREDENTIALS.driver("A").username, password: CREDENTIALS.driver("A").password },
        })
      );
      expect(res.status).toBe(200);
      expect(await latest({ action: "LOGIN", entityId: f.a.driver.id })).toMatchObject({
        actorId: f.a.driver.id,
        actorRole: "DRIVER",
        deviceId: "test-device",
        tenantId: f.a.tenantId,
      });
    });

    it("logs a sign-out as the account signing out", async () => {
      const { POST } = await import("@/app/api/auth/logout/route");
      useSession(adminSession(f.b));
      expect((await POST()).status).toBe(200);
      expect(await latest({ action: "LOGOUT", entityId: f.b.admin.id })).toMatchObject({
        actorId: f.b.admin.id,
        actorRole: "ADMIN",
        tenantId: f.b.tenantId,
      });
    });

    it("logs a password reset and a username change separately, and never the password", async () => {
      const { PATCH } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const secret = "Audit-Secret-99";

      const res = await PATCH(
        req("/api/admin/users", {
          method: "PATCH",
          body: { id: f.b.admin.id, password: secret, username: "office.b.renamed" },
        })
      );
      expect(res.status).toBe(200);

      expect(await latest({ action: "PASSWORD_CHANGE", entityId: f.b.admin.id })).toMatchObject({
        actorId: f.superAdmin.id,
        actorRole: "SUPER_ADMIN",
        metadata: { self: false },
      });
      expect(await latest({ action: "USERNAME_CHANGE", entityId: f.b.admin.id })).toMatchObject({
        metadata: { from: CREDENTIALS.admin("B").username, to: "office.b.renamed" },
      });
      const leaks = await db().$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM "AuditLog"
        WHERE "details" LIKE ${"%" + secret + "%"} OR "metadata"::text LIKE ${"%" + secret + "%"}`;
      expect(Number(leaks[0].n)).toBe(0);

      // Restore for the rest of the suite.
      await PATCH(
        req("/api/admin/users", {
          method: "PATCH",
          body: {
            id: f.b.admin.id,
            password: CREDENTIALS.admin("B").password,
            username: CREDENTIALS.admin("B").username,
          },
        })
      );
    });

    it("logs an export in the exporter's own scope", async () => {
      const { GET } = await import("@/app/api/exceptions/route");
      useSession(adminSession(f.a));
      expect((await GET(req("/api/exceptions?format=csv"))).status).toBe(200);
      expect(await latest({ action: "EXPORT", entity: "exceptions" })).toMatchObject({
        actorId: f.a.admin.id,
        tenantId: f.a.tenantId,
      });
    });

    it("keeps no IP, user agent or device on what a record's history page sends the browser", async () => {
      const { queryAuditLogs } = await import("@/lib/audit");
      const { logs } = await queryAuditLogs(f.a.tenantId, { limit: 5 });
      expect(logs.length).toBeGreaterThan(0);
      for (const log of logs) {
        expect(log).not.toHaveProperty("ip");
        expect(log).not.toHaveProperty("deviceId");
        expect(log).not.toHaveProperty("userAgent");
      }
    });
  });
  // ── Companies and COMPANY_ADMIN oversight ───────────────────────────
  // Company X owns branch A; company Y owns branch B. The COMPANY_ADMIN of X
  // ("ca") is allocated admin A. Nothing it does may reach B, the root scope,
  // or reveal the SUPER_ADMIN.
  describe("companies and company admins", () => {
    let companyX: string;
    let companyY: string;
    let homeX: string;
    let ca: { id: string; name: string; homeTenantId: string };

    const driverIds = async (res: Response) =>
      ((await res.json()).drivers as { id: string }[]).map((d) => d.id);

    beforeAll(async () => {
      const { backfillCompany } = await import("@/lib/company");
      const x = await backfillCompany({
        companyName: "Company X",
        usernames: [CREDENTIALS.admin("A").username],
        apply: true,
      });
      const y = await backfillCompany({
        companyName: "Company Y",
        usernames: [CREDENTIALS.admin("B").username],
        apply: true,
      });
      companyX = x.company.id!;
      companyY = y.company.id!;
      homeX = x.homeTenant.id!;

      const admin = await db().admin.create({
        data: {
          name: "Company X Lead",
          email: "lead@company-x.test",
          passwordHash: "unused",
          tenantId: homeX,
          companyId: companyX,
          login: { create: { username: "company.x.lead" } },
        },
      });
      await db().user.create({
        data: { email: "lead@company-x.test", name: admin.name, role: "COMPANY_ADMIN", tenantId: homeX },
      });
      await db().companyAdminAllocation.create({
        data: {
          companyId: companyX,
          companyAdminId: admin.id,
          adminId: f.a.admin.id,
          branchTenantId: f.a.tenantId,
          allocatedBy: f.superAdmin.id,
        },
      });
      ca = { id: admin.id, name: admin.name, homeTenantId: homeX };
    });

    // ── The backfill ──
    it("the backfill attached each branch to its company, and a second run changes nothing", async () => {
      const { backfillCompany } = await import("@/lib/company");
      expect((await db().tenant.findUniqueOrThrow({ where: { id: f.a.tenantId } })).companyId).toBe(companyX);
      expect((await db().tenant.findUniqueOrThrow({ where: { id: f.b.tenantId } })).companyId).toBe(companyY);
      expect(await db().tenant.findUniqueOrThrow({ where: { id: homeX } })).toMatchObject({
        kind: "COMPANY",
        companyId: companyX,
      });

      const again = await backfillCompany({
        companyName: "company x",
        usernames: [CREDENTIALS.admin("A").username],
        apply: true,
      });
      expect(again.company).toEqual({ id: companyX, created: false });
      expect(again.homeTenant).toEqual({ id: homeX, created: false });
      expect(again.branches.map((b) => b.action)).toEqual(["already"]);
    });

    it("the backfill writes nothing if any name is not a branch admin of no other company", async () => {
      const { backfillCompany } = await import("@/lib/company");
      const before = await db().company.count();
      const r = await backfillCompany({
        companyName: "Company Z",
        usernames: [
          CREDENTIALS.admin("A").username, // already Company X's
          CREDENTIALS.driver("A").username, // a driver
          CREDENTIALS.superAdmin.username, // the SUPER_ADMIN (root scope)
          "nobody.here",
        ],
        apply: true,
      });
      expect(r.applied).toBe(false);
      expect(r.branches.map((b) => b.action)).toEqual(["refused", "refused", "refused", "refused"]);
      expect(await db().company.count()).toBe(before);
    });

    // ── The database refuses a wrong allocation outright ──
    it("cannot store an allocation to another company's branch", async () => {
      await expect(
        db().companyAdminAllocation.create({
          data: { companyId: companyX, companyAdminId: ca.id, adminId: f.b.admin.id, branchTenantId: f.b.tenantId },
        })
      ).rejects.toThrow();
      // Nor by claiming the other company on the row: the COMPANY_ADMIN is X's.
      await expect(
        db().companyAdminAllocation.create({
          data: { companyId: companyY, companyAdminId: ca.id, adminId: f.b.admin.id, branchTenantId: f.b.tenantId },
        })
      ).rejects.toThrow();
    });

    it("cannot store an allocation of anything but a branch admin", async () => {
      // The COMPANY_ADMIN itself, in its company-home scope.
      await expect(
        db().companyAdminAllocation.create({
          data: { companyId: companyX, companyAdminId: ca.id, adminId: ca.id, branchTenantId: homeX },
        })
      ).rejects.toThrow();
      // The SUPER_ADMIN, in the root scope (which belongs to no company).
      await expect(
        db().companyAdminAllocation.create({
          data: {
            companyId: companyX,
            companyAdminId: ca.id,
            adminId: f.superAdmin.id,
            branchTenantId: f.superAdmin.tenantId,
          },
        })
      ).rejects.toThrow();
    });

    it("refuses to move an allocated branch to another company", async () => {
      await expect(
        db().tenant.update({ where: { id: f.a.tenantId }, data: { companyId: companyY } })
      ).rejects.toThrow();
      expect((await db().tenant.findUniqueOrThrow({ where: { id: f.a.tenantId } })).companyId).toBe(companyX);
    });

    // ── Requests ──
    it("works in an allocated branch as that branch's admin", async () => {
      const { GET, POST, DELETE } = await import("@/app/api/drivers/route");
      useSession(companyAdminSession(ca, f.a.tenantId));

      const res = await GET(req("/api/drivers"));
      expect(res.status).toBe(200);
      const ids = await driverIds(res);
      expect(ids).toContain(f.a.driver.id);
      expect(ids).not.toContain(f.b.driver.id);

      // A change lands in the branch, not in the company's own scope.
      const created = await POST(
        req("/api/drivers", {
          method: "POST",
          body: { name: "Company Made", username: "company.made", password: "company-made-1" },
        })
      );
      expect(created.status).toBe(200);
      const row = await db().driver.findFirstOrThrow({ where: { name: "Company Made" } });
      expect(row.tenantId).toBe(f.a.tenantId);
      await DELETE(req("/api/drivers", { method: "DELETE", body: { id: row.id } }));
    });

    it("cannot touch another company's records by id from its branch (404)", async () => {
      const { PUT } = await import("@/app/api/drivers/route");
      useSession(companyAdminSession(ca, f.a.tenantId));
      const res = await PUT(
        req("/api/drivers", { method: "PUT", body: { id: f.b.driver.id, name: "Hijacked" } })
      );
      expect(res.status).toBe(404);
      expect((await db().driver.findUniqueOrThrow({ where: { id: f.b.driver.id } })).name).not.toBe("Hijacked");
    });

    it("a session pointed at an unallocated branch reads nothing from it", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      // A cookie that says B — as if forged, or left over from before.
      useSession(companyAdminSession(ca, f.b.tenantId));
      const res = await GET(req("/api/drivers"));
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).not.toContain(f.b.driver.id);
    });

    it("in its own scope it gets no data at all — even from routes with no role check", async () => {
      useSession(companyAdminSession(ca, null));
      const drivers = await import("@/app/api/drivers/route");
      const sync = await import("@/app/api/sync/route");
      const dashboard = await import("@/app/api/dashboard/route");
      expect((await drivers.GET(req("/api/drivers"))).status).toBe(403);
      // The live-sync poll answers (it carries the session check), with no data.
      expect(await (await sync.GET(req("/api/sync"))).json()).toEqual({ cursor: "no-branch", attention: 0, badges: { tripSheets: 0, courier: 0, collections: 0, credits: 0 } });
      expect((await dashboard.GET(req("/api/dashboard"))).status).toBe(403);
    });

    it("lists only its allocated branches, and never shows the root scope or the SUPER_ADMIN", async () => {
      const { GET } = await import("@/app/api/admin/scopes/route");
      useSession(companyAdminSession(ca, f.a.tenantId));
      const res = await GET(req("/api/admin/scopes"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.scopes.map((s: { tenantId: string }) => s.tenantId)).toEqual([f.a.tenantId]);
      expect(body.scopes[0].isActive).toBe(true);

      const raw = JSON.stringify(body);
      for (const hidden of [f.superAdmin.id, f.superAdmin.email, f.superAdmin.tenantId, f.b.tenantId, f.b.admin.email]) {
        expect(raw).not.toContain(hidden);
      }
    });

    it("can switch only to an allocated branch: anything else is 404", async () => {
      const { POST } = await import("@/app/api/admin/scopes/route");
      useSession(companyAdminSession(ca, null));
      const to = (tenantId: string | null) =>
        POST(req("/api/admin/scopes", { method: "POST", body: { tenantId } }));

      expect((await to(f.b.tenantId)).status).toBe(404);
      expect((await to(f.superAdmin.tenantId)).status).toBe(404);
      expect((await to("no-such-tenant")).status).toBe(404);
      expect((await to(f.a.tenantId)).status).toBe(200);
    });

    it("loses a branch on the very next request once the allocation is removed", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      useSession(companyAdminSession(ca, f.a.tenantId));
      expect((await GET(req("/api/drivers"))).status).toBe(200);

      const allocation = await db().companyAdminAllocation.findFirstOrThrow({
        where: { companyAdminId: ca.id, adminId: f.a.admin.id },
      });
      await db().companyAdminAllocation.delete({ where: { id: allocation.id } });
      try {
        expect((await GET(req("/api/drivers"))).status).toBe(403);
      } finally {
        await db().companyAdminAllocation.create({
          data: {
            companyId: companyX,
            companyAdminId: ca.id,
            adminId: f.a.admin.id,
            branchTenantId: f.a.tenantId,
          },
        });
      }
      expect((await GET(req("/api/drivers"))).status).toBe(200);
    });

    it("loses every branch while its company is deactivated", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      useSession(companyAdminSession(ca, f.a.tenantId));
      await db().company.update({ where: { id: companyX }, data: { isActive: false } });
      try {
        expect((await GET(req("/api/drivers"))).status).toBe(403);
      } finally {
        await db().company.update({ where: { id: companyX }, data: { isActive: true } });
      }
    });

    it("cannot reach the SUPER_ADMIN's console", async () => {
      useSession(companyAdminSession(ca, f.a.tenantId));
      const users = await import("@/app/api/admin/users/route");
      const tenants = await import("@/app/api/admin/tenants/route");
      expect((await users.GET(req("/api/admin/users"))).status).toBe(403);
      expect(
        (await tenants.POST(req("/api/admin/tenants", { method: "POST", body: { tenantName: "x" } }))).status
      ).toBe(403);
    });

    it("an ADMIN is still locked to its own branch, company or not", async () => {
      const { GET } = await import("@/app/api/drivers/route");
      useSession(tamperedAdminSession(f.a, f.b.tenantId));
      const ids = await driverIds(await GET(req("/api/drivers")));
      expect(ids).toContain(f.a.driver.id);
      expect(ids).not.toContain(f.b.driver.id);
    });
  });
  // ── The SUPER_ADMIN's company console ───────────────────────────────
  // Its own company ("Console Co") and a third branch, C, so nothing here
  // depends on the company tests above (A and B already belong to X and Y).
  describe("the company console", () => {
    let branchC: { tenantId: string; adminId: string };
    let companyId: string;

    const put = async (body: Record<string, unknown>, id = companyId) => {
      const { PUT } = await import("@/app/api/admin/companies/[id]/route");
      const res = await PUT(req(`/api/admin/companies/${id}`, { method: "PUT", body }), params({ id }));
      return { status: res.status, body: await res.json() };
    };
    const list = async () => {
      const { GET } = await import("@/app/api/admin/companies/route");
      return (await GET(req("/api/admin/companies"))).json();
    };

    beforeAll(async () => {
      const tenant = await db().tenant.create({ data: { name: "Scope C", slug: "scope-c-console" } });
      const admin = await db().admin.create({
        data: {
          name: "Admin C",
          email: "admin-c@console.test",
          passwordHash: "unused",
          tenantId: tenant.id,
          login: { create: { username: "console.branch" } },
        },
      });
      await db().user.create({ data: { email: admin.email, name: admin.name, role: "ADMIN", tenantId: tenant.id } });
      await db().tenant.update({ where: { id: tenant.id }, data: { ownerAdminId: admin.id } });
      branchC = { tenantId: tenant.id, adminId: admin.id };
    });

    it("is the SUPER_ADMIN's alone", async () => {
      const routes = await import("@/app/api/admin/companies/route");
      const one = await import("@/app/api/admin/companies/[id]/route");
      for (const session of [
        adminSession(f.a),
        driverSession(f.a),
        companyAdminSession({ id: f.a.admin.id, name: "x", homeTenantId: f.a.tenantId }, null),
      ]) {
        useSession(session);
        expect((await routes.GET(req("/api/admin/companies"))).status).toBe(403);
        expect((await routes.POST(req("/api/admin/companies", { method: "POST", body: { name: "Sneaky" } }))).status).toBe(403);
        expect(
          (await one.PUT(req("/api/admin/companies/x", { method: "PUT", body: { action: "update", name: "y" } }), params({ id: "x" }))).status
        ).toBe(403);
      }
      expect(await db().company.count({ where: { name: "Sneaky" } })).toBe(0);
    });

    it("creates a company with its own home scope, once per name", async () => {
      const { POST } = await import("@/app/api/admin/companies/route");
      useSession(superAdminSession(f));
      const res = await POST(req("/api/admin/companies", { method: "POST", body: { name: "  Console   Co " } }));
      expect(res.status).toBe(201);
      const { company } = await res.json();
      companyId = company.id;
      expect(await db().company.findUniqueOrThrow({ where: { id: companyId } })).toMatchObject({ name: "Console Co" });
      expect(await db().tenant.findUniqueOrThrow({ where: { id: company.homeTenantId } })).toMatchObject({
        kind: "COMPANY",
        companyId,
      });

      const dup = await POST(req("/api/admin/companies", { method: "POST", body: { name: "console co" } }));
      expect(dup.status).toBe(409);
    });

    it("lists only real branches as attachable — never the root scope or a company's own scope", async () => {
      useSession(superAdminSession(f));
      const body = await list();
      const unassigned = body.unassignedBranches.map((b: { tenantId: string }) => b.tenantId);
      expect(unassigned).toContain(branchC.tenantId);
      expect(unassigned).not.toContain(f.superAdmin.tenantId);
      expect(unassigned).not.toContain(f.a.tenantId); // Company X's
      const mine = body.companies.find((c: { id: string }) => c.id === companyId);
      expect(mine).toMatchObject({ branches: [], companyAdmins: [] });
    });

    it("attaches an unassigned branch, and refuses the root scope and another company's branch", async () => {
      useSession(superAdminSession(f));
      expect((await put({ action: "attachBranch", tenantId: f.superAdmin.tenantId })).status).toBe(404);
      expect((await put({ action: "attachBranch", tenantId: f.a.tenantId })).body.code).toBe("OTHER_COMPANY");
      expect((await put({ action: "attachBranch", tenantId: branchC.tenantId })).status).toBe(200);
      expect((await db().tenant.findUniqueOrThrow({ where: { id: branchC.tenantId } })).companyId).toBe(companyId);
      expect((await db().tenant.findUniqueOrThrow({ where: { id: f.a.tenantId } })).companyId).not.toBe(companyId);
    });

    it("creates a company admin with its role, in the company's scope, signing in as one", async () => {
      const { login } = await import("@/lib/accounts");
      useSession(superAdminSession(f));

      const weak = await put({ action: "addCompanyAdmin", name: "Weak", email: "weak@console.test", username: "console.weak", password: "short" });
      expect(weak.status).toBe(400);
      expect(await db().loginName.findUnique({ where: { username: "console.weak" } })).toBeNull();

      const res = await put({
        action: "addCompanyAdmin",
        name: "Console Lead",
        email: "lead@console.test",
        username: "console.lead",
        password: "console-lead-1",
      });
      expect(res.status).toBe(201);
      const admin = await db().admin.findUniqueOrThrow({ where: { id: res.body.companyAdmin.id }, include: { tenant: true } });
      expect(admin).toMatchObject({ companyId, tenant: { kind: "COMPANY", companyId } });
      expect((await db().user.findUniqueOrThrow({ where: { email: "lead@console.test" } })).role).toBe("COMPANY_ADMIN");

      const signedIn = await login("console.lead", "console-lead-1");
      expect(signedIn.success && signedIn.account.role).toBe("company_admin");

      const taken = await put({ action: "addCompanyAdmin", name: "Again", email: "again@console.test", username: "console.lead", password: "console-lead-1" });
      expect(taken.status).toBe(400);
    });

    it("allocates only this company's branch admins; anything else changes nothing", async () => {
      useSession(superAdminSession(f));
      const lead = await db().admin.findFirstOrThrow({ where: { email: "lead@console.test" } });

      expect((await put({ action: "setAllocations", companyAdminId: lead.id, adminIds: [branchC.adminId] })).body).toEqual({ added: 1, removed: 0 });
      expect((await put({ action: "setAllocations", companyAdminId: lead.id, adminIds: [branchC.adminId] })).body).toEqual({ added: 0, removed: 0 });

      for (const foreign of [f.a.admin.id, f.superAdmin.id, lead.id]) {
        const res = await put({ action: "setAllocations", companyAdminId: lead.id, adminIds: [branchC.adminId, foreign] });
        expect(res.status).toBe(404);
      }
      // Another company's admin is not this company's to manage either.
      const x = await db().admin.findFirstOrThrow({ where: { email: "lead@company-x.test" } });
      expect((await put({ action: "setAllocations", companyAdminId: x.id, adminIds: [] })).status).toBe(404);

      const rows = await db().companyAdminAllocation.findMany({ where: { companyAdminId: lead.id } });
      expect(rows.map((r) => r.adminId)).toEqual([branchC.adminId]);
      expect(await db().auditLog.findFirst({ where: { action: "ALLOCATE", entityId: branchC.adminId } })).toMatchObject({
        tenantId: branchC.tenantId,
        actorRole: "SUPER_ADMIN",
      });

      const { isBranchAllocated } = await import("@/lib/company");
      expect(await isBranchAllocated(lead.id, branchC.tenantId)).toBe(true);
    });

    it("will not detach a branch while it is allocated", async () => {
      useSession(superAdminSession(f));
      const lead = await db().admin.findFirstOrThrow({ where: { email: "lead@console.test" } });
      expect((await put({ action: "detachBranch", tenantId: branchC.tenantId })).body.code).toBe("ALLOCATED");

      expect((await put({ action: "setAllocations", companyAdminId: lead.id, adminIds: [] })).body).toEqual({ added: 0, removed: 1 });
      expect((await put({ action: "detachBranch", tenantId: branchC.tenantId })).status).toBe(200);
      expect((await db().tenant.findUniqueOrThrow({ where: { id: branchC.tenantId } })).companyId).toBeNull();

      // Put it back for the tests below.
      await put({ action: "attachBranch", tenantId: branchC.tenantId });
      await put({ action: "setAllocations", companyAdminId: lead.id, adminIds: [branchC.adminId] });
    });

    it("deactivating the company takes every branch from its admins at once; a rename follows to its scope", async () => {
      const { isBranchAllocated } = await import("@/lib/company");
      useSession(superAdminSession(f));
      const lead = await db().admin.findFirstOrThrow({ where: { email: "lead@console.test" } });

      expect((await put({ action: "update", isActive: false })).status).toBe(200);
      expect(await isBranchAllocated(lead.id, branchC.tenantId)).toBe(false);
      await put({ action: "update", isActive: true });
      expect(await isBranchAllocated(lead.id, branchC.tenantId)).toBe(true);

      expect((await put({ action: "update", name: "Console Company" })).status).toBe(200);
      expect((await db().tenant.findUniqueOrThrow({ where: { id: lead.tenantId } })).name).toBe("Console Company");
    });

    it("the Users page cannot change a company admin's role", async () => {
      const { PATCH } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const lead = await db().admin.findFirstOrThrow({ where: { email: "lead@console.test" } });
      const res = await PATCH(req("/api/admin/users", { method: "PATCH", body: { id: lead.id, role: "ADMIN" } }));
      expect(res.status).toBe(400);
      expect((await db().user.findUniqueOrThrow({ where: { email: "lead@console.test" } })).role).toBe("COMPANY_ADMIN");
      const into = await PATCH(req("/api/admin/users", { method: "PATCH", body: { id: branchC.adminId, role: "COMPANY_ADMIN" } }));
      expect(into.status).toBe(400);
    });

    it("a role change signs the account out everywhere", async () => {
      const { PATCH } = await import("@/app/api/admin/users/route");
      const { startSession } = await import("@/lib/session");
      useSession(superAdminSession(f));
      await startSession({ id: branchC.adminId, role: "admin" });
      await startSession({ id: branchC.adminId, role: "admin" });

      expect((await PATCH(req("/api/admin/users", { method: "PATCH", body: { id: branchC.adminId, role: "SUPER_ADMIN" } }))).status).toBe(200);
      expect(await db().userSession.count({ where: { adminId: branchC.adminId, revokedAt: null } })).toBe(0);
      expect(await db().userSession.count({ where: { adminId: branchC.adminId, revokedReason: "role_change" } })).toBe(2);

      await PATCH(req("/api/admin/users", { method: "PATCH", body: { id: branchC.adminId, role: "ADMIN" } }));
    });

    it("deleting a company's last admin keeps the company's own scope", async () => {
      const { DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const lead = await db().admin.findFirstOrThrow({ where: { email: "lead@console.test" } });
      const res = await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: lead.id } }));
      expect(res.status).toBe(200);
      expect(await db().admin.findUnique({ where: { id: lead.id } })).toBeNull();
      expect(await db().companyAdminAllocation.count({ where: { companyAdminId: lead.id } })).toBe(0);
      expect(await db().tenant.findUnique({ where: { id: lead.tenantId } })).toMatchObject({ kind: "COMPANY", companyId });
    });
  });
  // ── A COMPANY_ADMIN's own page: its allocated branch admins ──────────
  // Self-contained: Company M with branches P (allocated) and Q (same
  // company, not allocated), its lead and a second company admin.
  describe("a company admin's own admins", () => {
    let companyM: string;
    let homeM: string;
    let lead: { id: string; name: string; homeTenantId: string };
    let second: string;
    let p: { tenantId: string; adminId: string };
    let q: { tenantId: string; adminId: string };

    const branch = async (name: string, username: string) => {
      const tenant = await db().tenant.create({
        data: { name, slug: `${username.replace(/\./g, "-")}-scope`, kind: "BRANCH", companyId: companyM },
      });
      const admin = await db().admin.create({
        data: {
          name: `${name} Office`,
          email: `${username}@company-m.test`,
          passwordHash: "unused",
          tenantId: tenant.id,
          login: { create: { username } },
        },
      });
      await db().user.create({ data: { email: admin.email, name: admin.name, role: "ADMIN", tenantId: tenant.id } });
      return { tenantId: tenant.id, adminId: admin.id };
    };
    const companyAdmin = async (name: string, username: string) => {
      const admin = await db().admin.create({
        data: {
          name,
          email: `${username}@company-m.test`,
          passwordHash: "unused",
          tenantId: homeM,
          companyId: companyM,
          login: { create: { username } },
        },
      });
      await db().user.create({ data: { email: admin.email, name, role: "COMPANY_ADMIN", tenantId: homeM } });
      return admin.id;
    };
    const allocate = (adminId: string, branchTenantId: string, companyAdminId = lead.id) =>
      db().companyAdminAllocation.create({
        data: { companyId: companyM, companyAdminId, adminId, branchTenantId },
      });

    const list = async (viewing: string | null = null) => {
      const { GET } = await import("@/app/api/company/admins/route");
      useSession(companyAdminSession(lead, viewing));
      const res = await GET(req("/api/company/admins"));
      return { status: res.status, body: await res.json() };
    };
    const put = async (id: string, body: Record<string, unknown>, viewing: string | null = null) => {
      const { PUT } = await import("@/app/api/company/admins/[id]/route");
      useSession(companyAdminSession(lead, viewing));
      const res = await PUT(req(`/api/company/admins/${id}`, { method: "PUT", body }), params({ id }));
      return { status: res.status, body: await res.json() };
    };
    const credentials = async (adminId: string) => {
      const row = await db().admin.findUniqueOrThrow({
        where: { id: adminId },
        select: { passwordHash: true, login: { select: { username: true } } },
      });
      return { passwordHash: row.passwordHash, username: row.login?.username ?? null };
    };

    beforeAll(async () => {
      companyM = (await db().company.create({ data: { name: "Company M" } })).id;
      homeM = (
        await db().tenant.create({ data: { name: "Company M", slug: "company-m-home", kind: "COMPANY", companyId: companyM } })
      ).id;
      lead = { id: await companyAdmin("Company M Lead", "company.m.lead"), name: "Company M Lead", homeTenantId: homeM };
      second = await companyAdmin("Company M Second", "company.m.second");
      p = await branch("Branch P", "branch.p");
      q = await branch("Branch Q", "branch.q");
      await allocate(p.adminId, p.tenantId);
      // The second company admin oversees Q: allocated, but not to the lead.
      await allocate(q.adminId, q.tenantId, second);
    });

    it("is the COMPANY_ADMIN's alone", async () => {
      const routes = await import("@/app/api/company/admins/route");
      const one = await import("@/app/api/company/admins/[id]/route");
      for (const session of [adminSession(f.a), driverSession(f.a), superAdminSession(f)]) {
        useSession(session);
        expect((await routes.GET(req("/api/company/admins"))).status).toBe(403);
        const res = await one.PUT(
          req(`/api/company/admins/${p.adminId}`, { method: "PUT", body: { username: "hijack.p" } }),
          params({ id: p.adminId })
        );
        expect(res.status).toBe(403);
      }
      expect((await credentials(p.adminId)).username).toBe("branch.p");
    });

    it("lists exactly its allocated admins, from its home scope or a branch", async () => {
      for (const viewing of [null, p.tenantId]) {
        const { status, body } = await list(viewing);
        expect(status).toBe(200);
        expect(body.admins).toEqual([
          {
            id: p.adminId,
            name: "Branch P Office",
            username: "branch.p",
            branchTenantId: p.tenantId,
            branch: "Branch P",
            active: true,
            lastActiveAt: null,
          },
        ]);
      }
    });

    it("never lists the SUPER_ADMIN, another company's admins, an unallocated admin or another company admin", async () => {
      const raw = JSON.stringify((await list()).body);
      for (const hidden of [
        f.superAdmin.id,
        f.superAdmin.email,
        f.a.admin.id,
        f.b.admin.id,
        f.a.driver.id,
        q.adminId,
        second,
        lead.id,
      ]) {
        expect(raw).not.toContain(hidden);
      }
    });

    it("shows when an admin was last active, from its sessions", async () => {
      const { startSession } = await import("@/lib/session");
      const started = await startSession({ id: p.adminId, role: "admin" });
      expect(started.ok).toBe(true);
      const seen = new Date("2026-10-30T08:15:00Z");
      await db().userSession.updateMany({ where: { adminId: p.adminId }, data: { lastSeenAt: seen } });
      expect(new Date((await list()).body.admins[0].lastActiveAt).getTime()).toBe(seen.getTime());
    });

    it("renames an allocated admin, audited as the COMPANY_ADMIN in the branch's log", async () => {
      const res = await put(p.adminId, { username: "  Branch.P.Renamed " });
      expect(res.status).toBe(200);
      expect((await credentials(p.adminId)).username).toBe("branch.p.renamed");
      expect(
        await db().auditLog.findFirst({
          where: { action: "USERNAME_CHANGE", entityId: p.adminId },
          orderBy: { createdAt: "desc" },
        })
      ).toMatchObject({
        actorId: lead.id,
        actorRole: "COMPANY_ADMIN",
        tenantId: p.tenantId,
        metadata: { from: "branch.p", to: "branch.p.renamed" },
      });
    });

    it("refuses a username another account holds, in any scope or role", async () => {
      for (const taken of [CREDENTIALS.superAdmin.username, CREDENTIALS.driver("B").username, "branch.q", "company.m.second"]) {
        const res = await put(p.adminId, { username: taken });
        expect(res.status, taken).toBe(409);
      }
      expect((await credentials(p.adminId)).username).toBe("branch.p.renamed");
    });

    it("resets an allocated admin's password and signs it out everywhere, from its home scope", async () => {
      const { startSession } = await import("@/lib/session");
      await startSession({ id: p.adminId, role: "admin" });
      expect(await db().userSession.count({ where: { adminId: p.adminId, revokedAt: null } })).toBeGreaterThan(0);
      const before = (await credentials(p.adminId)).passwordHash;

      const res = await put(p.adminId, { password: "New-Branch-P-1" }, null);
      expect(res.status).toBe(200);
      expect((await credentials(p.adminId)).passwordHash).not.toBe(before);
      expect(await db().userSession.count({ where: { adminId: p.adminId, revokedAt: null } })).toBe(0);
      expect(
        await db().auditLog.findFirst({
          where: { action: "PASSWORD_CHANGE", entityId: p.adminId },
          orderBy: { createdAt: "desc" },
        })
      ).toMatchObject({ actorId: lead.id, actorRole: "COMPANY_ADMIN", tenantId: p.tenantId, metadata: { self: false } });

      // A weak password is refused, and nothing changes.
      const hash = (await credentials(p.adminId)).passwordHash;
      expect((await put(p.adminId, { password: "short" })).status).toBe(400);
      expect((await credentials(p.adminId)).passwordHash).toBe(hash);
    });

    it("answers 404 for anyone else, and writes nothing", async () => {
      const targets = {
        "unallocated, same company": q.adminId,
        "another company's admin": f.b.admin.id,
        "a company X admin": f.a.admin.id,
        "the SUPER_ADMIN": f.superAdmin.id,
        "a driver": f.a.driver.id,
        "another company admin": second,
        "itself": lead.id,
        "no such id": "no-such-admin",
      };
      const before = await db().admin.findMany({
        where: { id: { in: Object.values(targets) } },
        select: { id: true, passwordHash: true, login: { select: { username: true } } },
      });
      const driverBefore = await db().driver.findUniqueOrThrow({
        where: { id: f.a.driver.id },
        select: { passwordHash: true, login: { select: { username: true } } },
      });
      const audits = await db().auditLog.count();

      for (const [who, id] of Object.entries(targets)) {
        for (const viewing of [null, p.tenantId]) {
          expect((await put(id, { username: "stolen.name" }, viewing)).status, who).toBe(404);
          expect((await put(id, { password: "Stolen-Pass-1" }, viewing)).status, who).toBe(404);
        }
      }

      expect(
        await db().admin.findMany({
          where: { id: { in: Object.values(targets) } },
          select: { id: true, passwordHash: true, login: { select: { username: true } } },
        })
      ).toEqual(before);
      expect(
        await db().driver.findUniqueOrThrow({
          where: { id: f.a.driver.id },
          select: { passwordHash: true, login: { select: { username: true } } },
        })
      ).toEqual(driverBefore);
      expect(await db().loginName.count({ where: { username: "stolen.name" } })).toBe(0);
      expect(await db().auditLog.count()).toBe(audits);
    });

    it("loses an admin from the list and the actions the moment its allocation is removed", async () => {
      await db().companyAdminAllocation.deleteMany({ where: { companyAdminId: lead.id, adminId: p.adminId } });
      try {
        expect((await list()).body.admins).toEqual([]);
        expect((await put(p.adminId, { username: "after.removal" })).status).toBe(404);
        expect((await credentials(p.adminId)).username).toBe("branch.p.renamed");
      } finally {
        await allocate(p.adminId, p.tenantId);
      }
      expect((await list()).body.admins.map((a: { id: string }) => a.id)).toEqual([p.adminId]);
    });

    it("loses every admin while its company is deactivated", async () => {
      await db().company.update({ where: { id: companyM }, data: { isActive: false } });
      try {
        expect((await list()).body.admins).toEqual([]);
        expect((await put(p.adminId, { username: "while.inactive" })).status).toBe(404);
      } finally {
        await db().company.update({ where: { id: companyM }, data: { isActive: true } });
      }
    });

    it("its live-sync poll at home carries the session check, and no data", async () => {
      const sync = await import("@/app/api/sync/route");
      useSession(companyAdminSession(lead, null));
      const res = await sync.GET(req("/api/sync"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ cursor: "no-branch", attention: 0, badges: { tripSheets: 0, courier: 0, collections: 0, credits: 0 } });
    });
  });
  // ── Paged lists: Courier, Credits, Collections, and the Invoices listing ──
  describe("paged lists", () => {
    const courierPage = async (fx: typeof f.a, query: string) => {
      const { GET } = await import("@/app/api/courier/route");
      useSession(adminSession(fx));
      const res = await GET(req(`/api/courier?view=page&${query}`));
      return { status: res.status, body: await res.json() };
    };
    const sheet = (fx: typeof f.a, no: string, day: string, extra: Record<string, unknown> = {}) =>
      db().courierTripSheet.create({
        data: {
          tenantId: fx.tenantId,
          courierSheetNo: no,
          sheetDate: new Date(`${day}T00:00:00Z`),
          customerName: `Paging Customer ${no}`,
          sourceFileName: `cts-${no}-p5.xlsx`,
          importedById: fx.admin.id,
          status: "AWAITING_COLLECTION",
          waybills: [`WB${no}`],
          invoices: { create: [{ lineNo: 1, invoiceNo: `IV-${no}`, invoiceNoNormalized: no, waybillNo: `WB${no}`, parcels: 1 }] },
          ...extra,
        },
      });

    beforeAll(async () => {
      await db().courierTripSheet.deleteMany({});
      // 30 sheets in A across a year and a half; 5 in B with the same numbers.
      for (let i = 0; i < 30; i++) {
        const day = new Date(Date.UTC(2025, 0, 1) + i * 17 * 86_400_000).toISOString().slice(0, 10);
        await sheet(f.a, String(800100 + i), day, i % 3 === 0 ? { status: "NEEDS_ATTENTION" } : {});
      }
      for (let i = 0; i < 5; i++) await sheet(f.b, String(800100 + i), "2025-01-01");
    });

    afterAll(async () => {
      await db().courierTripSheet.deleteMany({});
    });

    it("courier: pages through the caller's own sheets only, newest first", async () => {
      const first = await courierPage(f.a, "");
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ total: 30, page: 1, size: 25 });
      expect(first.body.sheets).toHaveLength(25);
      expect(first.body.sheets[0].courierSheetNo).toBe("800129");
      expect(first.body.counts).toMatchObject({ ALL: 30, NEEDS_ATTENTION: 10, AWAITING_COLLECTION: 20 });

      const second = await courierPage(f.a, "page=2");
      expect(second.body.sheets.map((s: { courierSheetNo: string }) => s.courierSheetNo)).toEqual(
        ["800104", "800103", "800102", "800101", "800100"]
      );
      // Past the end: the last page, not an empty one.
      expect((await courierPage(f.a, "page=99")).body.page).toBe(2);
      expect((await courierPage(f.a, "size=50")).body.sheets).toHaveLength(30);

      const bIds = new Set((await db().courierTripSheet.findMany({ where: { tenantId: f.b.tenantId } })).map((s) => s.id));
      for (const q of ["", "page=2", "q=800100", "from=2025-01-01&to=2025-01-01"]) {
        const ids = (await courierPage(f.a, q)).body.sheets.map((s: { id: string }) => s.id);
        expect(ids.some((id: string) => bIds.has(id)), q).toBe(false);
      }
      expect((await courierPage(f.b, "")).body).toMatchObject({ total: 5, counts: { ALL: 5 } });
    });

    it("courier: search, dates and status reach the oldest sheet, in the database", async () => {
      const oldest = (q: string) => courierPage(f.a, q).then((r) => r.body);
      expect((await oldest("from=2025-01-01&to=2025-01-01")).sheets.map((s: { courierSheetNo: string }) => s.courierSheetNo)).toEqual(["800100"]);
      expect((await oldest("q=paging%20customer%20800100")).total).toBe(1);
      expect((await oldest("q=IV-80010")).total).toBe(10); // invoice number by substring
      expect((await oldest("q=wb800100")).total).toBe(1); // a waybill by its whole number
      const attention = await oldest("status=NEEDS_ATTENTION");
      expect(attention.total).toBe(10);
      // The status tabs count the search and dates, not the status chosen.
      expect(attention.counts.ALL).toBe(30);
      // Rubbish in the URL is ignored, not an error.
      expect((await courierPage(f.a, "status=NOPE&from=yesterday&page=-3&size=7")).body).toMatchObject({ total: 30, page: 1, size: 25 });
    });

    it("courier: the old response shape still answers a tab on the previous bundle", async () => {
      const { GET } = await import("@/app/api/courier/route");
      useSession(adminSession(f.a));
      const body = await (await GET(req("/api/courier"))).json();
      expect(body.sheets).toHaveLength(30);
      expect(body.total).toBeUndefined();
    });

    it("credits: a date range reaches notes by their own date, in the caller's scope only", async () => {
      const note = (fx: typeof f.a, no: string, creditDate: string | null) =>
        db().creditNote.create({
          data: {
            tenantId: fx.tenantId,
            creditNo: no,
            creditNoNormalized: no,
            creditNoClaim: no,
            creditDate: creditDate ? new Date(`${creditDate}T00:00:00Z`) : null,
            status: "RECEIVED",
            sourceItemId: `paging-${fx.tenantId}-${no}`,
            sourceFilename: `CR-${no}.pdf`,
            sourceFolder: "Originals",
          },
        });
      await note(f.a, "990001", "2024-03-05");
      await note(f.a, "990002", "2024-04-20");
      await note(f.b, "990001", "2024-03-05");

      const { GET } = await import("@/app/api/credit-notes/route");
      useSession(adminSession(f.a));
      const body = await (await GET(req("/api/credit-notes?view=page&from=2024-03-01&to=2024-03-31&tzOffset=-120"))).json();
      expect(body.creditNotes.map((n: { creditNo: string }) => n.creditNo)).toEqual(["990001"]);
      expect(body.total).toBe(1);
      expect(body.capped).toBe(false);
      const theirs = await db().creditNote.findFirstOrThrow({ where: { tenantId: f.b.tenantId, creditNo: "990001" } });
      expect(JSON.stringify(body)).not.toContain(theirs.id);
      await db().creditNote.deleteMany({ where: { creditNo: { in: ["990001", "990002"] } } });
    });

    it("credits: invoices credited but not in Signex are this scope's own, live, and grouped per invoice", async () => {
      const note = (fx: typeof f.a, no: string, invoiceNo: string, status: "RECEIVED" | "SIGNED" | "REJECTED" = "RECEIVED") =>
        db().creditNote.create({
          data: {
            tenantId: fx.tenantId,
            creditNo: no,
            creditNoNormalized: no,
            creditNoClaim: status === "REJECTED" ? null : no,
            invoiceNo,
            invoiceNoNormalized: invoiceNo.replace(/\D/g, ""),
            creditDate: new Date("2024-06-0" + no.slice(-1) + "T00:00:00Z"),
            deliverToName: "Missing Co",
            status,
            sourceItemId: `missing-${fx.tenantId}-${no}`,
            sourceFilename: `CR-${no}.pdf`,
            sourceFolder: "Originals",
          },
        });
      const { GET } = await import("@/app/api/credit-notes/route");
      useSession(adminSession(f.a));
      // The tab's count is the whole scope's; earlier tests leave notes in it.
      const before = (await (await GET(req("/api/credit-notes?view=page"))).json()).missingInvoices;

      // 770101: credited twice (one note signed), on record nowhere in A.
      await note(f.a, "880001", "IV-770101");
      await note(f.a, "880002", "770101", "SIGNED");
      // 770102: on record in B only — another scope's invoice never counts.
      await note(f.a, "880003", "770102");
      await db().invoice.create({ data: { tenantId: f.b.tenantId, invoiceNo: "770102", invoiceNoNormalized: "770102", pdfFilename: "770102.pdf" } });
      // 770103: only a stub in A (a collection named it, no PDF) — still missing.
      await note(f.a, "880004", "770103");
      await db().invoice.create({ data: { tenantId: f.a.tenantId, invoiceNo: "770103", invoiceNoNormalized: "770103", isStub: true } });
      // 770104: on record in A — not missing.
      await note(f.a, "880005", "770104");
      await db().invoice.create({ data: { tenantId: f.a.tenantId, invoiceNo: "770104", invoiceNoNormalized: "770104", pdfFilename: "770104.pdf" } });
      // 770105: only a rejected note — credits nothing.
      await note(f.a, "880006", "770105", "REJECTED");
      // B's own note for 770101 is B's business.
      await note(f.b, "880001", "770101");

      const range = "from=2024-06-01&to=2024-06-30&tzOffset=-120";
      const all = await (await GET(req(`/api/credit-notes?view=page&${range}`))).json();
      const flagged = (body: { creditNotes: { creditNo: string; invoiceMissing: boolean }[] }) =>
        body.creditNotes.filter((n) => n.invoiceMissing).map((n) => n.creditNo).sort();
      expect(flagged(all)).toEqual(["880001", "880002", "880003", "880004"]);
      expect(all.missingInvoices).toEqual({ notes: before.notes + 4, invoices: before.invoices + 3 });
      expect(all.missingInvoiceList).toBeUndefined();

      const tab = await (await GET(req(`/api/credit-notes?view=page&status=INVOICE_MISSING&${range}`))).json();
      expect(tab.total).toBe(4);
      expect(tab.missingInvoiceTotal).toBe(3);
      const first = tab.missingInvoiceList.find((m: { invoiceNoNormalized: string }) => m.invoiceNoNormalized === "770101");
      expect(first.notes.map((n: { creditNo: string }) => n.creditNo)).toEqual(["880001", "880002"]);
      expect(first.invoiceNo).toBe("IV-770101");

      const csv = await (await GET(req(`/api/credit-notes?view=page&status=INVOICE_MISSING&format=csv&group=invoice&${range}`))).text();
      expect(csv.split("\n")[0]).toContain("Invoice No");
      expect(csv).toContain("880001 880002");
      expect(csv).not.toContain("770104");

      const theirs = await db().creditNote.findFirstOrThrow({ where: { tenantId: f.b.tenantId, creditNo: "880001" } });
      expect(JSON.stringify(tab)).not.toContain(theirs.id);

      // Bringing the invoice in clears it on the next read, no re-check needed.
      await db().invoice.update({
        where: { tenantId_invoiceNoNormalized: { tenantId: f.a.tenantId, invoiceNoNormalized: "770103" } },
        data: { isStub: false, pdfFilename: "770103.pdf" },
      });
      const after = await (await GET(req(`/api/credit-notes?view=page&${range}`))).json();
      expect(flagged(after)).toEqual(["880001", "880002", "880003"]);

      await db().creditNote.deleteMany({ where: { creditNo: { startsWith: "88000" } } });
      await db().invoice.deleteMany({ where: { invoiceNoNormalized: { in: ["770102", "770103", "770104"] } } });
    });

    it("collections: says when a ceiling cut the read short", async () => {
      const { listCollections } = await import("@/lib/trip-data");
      const all = await listCollections(f.a.tenantId, { limit: 2000 });
      const report = { capped: false };
      await listCollections(f.a.tenantId, { limit: 1, report });
      expect(report.capped).toBe(all.length > 1);

      const { GET } = await import("@/app/api/collections/route");
      useSession(adminSession(f.a));
      const body = await (await GET(req("/api/collections?view=page&from=2020-01-01&to=2020-01-31"))).json();
      expect(body).toMatchObject({ total: 0, capped: false });
    });

    it("invoices: one load lists the invoice folder once, with the caller's own token", async () => {
      const { GET } = await import("@/app/api/invoices/route");
      useSession(adminSession(f.a));
      graphCalls.length = 0;
      const res = await GET(req("/api/invoices"));
      expect(res.status).toBe(200);
      const listings = graphCalls.filter((c) => c.url.includes("/items/invoice-folder-A/children"));
      expect(listings).toHaveLength(1);
      expect([...new Set(graphCalls.map((c) => c.token).filter(Boolean))]).toEqual(["access-token-A"]);
    });

    it("invoices: a folder that cannot be read is an error, never an empty list", async () => {
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) =>
        String(url).includes("/children")
          ? new Response(JSON.stringify({ error: { code: "accessDenied" } }), { status: 403 })
          : original(url, init)
      );
      try {
        const { GET } = await import("@/app/api/invoices/route");
        useSession(adminSession(f.a));
        const res = await GET(req("/api/invoices"));
        expect(res.status).toBe(502);
        expect(await res.json()).toMatchObject({ code: "FOLDER_UNREADABLE" });
      } finally {
        fetchMock.mockImplementation(original);
      }
    });

    // ── The invoice folder index (lib/invoice-index*.ts) ──
    describe("invoice folder index", () => {
      const resetIndex = async () => {
        await db().invoiceFolderFile.deleteMany({});
        await db().cloudAccount.updateMany({
          data: {
            invoiceIndexFolderId: null,
            invoiceSignedFolderId: null,
            invoiceDeltaLink: null,
            invoiceIndexReadyAt: null,
            invoiceCheckedAt: null,
            invoiceIndexSyncedAt: null,
            invoiceIndexError: null,
          },
        });
      };

      /** A's invoice folder as Graph delta reports it: two pages, then a delta link. */
      const fakeDeltaA = (original: (url: any, init: any) => Promise<Response>, pages: Record<string, unknown>) =>
        async (url: any, init: any) => {
          const u = String(url);
          const auth: string | undefined = init?.headers?.Authorization;
          graphCalls.push({ url: u, token: auth ? auth.replace("Bearer ", "") : null });
          const json = (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
          for (const [match, body] of Object.entries(pages)) {
            if (u.includes(match)) return body === 410 ? json({ error: { code: "resyncRequired" } }, 410) : json(body);
          }
          return original(url, init);
        };

      const G = "https://graph.microsoft.com/v1.0";
      const firstPass = {
        // The first request of a pass (later pages carry ?token=).
        "/items/invoice-folder-A/delta?$select=": {
          value: [
            { id: "invoice-folder-A", name: "Invoices-A", folder: {}, parentReference: { id: "root-A" } },
            { id: "signed-A", name: "signed", folder: {}, parentReference: { id: "invoice-folder-A" } },
            { id: "a-1", name: "IV-8101.pdf", size: 10, file: {}, lastModifiedDateTime: "2026-11-18T06:00:00Z", parentReference: { id: "invoice-folder-A" } },
          ],
          "@odata.nextLink": `${G}/me/drive/items/invoice-folder-A/delta?token=page2`,
        },
        "token=page2": {
          value: [
            { id: "a-2", name: "IV-8102.pdf", size: 20, file: {}, lastModifiedDateTime: "2026-11-18T06:00:00Z", parentReference: { id: "invoice-folder-A" } },
            { id: "a-1s", name: "iv-8101.pdf", size: 11, file: {}, lastModifiedDateTime: "2026-11-18T07:00:00Z", parentReference: { id: "signed-A" } },
          ],
          "@odata.deltaLink": `${G}/me/drive/items/invoice-folder-A/delta?token=after-pass`,
        },
      };

      it("builds A's index from A's folder with A's token, and B's rows survive A's reset", async () => {
        await resetIndex();
        const theirs = await db().invoiceFolderFile.create({
          data: { tenantId: f.b.tenantId, itemId: "b-1", parentId: "invoice-folder-B", filename: "IV-8101.pdf", nameKey: "iv-8101.pdf", modifiedAt: new Date() },
        });
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(fakeDeltaA(original, firstPass));
        try {
          const { syncInvoiceIndex } = await import("@/lib/invoice-index-sync");
          graphCalls.length = 0;
          expect(await syncInvoiceIndex(f.a.tenantId, { minIntervalMs: 0 })).toMatchObject({ outcome: "synced", ready: true });
          expect(graphCalls.every((c) => c.token === "access-token-A")).toBe(true);
          expect(graphCalls.map((c) => c.url).join(" ")).not.toContain("folder-B");

          const mine = await db().invoiceFolderFile.findMany({ where: { tenantId: f.a.tenantId }, orderBy: { itemId: "asc" } });
          expect(mine.map((r) => [r.itemId, r.parentId])).toEqual([
            ["a-1", "invoice-folder-A"],
            ["a-1s", "signed-A"],
            ["a-2", "invoice-folder-A"],
          ]);
          expect(await db().invoiceFolderFile.findUnique({ where: { id: theirs.id } })).not.toBeNull();
          const account = await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId } });
          expect(account).toMatchObject({
            invoiceIndexFolderId: "invoice-folder-A",
            invoiceSignedFolderId: "signed-A",
            invoiceDeltaLink: `${G}/me/drive/items/invoice-folder-A/delta?token=after-pass`,
            invoiceIndexError: null,
          });
          expect(account.invoiceIndexReadyAt).not.toBeNull();
          const bAccount = await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.b.tenantId } });
          expect(bAccount.invoiceIndexReadyAt).toBeNull();
        } finally {
          fetchMock.mockImplementation(original);
          await db().invoiceFolderFile.deleteMany({ where: { tenantId: f.b.tenantId } });
        }
      });

      it("the tab answers from A's index without listing the folder; B still lists its own", async () => {
        const { GET } = await import("@/app/api/invoices/route");
        useSession(adminSession(f.a));
        graphCalls.length = 0;
        const body = await (await GET(req("/api/invoices"))).json();
        expect(graphCalls.filter((c) => c.url.includes("/children"))).toHaveLength(0);
        expect(body.index).toMatchObject({ state: "ready", error: null });
        expect(body.invoices.map((i: { filename: string; isSigned: boolean }) => [i.filename, i.isSigned])).toEqual([
          ["IV-8101.pdf", true],
          ["IV-8102.pdf", false],
        ]);
        expect(body).toMatchObject({ count: 2, signedCount: 1, unsignedCount: 1 });
        // Every file got its registry row, in A's scope.
        expect(await db().invoice.count({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: { in: ["8101", "8102"] } } })).toBe(2);
        expect(await db().invoice.count({ where: { tenantId: f.b.tenantId, invoiceNoNormalized: { in: ["8101", "8102"] } } })).toBe(0);

        useSession(adminSession(f.b));
        graphCalls.length = 0;
        const theirs = await (await GET(req("/api/invoices"))).json();
        expect(theirs.index).toMatchObject({ state: "building" });
        expect(JSON.stringify(theirs)).not.toContain("IV-8101");
        expect(graphCalls.some((c) => c.url.includes("/items/invoice-folder-B/children"))).toBe(true);
        expect(graphCalls.every((c) => !c.token || c.token === "access-token-B")).toBe(true);
      });

      // The invoice picker (lib/invoice-picker.ts) reads A's folder index, A's
      // registry and A's runs on every page and search: B's run on the same
      // number must not make A's invoice look taken, nor name B's driver.
      it("the invoice picker lists A's folder with A's allocations only; B sees none of it", async () => {
        const { GET } = await import("@/app/api/invoices/picker/route");
        await db().stop.update({ where: { id: f.b.stop.id }, data: { invoiceNoNormalized: "8102" } });
        try {
          useSession(adminSession(f.a));
          graphCalls.length = 0;
          const res = await GET(req("/api/invoices/picker?show=all&name=IV-8102.pdf"));
          expect(res.status).toBe(200);
          const body = await res.json();
          expect(graphCalls.filter((c) => c.url.includes("/children"))).toHaveLength(0);
          expect(body.items.map((i: { filename: string; state: string }) => [i.filename, i.state]).sort()).toEqual([
            ["IV-8101.pdf", "SIGNED"],
            ["IV-8102.pdf", "AVAILABLE"],
          ]);
          expect(body.named).toMatchObject([{ filename: "IV-8102.pdf", selectable: true, run: null }]);
          expect(body.counts).toEqual({ available: 1, all: 2 });
          expect(JSON.stringify(body)).not.toContain(f.b.driver.name);

          // B's own picker: B's folder (listed with B's token), never A's files.
          useSession(adminSession(f.b));
          graphCalls.length = 0;
          const theirs = await (await GET(req("/api/invoices/picker?show=all&name=IV-8101.pdf"))).json();
          expect(JSON.stringify(theirs)).not.toContain("IV-8101");
          expect(JSON.stringify(theirs)).not.toContain("IV-8102");
          expect(theirs.named).toEqual([]);
          expect(graphCalls.every((c) => !c.token || c.token === "access-token-B")).toBe(true);

          // A driver is not offered the folder.
          useSession(driverSession(f.a));
          expect((await GET(req("/api/invoices/picker"))).status).toBe(403);
        } finally {
          await db().stop.update({ where: { id: f.b.stop.id }, data: { invoiceNoNormalized: null } });
        }
      });

      it("a later look applies only what changed; Graph's 410 rebuilds from nothing", async () => {
        const fetchMock = vi.mocked(fetch);
        const original = fetchMock.getMockImplementation()!;
        const { syncInvoiceIndex } = await import("@/lib/invoice-index-sync");
        try {
          fetchMock.mockImplementation(
            fakeDeltaA(original, {
              "token=after-pass": {
                value: [{ id: "a-2", deleted: {} }],
                "@odata.deltaLink": `${G}/me/drive/items/invoice-folder-A/delta?token=after-delete`,
              },
            })
          );
          graphCalls.length = 0;
          expect(await syncInvoiceIndex(f.a.tenantId, { minIntervalMs: 0 })).toMatchObject({ outcome: "synced", changed: 1 });
          expect(graphCalls).toHaveLength(1);
          expect((await db().invoiceFolderFile.findMany({ where: { tenantId: f.a.tenantId } })).map((r) => r.itemId).sort()).toEqual(["a-1", "a-1s"]);

          // The saved link is refused: the index starts again and is whole again.
          fetchMock.mockImplementation(fakeDeltaA(original, { "token=after-delete": 410, ...firstPass }));
          expect(await syncInvoiceIndex(f.a.tenantId, { minIntervalMs: 0 })).toMatchObject({ outcome: "synced", ready: true });
          expect(await db().invoiceFolderFile.count({ where: { tenantId: f.a.tenantId } })).toBe(3);

          // Throttled inside the minute: no Graph call at all.
          graphCalls.length = 0;
          expect(await syncInvoiceIndex(f.a.tenantId)).toEqual({ outcome: "throttled" });
          expect(graphCalls).toHaveLength(0);
        } finally {
          fetchMock.mockImplementation(original);
        }
      });

      it("a reply with no link never marks the index complete", async () => {
        await resetIndex();
        const { syncInvoiceIndex } = await import("@/lib/invoice-index-sync");
        // The default fake answers { value: [] } — neither a next nor a delta link.
        expect(await syncInvoiceIndex(f.a.tenantId, { minIntervalMs: 0 })).toMatchObject({ outcome: "error" });
        const account = await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId } });
        expect(account.invoiceIndexReadyAt).toBeNull();
        expect(account.invoiceIndexError).toMatch(/neither/);
      });

      it("a file Signex writes is recorded in the writer's scope only", async () => {
        const { recordInvoiceFolderWrite, forgetInvoiceFolderItems } = await import("@/lib/invoice-index");
        await recordInvoiceFolderWrite(
          f.a.tenantId,
          { id: "a-new", name: "IV-8103.pdf", size: 5, parentReference: { id: "signed-A" } },
          { signed: true }
        );
        const row = await db().invoiceFolderFile.findFirstOrThrow({ where: { itemId: "a-new" } });
        expect(row.tenantId).toBe(f.a.tenantId);
        expect((await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.a.tenantId } })).invoiceSignedFolderId).toBe("signed-A");
        expect((await db().cloudAccount.findFirstOrThrow({ where: { tenantId: f.b.tenantId } })).invoiceSignedFolderId).toBeNull();

        // B cannot forget A's file by its id.
        await forgetInvoiceFolderItems(f.b.tenantId, ["a-new"]);
        expect(await db().invoiceFolderFile.count({ where: { itemId: "a-new" } })).toBe(1);
        await forgetInvoiceFolderItems(f.a.tenantId, ["a-new"]);
        expect(await db().invoiceFolderFile.count({ where: { itemId: "a-new" } })).toBe(0);
        await resetIndex();
      });
    });
  });
  // ── Looking across branches: overview, activity, usage ──────────────
  // Company N: branches P and Q allocated to its lead, R in the same company
  // but not allocated. B (Company Y) and the SUPER_ADMIN are the outsiders.
  describe("looking across branches", () => {
    let companyN: string;
    let homeN: string;
    let lead: { id: string; name: string; homeTenantId: string };
    let p: { tenantId: string; adminId: string; driverId: string };
    let q: { tenantId: string; adminId: string };
    let r: { tenantId: string; adminId: string };

    const branch = async (name: string, username: string) => {
      const tenant = await db().tenant.create({
        data: { name, slug: `${username.replace(/\./g, "-")}-n`, kind: "BRANCH", companyId: companyN },
      });
      const admin = await db().admin.create({
        data: {
          name: `${name} Office`,
          email: `${username}@company-n.test`,
          passwordHash: "unused",
          tenantId: tenant.id,
          login: { create: { username } },
        },
      });
      await db().user.create({ data: { email: admin.email, name: admin.name, role: "ADMIN", tenantId: tenant.id } });
      return { tenantId: tenant.id, adminId: admin.id };
    };
    const audit = (tenantId: string, data: Partial<Prisma.AuditLogCreateManyInput> & { action: Prisma.AuditLogCreateManyInput["action"] }) =>
      db().auditLog.create({
        data: { entity: "test", tenantId, ip: "10.9.8.7", userAgent: "SecretAgent/1", deviceId: "device-secret", ...data },
      });
    const get = async (path: string, session: ReturnType<typeof adminSession>) => {
      const mod =
        path.startsWith("/api/company/overview")
          ? await import("@/app/api/company/overview/route")
          : path.startsWith("/api/company/activity")
            ? await import("@/app/api/company/activity/route")
            : await import("@/app/api/usage/route");
      useSession(session);
      const res = await mod.GET(req(path));
      return { status: res.status, body: await res.json() };
    };
    const asLead = (viewing: string | null = null) => companyAdminSession(lead, viewing);

    beforeAll(async () => {
      companyN = (await db().company.create({ data: { name: "Company N" } })).id;
      homeN = (
        await db().tenant.create({ data: { name: "Company N", slug: "company-n-home", kind: "COMPANY", companyId: companyN } })
      ).id;
      const leadRow = await db().admin.create({
        data: {
          name: "Company N Lead",
          email: "lead@company-n.test",
          passwordHash: "unused",
          tenantId: homeN,
          companyId: companyN,
          login: { create: { username: "company.n.lead" } },
        },
      });
      await db().user.create({ data: { email: leadRow.email, name: leadRow.name, role: "COMPANY_ADMIN", tenantId: homeN } });
      lead = { id: leadRow.id, name: leadRow.name, homeTenantId: homeN };

      const pb = await branch("Branch P2", "branch.p2");
      const driver = await db().driver.create({
        data: { name: "Thabo Driver", tenantId: pb.tenantId, login: { create: { username: "thabo.p2" } } },
      });
      p = { ...pb, driverId: driver.id };
      q = await branch("Branch Q2", "branch.q2");
      r = await branch("Branch R2", "branch.r2");
      for (const b of [p, q]) {
        await db().companyAdminAllocation.create({
          data: { companyId: companyN, companyAdminId: lead.id, adminId: b.adminId, branchTenantId: b.tenantId },
        });
      }

      // An account in P promoted to SUPER_ADMIN: lives there, never listed.
      const promoted = await db().admin.create({
        data: { name: "Promoted Boss", email: "boss@company-n.test", passwordHash: "unused", tenantId: p.tenantId },
      });
      await db().user.create({ data: { email: promoted.email, name: promoted.name, role: "SUPER_ADMIN", tenantId: p.tenantId } });

      // P's history: the office, the driver, and the SUPER_ADMIN acting there.
      await audit(p.tenantId, { action: "LOGIN", actorId: p.adminId, actorRole: "ADMIN", userName: "Branch P2 Office", details: "Signed in" });
      await audit(p.tenantId, { action: "LOGIN", actorId: p.driverId, actorRole: "DRIVER", userName: "Thabo Driver", details: "Signed in" });
      await audit(p.tenantId, { action: "SIGN", entity: "stop", actorId: p.driverId, actorRole: "DRIVER", userName: "Thabo Driver", details: "Stop 1 → SIGNED" });
      await audit(p.tenantId, { action: "DRIVER_UPDATE", actorId: p.adminId, actorRole: "ADMIN", userName: "Branch P2 Office", details: "Renamed a driver" });
      await audit(p.tenantId, { action: "PASSWORD_CHANGE", actorId: f.superAdmin.id, actorRole: "SUPER_ADMIN", userName: f.superAdmin.name, details: "SUPER-SECRET-RESET" });
      await audit(p.tenantId, { action: "LOGIN", actorId: promoted.id, actorRole: "SUPER_ADMIN", userName: "Promoted Boss", details: "Signed in" });
      // Old: outside a 7-day window, inside the date filter's month.
      await audit(p.tenantId, { action: "UPLOAD", actorId: p.adminId, actorRole: "ADMIN", userName: "Branch P2 Office", details: "Old upload", createdAt: new Date("2025-06-15T10:00:00Z") });
      await audit(q.tenantId, { action: "UPLOAD", actorId: q.adminId, actorRole: "ADMIN", userName: "Branch Q2 Office", details: "Q upload" });
      await audit(r.tenantId, { action: "UPLOAD", actorId: r.adminId, actorRole: "ADMIN", userName: "Branch R2 Office", details: "R-UNALLOCATED-UPLOAD" });
      await audit(f.b.tenantId, { action: "UPLOAD", actorId: f.b.admin.id, actorRole: "ADMIN", details: "B-OTHER-COMPANY-UPLOAD" });

      // Work waiting in P (and in R, which the lead must not see).
      for (const [tenantId, no] of [[p.tenantId, "880001"], [r.tenantId, "880002"]] as const) {
        await db().creditNote.create({
          data: {
            tenantId,
            creditNo: no,
            creditNoNormalized: no,
            creditNoClaim: no,
            status: "NEEDS_REVIEW",
            sourceItemId: `overview-${no}`,
            sourceFilename: `CR-${no}.pdf`,
            sourceFolder: "Originals",
          },
        });
      }

      // The driver is signed in right now on one phone.
      const { startSession } = await import("@/lib/session");
      await startSession({ id: p.driverId, role: "driver" });
    });

    it("is the company admin's (and, for usage, the super admin's) alone", async () => {
      for (const session of [adminSession(f.a), driverSession(f.a), superAdminSession(f)]) {
        expect((await get("/api/company/overview", session)).status).toBe(403);
        expect((await get("/api/company/activity", session)).status).toBe(403);
      }
      for (const session of [adminSession(f.a), driverSession(f.a)]) {
        expect((await get("/api/usage", session)).status).toBe(403);
      }
    });

    it("overview: one card per allocated branch, each read from its own branch, from home or a branch", async () => {
      for (const viewing of [null, p.tenantId]) {
        const { status, body } = await get("/api/company/overview?tzOffset=-120", asLead(viewing));
        expect(status).toBe(200);
        expect(body.branches.map((b: { tenantId: string }) => b.tenantId).sort()).toEqual([p.tenantId, q.tenantId].sort());
        const card = (id: string) => body.branches.find((b: { tenantId: string }) => b.tenantId === id);
        expect(card(p.tenantId).creditNotesToReview).toBe(1);
        expect(card(q.tenantId).creditNotesToReview).toBe(0);
        expect(body.viewingTenantId).toBe(viewing);
      }
    });

    it("activity: only allocated branches, never the super admin, never an IP or device", async () => {
      const { status, body } = await get("/api/company/activity?size=100", asLead());
      expect(status).toBe(200);
      const details = body.entries.map((e: { details: string }) => e.details);
      expect(details).toEqual(expect.arrayContaining(["Stop 1 → SIGNED", "Renamed a driver", "Q upload", "Old upload"]));
      const raw = JSON.stringify(body);
      for (const hidden of [
        "SUPER-SECRET-RESET",
        "Promoted Boss",
        f.superAdmin.name,
        "R-UNALLOCATED-UPLOAD",
        "B-OTHER-COMPANY-UPLOAD",
        "10.9.8.7",
        "SecretAgent",
        "device-secret",
        r.tenantId,
        f.b.tenantId,
      ]) {
        expect(raw, hidden).not.toContain(hidden);
      }
      expect(body.branches.map((b: { tenantId: string }) => b.tenantId).sort()).toEqual([p.tenantId, q.tenantId].sort());
      // Newest first across branches.
      const times = body.entries.map((e: { createdAt: string }) => Date.parse(e.createdAt));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
    });

    it("activity: filters by branch, action and dates; another branch is 404", async () => {
      const onlyQ = (await get(`/api/company/activity?branch=${q.tenantId}`, asLead())).body;
      expect(onlyQ.entries.map((e: { details: string }) => e.details)).toEqual(["Q upload"]);
      const signs = (await get("/api/company/activity?action=SIGN", asLead())).body;
      expect(signs.total).toBe(1);
      const june = (await get("/api/company/activity?from=2025-06-01&to=2025-06-30&tzOffset=-120", asLead())).body;
      expect(june.entries.map((e: { details: string }) => e.details)).toEqual(["Old upload"]);
      for (const other of [r.tenantId, f.b.tenantId, f.superAdmin.tenantId, homeN, "no-such-branch"]) {
        expect((await get(`/api/company/activity?branch=${other}`, asLead())).status, other).toBe(404);
      }
      // P: two sign-ins, a signature, a driver update, the June upload — not the two super admin entries.
      expect((await get(`/api/company/activity?branch=${p.tenantId}`, asLead())).body.total).toBe(5);
    });

    it("usage: per branch and per account, with no super admin and no IPs", async () => {
      const { status, body } = await get("/api/usage?days=7", asLead());
      expect(status).toBe(200);
      expect(body.days).toBe(7);
      const ids = body.branches.map((b: { tenantId: string }) => b.tenantId).sort();
      expect(ids).toEqual([p.tenantId, q.tenantId].sort());
      const bp = body.branches.find((b: { tenantId: string }) => b.tenantId === p.tenantId);
      expect(bp.accounts.map((a: { name: string }) => a.name).sort()).toEqual(["Branch P2 Office", "Thabo Driver"]);
      const thabo = bp.accounts.find((a: { name: string }) => a.name === "Thabo Driver");
      expect(thabo).toMatchObject({ role: "DRIVER", signIns: 1, signatures: 1, devicesNow: 1, username: "thabo.p2" });
      const office = bp.accounts.find((a: { name: string }) => a.name === "Branch P2 Office");
      // The June upload is outside the 7 days.
      expect(office).toMatchObject({ role: "ADMIN", signIns: 1, actions: 1 });
      expect(bp.totals).toMatchObject({ accounts: 2, signIns: 2, deliveriesSigned: 1, devicesNow: 1 });
      const raw = JSON.stringify(body);
      for (const hidden of ["Promoted Boss", f.superAdmin.name, "10.9.8.7", "SecretAgent", "device-secret", r.tenantId]) {
        expect(raw, hidden).not.toContain(hidden);
      }
    });

    it("usage: the super admin sees every branch, with its company", async () => {
      const { status, body } = await get("/api/usage?days=30", superAdminSession(f));
      expect(status).toBe(200);
      const ids = body.branches.map((b: { tenantId: string }) => b.tenantId);
      for (const t of [p.tenantId, q.tenantId, r.tenantId, f.a.tenantId, f.b.tenantId]) expect(ids).toContain(t);
      expect(ids).not.toContain(homeN);
      expect(ids).not.toContain(f.superAdmin.tenantId);
      expect(body.branches.find((b: { tenantId: string }) => b.tenantId === r.tenantId).companyName).toBe("Company N");
    });

    // ── The month-end report: the same branch list, read one branch at a time.
    describe("month-end report", () => {
      const report = async (query: string, session: ReturnType<typeof adminSession>) => {
        const mod = await import("@/app/api/reports/month-end/route");
        useSession(session);
        return mod.GET(req(`/api/reports/month-end?${query}`));
      };
      const json = async (query: string, session: ReturnType<typeof adminSession>) => {
        const res = await report(query, session);
        return { status: res.status, body: await res.json() };
      };
      const ids = (body: { branches: { tenantId: string }[] }) => body.branches.map((b) => b.tenantId).sort();

      beforeAll(async () => {
        // November 2026 in P, Q and R (R is not the lead's), and October in P.
        const note = (tenantId: string, no: string, creditDate: string) =>
          db().creditNote.create({
            data: {
              tenantId,
              creditNo: no,
              creditNoNormalized: no,
              creditNoClaim: no,
              creditDate: new Date(creditDate),
              total: "115.00",
              status: "SIGNED",
              sourceItemId: `month-end-${no}`,
              sourceFilename: `CR-${no}.pdf`,
              sourceFolder: "Signed",
            },
          });
        await note(p.tenantId, "881001", "2026-11-10");
        await note(p.tenantId, "881003", "2026-10-31");
        await note(r.tenantId, "881002", "2026-11-12");
        await db().invoice.create({
          data: { tenantId: q.tenantId, invoiceNo: "IV-770001", invoiceNoNormalized: "770001", pdfFilename: "IV-770001.pdf", invoiceDate: new Date("2026-11-03") },
        });
        await db().invoice.create({
          data: { tenantId: r.tenantId, invoiceNo: "IV-770002", invoiceNoNormalized: "770002", pdfFilename: "IV-770002.pdf", invoiceDate: new Date("2026-11-04") },
        });
      });

      it("is the company admin's and the super admin's alone", async () => {
        for (const session of [adminSession(f.a), driverSession(f.a)]) {
          expect((await report("month=2026-11", session)).status).toBe(403);
        }
      });

      it("reads only the lead's branches, each from its own records, by the document's own date", async () => {
        for (const viewing of [null, p.tenantId]) {
          const { status, body } = await json("month=2026-11&tzOffset=-120", asLead(viewing));
          expect(status).toBe(200);
          expect(ids(body)).toEqual([p.tenantId, q.tenantId].sort());
          const of = (id: string) => body.branches.find((b: { tenantId: string }) => b.tenantId === id);
          // P's October note is not in November; Q's invoice is.
          expect(of(p.tenantId).credits).toMatchObject({ total: 1, signed: 1, value: 115 });
          expect(of(q.tenantId).invoices).toMatchObject({ total: 1, signed: null });
          expect(of(q.tenantId).credits.total).toBe(0);
          const raw = JSON.stringify(body);
          for (const hidden of [r.tenantId, f.b.tenantId, "Branch R2"]) expect(raw, hidden).not.toContain(hidden);
        }
      });

      it("a branch outside the caller's list is 404, never read", async () => {
        for (const other of [r.tenantId, f.b.tenantId, f.superAdmin.tenantId, homeN, "no-such-branch"]) {
          expect((await report(`month=2026-11&branches=${p.tenantId},${other}`, asLead())).status, other).toBe(404);
        }
        const onlyP = await json(`month=2026-11&branches=${p.tenantId}`, asLead());
        expect(ids(onlyP.body)).toEqual([p.tenantId]);
        // Only P was read, but the choices are still every branch of the lead's, and only those.
        expect(onlyP.body.available.map((b: { tenantId: string }) => b.tenantId).sort()).toEqual([p.tenantId, q.tenantId].sort());
        expect((await report("month=2026-13", asLead())).status).toBe(400);
      });

      it("the workbook holds the lead's branches only, and is audited in each branch's own log", async () => {
        const XLSX = await import("xlsx");
        const res = await report("month=2026-11&format=xlsx&tzOffset=-120", asLead());
        expect(res.status).toBe(200);
        const book = XLSX.read(new Uint8Array(await res.arrayBuffer()), { type: "array" });
        expect(book.SheetNames).toEqual(["Summary", "Invoices", "Collections", "Courier", "Credit notes"]);
        const rows = (name: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[name]);
        expect(rows("Credit notes").map((r) => [r["Branch"], String(r["Credit No"])])).toEqual([["Branch P2", "881001"]]);
        expect(rows("Invoices").map((r) => [r["Branch"], r["Invoice No"]])).toEqual([["Branch Q2", "IV-770001"]]);
        const all = JSON.stringify(book.SheetNames.map((n) => XLSX.utils.sheet_to_json(book.Sheets[n], { header: 1 })));
        for (const hidden of ["881002", "IV-770002", "Branch R2"]) expect(all, hidden).not.toContain(hidden);

        // One entry in each reported branch's own log (who acted comes from the
        // request's cookie, which these mocked sessions do not carry): row
        // counts only, never an amount.
        const exports = await db().auditLog.findMany({ where: { entity: "month_end_report" }, select: { tenantId: true, metadata: true } });
        expect(exports.map((e) => e.tenantId).sort()).toEqual([p.tenantId, q.tenantId].sort());
        const ofP = exports.find((e) => e.tenantId === p.tenantId)!.metadata as { rows: Record<string, number> };
        expect(ofP.rows).toEqual({ invoices: 0, collections: 0, courier: 0, credits: 1 });
        expect(JSON.stringify(exports)).not.toContain("115");
      });

      it("an earlier month keeps its archived collections however many trips closed since", async () => {
        // Q: an October collection on a trip closed 2 November, then 501 trips
        // closed in December. Read newest-first with its cap of 500, the
        // December trips used the read up before October's was reached.
        const archived = (completedAt: Date, collections: object[]) => ({
          tenantId: q.tenantId,
          tripSheetId: `month-end-${completedAt.getTime()}-${collections.length}`,
          driverId: "month-end-driver",
          driverName: "Month End Driver",
          sourceFilename: "month-end.xls",
          uploadedAt: completedAt,
          uploadedBy: q.adminId,
          completedAt,
          totalStops: 1,
          signedStops: 1,
          totalCollections: Math.max(1, collections.length),
          stops: [],
          collections: collections as Prisma.InputJsonValue,
        });
        const october = {
          collectionNo: "CR-OCT-1",
          type: "CREDIT_RETURN",
          upliftSubtype: null,
          originalInvoiceNo: null,
          status: "COLLECTED",
          exceptionReason: null,
          notes: null,
          expectedQty: 2,
          collectedQty: 2,
          customerName: "October Customer",
          stopNumber: 1,
          signedByName: "Sipho",
          collectedAt: "2026-10-30T09:00:00.000Z",
          sourceFilePath: null,
          signedFileId: null,
          signedFilePath: null,
        };
        await db().completedTripSheet.create({ data: archived(new Date("2026-11-02T08:00:00Z"), [october]) });
        await db().completedTripSheet.createMany({
          data: Array.from({ length: 501 }, (_, i) => archived(new Date(Date.UTC(2026, 11, 1, 6, 0, i)), [])),
        });
        try {
          const { body } = await json(`month=2026-10&tzOffset=-120&branches=${q.tenantId}`, asLead());
          expect(body.branches[0].collections).toMatchObject({ total: 1, collected: 1, creditReturns: 1 });
          expect(body.branches[0].notes.join(" ")).not.toContain("Collections");
          // Its month only: November's report does not hold it.
          const nov = await json(`month=2026-11&tzOffset=-120&branches=${q.tenantId}`, asLead());
          expect(nov.body.branches[0].collections.total).toBe(0);
        } finally {
          await db().completedTripSheet.deleteMany({ where: { tenantId: q.tenantId, driverId: "month-end-driver" } });
        }
      });

      it("a collection whose trip was closed months later stays in the month it was collected", async () => {
        // Collected in September, the trip closed on 10 December: past the 62
        // days of closed trips read, so only the collection's own row names it.
        const collectedAt = new Date("2026-09-20T09:00:00Z");
        const closedAt = new Date("2026-12-10T08:00:00Z");
        const row = await db().collection.create({
          data: {
            tenantId: q.tenantId,
            collectionNo: "CR-SEP-1",
            type: "CREDIT_RETURN",
            status: "COLLECTED",
            customerName: "September Customer",
            collectedAt,
          },
        });
        const trip = await db().completedTripSheet.create({
          data: {
            tenantId: q.tenantId,
            tripSheetId: "month-end-late",
            driverId: "month-end-driver",
            driverName: "Month End Driver",
            sourceFilename: "month-end-late.xls",
            uploadedAt: collectedAt,
            uploadedBy: q.adminId,
            completedAt: closedAt,
            totalStops: 1,
            signedStops: 1,
            totalCollections: 1,
            stops: [],
            collections: [
              {
                collectionId: row.id,
                collectionNo: "CR-SEP-1",
                type: "CREDIT_RETURN",
                status: "COLLECTED",
                customerName: "September Customer",
                stopNumber: 1,
                collectedAt: collectedAt.toISOString(),
              },
            ] as Prisma.InputJsonValue,
          },
        });
        await db().collection.update({ where: { id: row.id }, data: { completedTripSheetId: trip.id } });
        try {
          const of = async (month: string, branch: string) =>
            (await json(`month=${month}&tz=Africa/Johannesburg&branches=${branch}`, asLead())).body.branches[0].collections.total;
          expect(await of("2026-09", q.tenantId)).toBe(1);
          // In no other month, and in no other branch.
          expect(await of("2026-12", q.tenantId)).toBe(0);
          expect(await of("2026-09", p.tenantId)).toBe(0);
        } finally {
          await db().collection.delete({ where: { id: row.id } });
          await db().completedTripSheet.delete({ where: { id: trip.id } });
        }
      });

      it("an original gone from the folder is not known, and a blocked courier sheet is no courier", async () => {
        // P with a ready index: 880001's original is there with a signed copy;
        // 880002's original left the folder in OneDrive itself (the row still
        // names its PDF); 880003 is delivered in-house, and a courier sheet
        // naming it was blocked for exactly that.
        const { encryptToken } = await import("@/lib/crypto");
        const account = await db().cloudAccount.create({
          data: {
            tenantId: p.tenantId,
            provider: "onedrive",
            accessToken: encryptToken("access-month-end"),
            refreshToken: encryptToken("refresh-month-end"),
            tokenExpiry: new Date(Date.now() + 3_600_000),
            invoiceFolderItemId: "me-invoices",
            invoiceIndexFolderId: "me-invoices",
            invoiceSignedFolderId: "me-signed",
            invoiceIndexReadyAt: new Date(),
          },
        });
        const file = (parentId: string, filename: string) => ({
          tenantId: p.tenantId,
          itemId: `${parentId}-${filename}`,
          parentId,
          filename,
          nameKey: filename.toLowerCase(),
          modifiedAt: new Date(),
        });
        await db().invoiceFolderFile.createMany({
          data: [
            file("me-invoices", "IV-880001.pdf"),
            file("me-signed", "IV-880001.pdf"),
            file("me-invoices", "IV-880003.pdf"),
            file("me-invoices", "IV-880004.pdf"),
            file("me-signed", "IV-880004.pdf"),
          ],
        });
        const invoice = (no: string) => ({
          tenantId: p.tenantId,
          invoiceNo: `IV-${no}`,
          invoiceNoNormalized: no,
          pdfFilename: `IV-${no}.pdf`,
          invoiceDate: new Date("2026-11-20"),
        });
        await db().invoice.createMany({
          data: [
            invoice("880001"),
            invoice("880002"),
            invoice("880003"),
            invoice("880004"),
            // Deleted in Signex and never dated: in no month, but counted in the note.
            { ...invoice("880005"), pdfFilename: null, invoiceDate: null },
          ],
        });
        const sheet = (no: string, status: "NEEDS_ATTENTION" | "AWAITING_COLLECTION", invoiceNo: string) =>
          db().courierTripSheet.create({
            data: {
              tenantId: p.tenantId,
              courierSheetNo: no,
              sheetDate: new Date("2026-11-21"),
              customerName: "Month End Customer",
              sourceFileName: `cts-${no}-p5.xlsx`,
              importedById: p.adminId,
              status,
              waybills: [`W${no}`],
              invoices: { create: [{ lineNo: 1, invoiceNo: `IV-${invoiceNo}`, invoiceNoNormalized: invoiceNo, waybillNo: `W${no}` }] },
            },
          });
        // 880003's sheet was blocked; 880004's still waits, but a driver signed it
        // in-house since and nobody has opened the Courier page to re-check it.
        const blocked = await sheet("780001", "NEEDS_ATTENTION", "880003");
        const waiting = await sheet("780002", "AWAITING_COLLECTION", "880004");
        const note = (no: string, invoiceNo: string, status: "RECEIVED" | "SIGNED") =>
          db().creditNote.create({
            data: {
              tenantId: p.tenantId,
              creditNo: no,
              creditNoNormalized: no,
              creditNoClaim: no,
              invoiceNoNormalized: invoiceNo,
              creditDate: new Date("2026-12-02"),
              total: "10.00",
              status,
              sourceItemId: `month-end-chain-${no}`,
              sourceFilename: `CR-${no}.pdf`,
              sourceFolder: "Originals",
            },
          });
        // 880001's note is not signed yet: not a credit. 880004's is.
        const notes = [await note("882001", "880001", "RECEIVED"), await note("882004", "880004", "SIGNED")];
        try {
          const { body } = await json(`month=2026-11&branches=${p.tenantId}`, asLead());
          const [mine] = body.branches;
          expect(mine.invoices).toMatchObject({ total: 4, signed: 2, byCourier: 0, credited: 1, undated: 1 });
          expect(mine.notes.join(" ")).toMatch(/1 invoice's original is no longer in the invoice folder/);

          const XLSX = await import("xlsx");
          const res = await report(`month=2026-11&branches=${p.tenantId}&format=xlsx`, asLead());
          const book = XLSX.read(new Uint8Array(await res.arrayBuffer()), { type: "array" });
          const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets["Invoices"]);
          const of = (no: string) => rows.find((r) => r["Invoice No"] === `IV-${no}`)!;
          expect(of("880001")["Signed"]).toBe("Yes");
          expect(of("880002")["Signed"]).toBe("Unknown");
          expect(of("880002")["Status"] ?? "").toBe("");
          expect(of("880003")["Signed"]).toBe("No");
          // Not on a courier sheet is not "in-house": only a signed copy says it was delivered.
          expect(of("880003")["Delivery"]).toBe("Not delivered");
          expect(of("880001")["Delivery"]).toBe("In-house");
          expect(of("880002")["Delivery"] ?? "").toBe("");
          expect(of("880003")["Courier sheet"] ?? "").toBe("");
          // Signed beside a sheet still waiting: it went in-house.
          expect([of("880004")["Delivery"], of("880004")["Courier sheet"] ?? ""]).toEqual(["In-house", ""]);
          expect(of("880001")["Credit notes"]).toBe("882001 (not signed)");
          expect(of("880004")["Credit notes"]).toBe("882004");
        } finally {
          await db().creditNote.deleteMany({ where: { id: { in: notes.map((n) => n.id) } } });
          await db().courierTripSheet.deleteMany({ where: { id: { in: [blocked.id, waiting.id] } } });
          await db().invoice.deleteMany({
            where: { tenantId: p.tenantId, invoiceNoNormalized: { in: ["880001", "880002", "880003", "880004", "880005"] } },
          });
          await db().invoiceFolderFile.deleteMany({ where: { tenantId: p.tenantId } });
          await db().cloudAccount.delete({ where: { id: account.id } });
        }
      });

      it("the super admin reports on every branch", async () => {
        const { status, body } = await json("month=2026-11", superAdminSession(f));
        expect(status).toBe(200);
        const all = ids(body);
        for (const t of [p.tenantId, q.tenantId, r.tenantId, f.a.tenantId, f.b.tenantId]) expect(all).toContain(t);
        expect(all).not.toContain(homeN);
        expect(all).not.toContain(f.superAdmin.tenantId);
        expect(body.branches.find((b: { tenantId: string }) => b.tenantId === r.tenantId).credits.total).toBe(1);
      });
    });

    it("a removed allocation takes the branch off every view at once", async () => {
      await db().companyAdminAllocation.deleteMany({ where: { companyAdminId: lead.id, adminId: q.adminId } });
      try {
        const overview = (await get("/api/company/overview", asLead())).body;
        expect(overview.branches.map((b: { tenantId: string }) => b.tenantId)).toEqual([p.tenantId]);
        expect((await get(`/api/company/activity?branch=${q.tenantId}`, asLead())).status).toBe(404);
        expect(JSON.stringify((await get("/api/company/activity", asLead())).body)).not.toContain("Q upload");
        expect((await get("/api/usage", asLead())).body.branches.map((b: { tenantId: string }) => b.tenantId)).toEqual([p.tenantId]);
        const { GET: monthEnd } = await import("@/app/api/reports/month-end/route");
        useSession(asLead());
        expect((await monthEnd(req(`/api/reports/month-end?month=2026-11&branches=${q.tenantId}`))).status).toBe(404);
      } finally {
        await db().companyAdminAllocation.create({
          data: { companyId: companyN, companyAdminId: lead.id, adminId: q.adminId, branchTenantId: q.tenantId },
        });
      }
    });

    it("a deactivated company sees no branches at all", async () => {
      await db().company.update({ where: { id: companyN }, data: { isActive: false } });
      try {
        expect((await get("/api/company/overview", asLead())).body.branches).toEqual([]);
        expect((await get("/api/company/activity", asLead())).body).toMatchObject({ entries: [], total: 0 });
        expect((await get("/api/usage", asLead())).body.branches).toEqual([]);
        const { GET: monthEnd } = await import("@/app/api/reports/month-end/route");
        useSession(asLead());
        expect((await (await monthEnd(req("/api/reports/month-end?month=2026-11"))).json()).branches).toEqual([]);
      } finally {
        await db().company.update({ where: { id: companyN }, data: { isActive: true } });
      }
    });
  });
  // ── The devices page ────────────────────────────────────────────────
  // Company D: branch S allocated to its lead, branch T not. B and the
  // SUPER_ADMIN are the outsiders.
  describe("the devices page", () => {
    let companyD: string;
    let lead: { id: string; name: string; homeTenantId: string };
    let second: string;
    let s: { tenantId: string; adminId: string; driverId: string; driver2Id: string };
    let t: { tenantId: string; adminId: string; driverId: string };
    const ua = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";
    const IP = "10.77.66.55";

    const branch = async (name: string, username: string) => {
      const tenant = await db().tenant.create({
        data: { name, slug: `${username.replace(/\./g, "-")}-d`, kind: "BRANCH", companyId: companyD },
      });
      const admin = await db().admin.create({
        data: { name: `${name} Office`, email: `${username}@company-d.test`, passwordHash: "unused", tenantId: tenant.id, login: { create: { username } } },
      });
      await db().user.create({ data: { email: admin.email, name: admin.name, role: "ADMIN", tenantId: tenant.id } });
      const driver = await db().driver.create({
        data: { name: `${name} Driver`, tenantId: tenant.id, login: { create: { username: `${username}.drv` } } },
      });
      return { tenantId: tenant.id, adminId: admin.id, driverId: driver.id };
    };
    const start = async (id: string, role: "admin" | "driver" | "company_admin" | "super_admin") => {
      const { startSession } = await import("@/lib/session");
      const r = await startSession({ id, role }, { ip: IP, userAgent: ua, evictOldest: true });
      if (!r.ok) throw new Error("no session");
      const row = await db().userSession.findFirstOrThrow({
        where: role === "driver" ? { driverId: id, revokedAt: null } : { adminId: id, revokedAt: null },
        orderBy: { createdAt: "desc" },
      });
      return row.id;
    };
    const list = async (session: ReturnType<typeof adminSession>, query = "") => {
      const { GET } = await import("@/app/api/devices/route");
      useSession(session);
      const res = await GET(req(`/api/devices${query}`));
      return { status: res.status, body: await res.json() };
    };
    const signOut = async (session: ReturnType<typeof adminSession>, id: string) => {
      const { POST } = await import("@/app/api/devices/[id]/sign-out/route");
      useSession(session);
      const res = await POST(req(`/api/devices/${id}/sign-out`, { method: "POST" }), params({ id }));
      return { status: res.status, body: await res.json() };
    };
    const live = async (id: string) => (await db().userSession.findUniqueOrThrow({ where: { id } })).revokedAt === null;
    const ids = (body: { accounts: { id: string }[] }) => body.accounts.map((a) => a.id);
    const officeS = () => ({ ...adminSession(f.a), id: s.adminId, name: "Branch S Office", tenantId: s.tenantId });
    const asLead = () => companyAdminSession(lead, null);

    beforeAll(async () => {
      companyD = (await db().company.create({ data: { name: "Company D" } })).id;
      const home = await db().tenant.create({ data: { name: "Company D", slug: "company-d-home", kind: "COMPANY", companyId: companyD } });
      const mk = async (name: string, username: string) => {
        const a = await db().admin.create({
          data: { name, email: `${username}@company-d.test`, passwordHash: "unused", tenantId: home.id, companyId: companyD, login: { create: { username } } },
        });
        await db().user.create({ data: { email: a.email, name, role: "COMPANY_ADMIN", tenantId: home.id } });
        return a.id;
      };
      lead = { id: await mk("Company D Lead", "company.d.lead"), name: "Company D Lead", homeTenantId: home.id };
      second = await mk("Company D Second", "company.d.second");
      const sb = await branch("Branch S", "branch.s");
      const driver2 = await db().driver.create({ data: { name: "Branch S Spare", tenantId: sb.tenantId } });
      s = { ...sb, driver2Id: driver2.id };
      t = await branch("Branch T", "branch.t");
      await db().companyAdminAllocation.create({
        data: { companyId: companyD, companyAdminId: lead.id, adminId: s.adminId, branchTenantId: s.tenantId },
      });
    });

    it("is refused to drivers", async () => {
      expect((await list(driverSession(f.a))).status).toBe(403);
      const id = await start(s.driverId, "driver");
      expect((await signOut(driverSession(f.a), id)).status).toBe(403);
      expect(await live(id)).toBe(true);
    });

    it("a branch admin sees itself and its drivers, and no one else", async () => {
      const { status, body } = await list(officeS(), "?all=1");
      expect(status).toBe(200);
      expect(ids(body).sort()).toEqual([s.adminId, s.driverId, s.driver2Id].sort());
      expect(body.accounts[0]).toMatchObject({ id: s.adminId, isSelf: true });
      expect(body.withIp).toBe(false);
    });

    it("a company admin sees itself, its allocated admins and their drivers, and no one else", async () => {
      const { body } = await list(asLead(), "?all=1");
      expect(ids(body).sort()).toEqual([lead.id, s.adminId, s.driverId, s.driver2Id].sort());
      const raw = JSON.stringify(body);
      for (const hidden of [t.adminId, t.driverId, second, f.superAdmin.id, f.b.admin.id, f.b.driver.id]) {
        expect(raw, hidden).not.toContain(hidden);
      }
    });

    it("the super admin sees everyone, with IP addresses; nobody else gets an IP", async () => {
      await start(t.driverId, "driver");
      const sa = (await list(superAdminSession(f), `?q=branch%20t`)).body;
      expect(ids(sa)).toContain(t.driverId);
      expect(JSON.stringify(sa)).toContain(IP);
      for (const session of [officeS(), asLead()]) {
        const raw = JSON.stringify((await list(session, "?all=1")).body);
        expect(raw).not.toContain(IP);
        expect(raw).not.toContain("ipAddress");
      }
    });

    it("a branch admin signs out its driver's device, once, and it is logged", async () => {
      const id = (await db().userSession.findFirstOrThrow({ where: { driverId: s.driverId, revokedAt: null } })).id;
      const first = await signOut(officeS(), id);
      expect(first).toMatchObject({ status: 200, body: { alreadyEnded: false } });
      expect(await db().userSession.findUniqueOrThrow({ where: { id } })).toMatchObject({ revokedReason: "signed_out_remotely" });
      expect((await signOut(officeS(), id)).body).toMatchObject({ alreadyEnded: true });
      expect(
        await db().auditLog.findFirst({ where: { action: "LOGOUT", entityId: s.driverId }, orderBy: { createdAt: "desc" } })
      ).toMatchObject({ actorId: s.adminId, actorRole: "ADMIN", tenantId: s.tenantId, metadata: { remote: true, sessionId: id } });
      // It shows under recently signed out, with why.
      const driver = (await list(officeS())).body.accounts.find((a: { id: string }) => a.id === s.driverId);
      expect(driver.recent[0]).toMatchObject({ id, endedReason: "signed_out_remotely" });
    });

    it("anyone else's device is 404, and nothing changes", async () => {
      const tDriver = (await db().userSession.findFirstOrThrow({ where: { driverId: t.driverId, revokedAt: null } })).id;
      const bDriver = await start(f.b.driver.id, "driver");
      const sa = await start(f.superAdmin.id, "super_admin");
      const secondCa = await start(second, "company_admin");
      const leadDevice = await start(lead.id, "company_admin");
      for (const [who, id] of Object.entries({ tDriver, bDriver, sa, secondCa, leadDevice, none: "no-such-session" })) {
        expect((await signOut(officeS(), id)).status, `admin → ${who}`).toBe(404);
      }
      for (const [who, id] of Object.entries({ tDriver, bDriver, sa, secondCa })) {
        expect((await signOut(asLead(), id)).status, `lead → ${who}`).toBe(404);
      }
      for (const id of [tDriver, bDriver, sa, secondCa, leadDevice]) expect(await live(id)).toBe(true);
    });

    it("its own current device is refused (that is Log out); its other devices sign out", async () => {
      const { hashSessionToken } = await import("@/lib/session");
      const current = await db().userSession.create({
        data: { tokenHash: hashSessionToken("test-token"), adminId: lead.id, expiresAt: new Date(Date.now() + 3_600_000) },
      });
      try {
        const listed = (await list(asLead())).body.accounts.find((a: { id: string }) => a.id === lead.id);
        expect(listed.devices.find((d: { id: string }) => d.id === current.id).isCurrent).toBe(true);
        expect((await signOut(asLead(), current.id))).toMatchObject({ status: 400, body: { code: "CURRENT_DEVICE" } });
        expect(await live(current.id)).toBe(true);
        const other = (await db().userSession.findFirstOrThrow({ where: { adminId: lead.id, revokedAt: null, NOT: { id: current.id } } })).id;
        expect((await signOut(asLead(), other)).status).toBe(200);
        expect(await live(other)).toBe(false);
      } finally {
        await db().userSession.update({ where: { id: current.id }, data: { revokedAt: new Date(), revokedReason: "logout" } });
      }
    });

    it("a company admin signs out an allocated admin's device — until the allocation goes", async () => {
      const a1 = await start(s.adminId, "admin");
      const a2 = await start(s.adminId, "admin");
      expect((await signOut(asLead(), a1)).status).toBe(200);
      await db().companyAdminAllocation.deleteMany({ where: { companyAdminId: lead.id, adminId: s.adminId } });
      try {
        expect((await signOut(asLead(), a2)).status).toBe(404);
        expect(await live(a2)).toBe(true);
        expect(ids((await list(asLead(), "?all=1")).body)).toEqual([lead.id]);
      } finally {
        await db().companyAdminAllocation.create({
          data: { companyId: companyD, companyAdminId: lead.id, adminId: s.adminId, branchTenantId: s.tenantId },
        });
      }
    });

    it("shows the last 30 days of signed-out devices, not older", async () => {
      const old = await db().userSession.create({
        data: { tokenHash: "old-hash-devices", driverId: s.driver2Id, expiresAt: new Date(Date.now() - 39 * 86_400_000), revokedAt: new Date(Date.now() - 40 * 86_400_000), revokedReason: "logout" },
      });
      const recent = await db().userSession.create({
        data: { tokenHash: "recent-hash-devices", driverId: s.driver2Id, expiresAt: new Date(Date.now() + 86_400_000), revokedAt: new Date(Date.now() - 2 * 86_400_000), revokedReason: "replaced" },
      });
      const spare = (await list(officeS())).body.accounts.find((a: { id: string }) => a.id === s.driver2Id);
      expect(spare.recent.map((r: { id: string }) => r.id)).toEqual([recent.id]);
      expect(spare.recent[0].endedReason).toBe("replaced");
      expect(JSON.stringify(spare)).not.toContain(old.id);
    });

    it("signing out clears the token the previous deploy would still accept", async () => {
      const { hashSessionToken } = await import("@/lib/session");
      const token = "legacy-token-for-devices-test";
      await db().driver.update({ where: { id: s.driver2Id }, data: { sessionToken: token } });
      const row = await db().userSession.create({
        data: { tokenHash: hashSessionToken(token), driverId: s.driver2Id, expiresAt: new Date(Date.now() + 3_600_000) },
      });
      expect((await signOut(officeS(), row.id)).status).toBe(200);
      expect((await db().driver.findUniqueOrThrow({ where: { id: s.driver2Id } })).sessionToken).toBeNull();

      const adminToken = "legacy-admin-token-for-devices-test";
      await db().admin.update({ where: { id: s.adminId }, data: { sessionTokens: { push: adminToken }, sessionToken: adminToken } });
      const adminRow = await db().userSession.create({
        data: { tokenHash: hashSessionToken(adminToken), adminId: s.adminId, expiresAt: new Date(Date.now() + 3_600_000) },
      });
      expect((await signOut(asLead(), adminRow.id)).status).toBe(200);
      const after = await db().admin.findUniqueOrThrow({ where: { id: s.adminId } });
      expect(after.sessionTokens).not.toContain(adminToken);
      expect(after.sessionToken).not.toBe(adminToken);
    });

    it("lists only accounts with devices unless asked for all", async () => {
      const withDevices = ids((await list(officeS())).body);
      const everyone = ids((await list(officeS(), "?all=1")).body);
      expect(everyone.length).toBeGreaterThanOrEqual(withDevices.length);
      expect(withDevices[0]).toBe(s.adminId); // self first, devices or not
    });
  });
  // ── Vehicles ─────────────────────────────────────────────────────────
  //
  // A branch's fleet is its own: another scope's vehicle is a 404 on every
  // route, and a sheet's REGNO links only to a vehicle in the uploader's scope
  // — both scopes hold the same registration here, so only scoping can pick.
  describe("vehicles", () => {
    const create = async (fx: typeof f.a, body: Record<string, unknown>) => {
      const { POST } = await import("@/app/api/vehicles/route");
      useSession(adminSession(fx));
      return POST(req("/api/vehicles", { method: "POST", body }));
    };
    const save = async (fx: typeof f.a, regNo: string) => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      return saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo,
        uploadedBy: "test",
        sourceFilename: "vehicles.csv",
        stops: [],
      });
    };

    it("lists, changes and deletes only the caller's own vehicles", async () => {
      const { GET } = await import("@/app/api/vehicles/route");
      const { PUT, DELETE } = await import("@/app/api/vehicles/[id]/route");

      const a = await create(f.a, { registration: "ca 123-456", make: "Toyota", type: "Bakkie" });
      expect(a.status).toBe(201);
      const aVehicle = (await a.json()).vehicle;
      expect(aVehicle.registration).toBe("CA 123-456");
      const b = await create(f.b, { registration: "CA123456" });
      // The same registration in another scope is not a clash.
      expect(b.status).toBe(201);
      const bVehicle = (await b.json()).vehicle;

      try {
        useSession(adminSession(f.a));
        const listed = (await (await GET(req("/api/vehicles"))).json()).vehicles.map((v: { id: string }) => v.id);
        expect(listed).toEqual([aVehicle.id]);

        // B's vehicle is not found from A: the same 404 as an id that exists nowhere.
        for (const res of [
          await PUT(req(`/api/vehicles/${bVehicle.id}`, { method: "PUT", body: { isActive: false } }), params({ id: bVehicle.id })),
          await DELETE(req(`/api/vehicles/${bVehicle.id}`, { method: "DELETE" }), params({ id: bVehicle.id })),
        ]) {
          expect(res.status).toBe(404);
        }
        const bRow = await db().vehicle.findUniqueOrThrow({ where: { id: bVehicle.id } });
        expect(bRow.isActive).toBe(true);

        // A second vehicle with the same key in A is a 409.
        expect((await create(f.a, { registration: "CA-123 456" })).status).toBe(409);

        // A DRIVER cannot manage vehicles.
        useSession(driverSession(f.a));
        expect((await GET(req("/api/vehicles"))).status).toBe(403);
      } finally {
        await db().vehicle.deleteMany({ where: { id: { in: [aVehicle.id, bVehicle.id] } } });
      }
    });

    it("links a sheet's REGNO to the uploader's own vehicle only, and keeps the raw REGNO", async () => {
      const aVehicle = (await (await create(f.a, { registration: "GP 77 XY" })).json()).vehicle;
      const bVehicle = (await (await create(f.b, { registration: "GP77XY" })).json()).vehicle;
      try {
        const linked = await save(f.a, "gp-77-xy");
        const unmatched = await save(f.a, "ZZ 999");
        const blank = await save(f.a, "");
        const inB = await save(f.b, "GP 77 XY");

        const row = (id: string) => db().tripSheet.findUniqueOrThrow({ where: { id } });
        expect((await row(linked.id)).vehicleId).toBe(aVehicle.id);
        expect((await row(linked.id)).regNo).toBe("gp-77-xy");
        // Unmatched or blank: the REGNO is kept as before and nothing is linked.
        expect((await row(unmatched.id)).vehicleId).toBeNull();
        expect((await row(unmatched.id)).regNo).toBe("ZZ 999");
        expect((await row(blank.id)).vehicleId).toBeNull();
        expect((await row(inB.id)).vehicleId).toBe(bVehicle.id);

        // The database refuses a trip pointing at another scope's vehicle.
        await expect(
          db().tripSheet.update({ where: { id: unmatched.id }, data: { vehicleId: bVehicle.id } })
        ).rejects.toThrow();

        // A vehicle on a trip cannot be deleted, only deactivated.
        const { DELETE, PUT } = await import("@/app/api/vehicles/[id]/route");
        useSession(adminSession(f.a));
        const refused = await DELETE(req(`/api/vehicles/${aVehicle.id}`, { method: "DELETE" }), params({ id: aVehicle.id }));
        expect(refused.status).toBe(409);
        expect((await refused.json()).code).toBe("IN_USE");
        const deactivated = await PUT(
          req(`/api/vehicles/${aVehicle.id}`, { method: "PUT", body: { isActive: false } }),
          params({ id: aVehicle.id })
        );
        expect(deactivated.status).toBe(200);
        expect((await deactivated.json()).vehicle).toMatchObject({ isActive: false, liveTrips: 1, used: true });

        // An inactive vehicle still links: the sheet says it drove.
        const again = await save(f.a, "GP 77 XY");
        expect((await row(again.id)).vehicleId).toBe(aVehicle.id);

        await db().tripSheet.deleteMany({ where: { id: { in: [linked.id, unmatched.id, blank.id, inB.id, again.id] } } });
      } finally {
        await db().tripSheet.deleteMany({ where: { vehicleId: { in: [aVehicle.id, bVehicle.id] } } });
        await db().vehicle.deleteMany({ where: { id: { in: [aVehicle.id, bVehicle.id] } } });
      }
    });

    it("a vehicle archived with a completed trip can no longer be deleted", async () => {
      const { DELETE } = await import("@/app/api/vehicles/[id]/route");
      const vehicle = (await (await create(f.a, { registration: "ND 4321" })).json()).vehicle;
      const archive = await db().completedTripSheet.create({
        data: {
          tripSheetId: "gone",
          driverId: f.a.driver.id,
          driverName: f.a.driver.name,
          vehicleId: vehicle.id,
          sourceFilename: "old.csv",
          uploadedAt: new Date(),
          uploadedBy: "test",
          totalStops: 0,
          signedStops: 0,
          stops: [],
          tenantId: f.a.tenantId,
        },
      });
      try {
        useSession(adminSession(f.a));
        const res = await DELETE(req(`/api/vehicles/${vehicle.id}`, { method: "DELETE" }), params({ id: vehicle.id }));
        expect(res.status).toBe(409);
        await db().completedTripSheet.delete({ where: { id: archive.id } });
        const ok = await DELETE(req(`/api/vehicles/${vehicle.id}`, { method: "DELETE" }), params({ id: vehicle.id }));
        expect(ok.status).toBe(200);
        expect(await db().vehicle.count({ where: { id: vehicle.id } })).toBe(0);
      } finally {
        await db().completedTripSheet.deleteMany({ where: { id: archive.id } });
        await db().vehicle.deleteMany({ where: { id: vehicle.id } });
      }
    });

    it("deleting an admin takes their vehicles with it, with or without a purge", async () => {
      const { POST, DELETE } = await import("@/app/api/admin/users/route");
      const newAdmin = async (label: string) => {
        useSession(superAdminSession(f));
        const created = await (
          await POST(
            req("/api/admin/users", {
              method: "POST",
              body: {
                name: `Admin ${label}`,
                email: `admin-${label}@example.test`,
                username: `office.${label}`,
                password: `office-${label}-pass1`,
              },
            })
          )
        ).json();
        const admin = await db().admin.findUniqueOrThrow({ where: { email: `admin-${label}@example.test` } });
        return { tenantId: created.scope.tenantId as string, adminId: admin.id };
      };

      // Only a vehicle: configuration, so no purge — it must not block the scope's delete.
      const bare = await newAdmin("veh1");
      await db().vehicle.create({ data: { tenantId: bare.tenantId, registration: "V1", registrationKey: "V1" } });
      expect((await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: bare.adminId } }))).status).toBe(200);
      expect(await db().vehicle.count({ where: { tenantId: bare.tenantId } })).toBe(0);
      expect(await db().tenant.count({ where: { id: bare.tenantId } })).toBe(0);

      // A vehicle on a live trip: purged after the trip that Restrict-references it.
      const busy = await newAdmin("veh2");
      const vehicle = await db().vehicle.create({ data: { tenantId: busy.tenantId, registration: "V2", registrationKey: "V2" } });
      const driver = await db().driver.create({ data: { tenantId: busy.tenantId, name: "Veh Driver" } });
      await db().tripSheet.create({
        data: { tenantId: busy.tenantId, driverId: driver.id, vehicleId: vehicle.id, regNo: "V2", sourceFilename: "v.csv", uploadedBy: "t" },
      });
      expect((await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: busy.adminId } }))).status).toBe(409);
      const purged = await DELETE(
        req("/api/admin/users", { method: "DELETE", body: { id: busy.adminId, deleteScopeData: true } })
      );
      expect(purged.status).toBe(200);
      expect(await db().vehicle.count({ where: { tenantId: busy.tenantId } })).toBe(0);
      expect(await db().tenant.count({ where: { id: busy.tenantId } })).toBe(0);
    });
  });
  // ── Trip source, manual trip numbers, courier companies ──────────────
  //
  // A courier company list is a branch's own (404 across scopes, uniqueness
  // per scope). Manual trip numbers are counted per scope, so one branch's
  // numbering never moves another's. Whether the source badge shows is read
  // per scope too — another branch's manual trip must not switch it on.
  describe("trip source, manual trip numbers and courier companies", () => {
    const createCourier = async (fx: typeof f.a, body: Record<string, unknown>) => {
      const { POST } = await import("@/app/api/courier-companies/route");
      useSession(adminSession(fx));
      return POST(req("/api/courier-companies", { method: "POST", body }));
    };

    it("lists, changes and deletes only the caller's own courier companies", async () => {
      const { GET } = await import("@/app/api/courier-companies/route");
      const { PUT, DELETE } = await import("@/app/api/courier-companies/[id]/route");

      const a = await createCourier(f.a, { name: "The Courier Guy", phone: "021 555 0100", accountNumber: "ACC-1" });
      expect(a.status).toBe(201);
      const aCo = (await a.json()).courierCompany;
      // The same name in another scope is not a clash.
      const b = await createCourier(f.b, { name: "the courier guy" });
      expect(b.status).toBe(201);
      const bCo = (await b.json()).courierCompany;

      try {
        useSession(adminSession(f.a));
        const listed = (await (await GET(req("/api/courier-companies"))).json()).courierCompanies;
        expect(listed.map((c: { id: string }) => c.id)).toEqual([aCo.id]);

        for (const res of [
          await PUT(req(`/api/courier-companies/${bCo.id}`, { method: "PUT", body: { isActive: false } }), params({ id: bCo.id })),
          await DELETE(req(`/api/courier-companies/${bCo.id}`, { method: "DELETE" }), params({ id: bCo.id })),
        ]) {
          expect(res.status).toBe(404);
        }
        expect((await db().courierCompany.findUniqueOrThrow({ where: { id: bCo.id } })).isActive).toBe(true);

        // Case, punctuation and &/and are ignored for "already in your list".
        expect((await createCourier(f.a, { name: "THE COURIER-GUY" })).status).toBe(409);
        expect((await createCourier(f.a, { name: "" })).status).toBe(400);
        expect((await createCourier(f.a, { name: "Fast", email: "not-an-email" })).status).toBe(400);

        useSession(adminSession(f.a));
        const edited = await PUT(
          req(`/api/courier-companies/${aCo.id}`, { method: "PUT", body: { contactPerson: "Thandi", isActive: false } }),
          params({ id: aCo.id })
        );
        expect(edited.status).toBe(200);
        expect((await edited.json()).courierCompany).toMatchObject({ contactPerson: "Thandi", isActive: false, phone: "021 555 0100" });

        // A courier company is never a customer contact: nothing in Contact.
        expect(await db().contact.count({ where: { tenantId: f.a.tenantId, companyName: { contains: "Courier Guy" } } })).toBe(0);

        // A DRIVER cannot manage courier companies.
        useSession(driverSession(f.a));
        expect((await GET(req("/api/courier-companies"))).status).toBe(403);

        useSession(adminSession(f.a));
        expect((await DELETE(req(`/api/courier-companies/${aCo.id}`, { method: "DELETE" }), params({ id: aCo.id }))).status).toBe(200);
        expect(await db().courierCompany.count({ where: { id: aCo.id } })).toBe(0);
      } finally {
        await db().courierCompany.deleteMany({ where: { id: { in: [aCo.id, bCo.id] } } });
      }
    });

    it("issues manual trip numbers per scope, per Johannesburg day, never twice", async () => {
      const { issueManualTripNumber } = await import("@/lib/trip-number");
      const { PUT } = await import("@/app/api/settings/route");
      // 23:30 UTC on 24 Nov is already 25 Nov in Johannesburg.
      const at = new Date("2026-11-24T23:30:00Z");
      try {
        expect(await issueManualTripNumber(f.a.tenantId, at)).toBe("SX-261125-01");
        expect(await issueManualTripNumber(f.a.tenantId, at)).toBe("SX-261125-02");
        // B's counter is its own.
        expect(await issueManualTripNumber(f.b.tenantId, at)).toBe("SX-261125-01");

        // A branch code set in A's settings goes into A's numbers only; the
        // sequence carries on, so changing the code never repeats a number.
        useSession(adminSession(f.a));
        expect((await PUT(req("/api/settings", { method: "PUT", body: { branchCode: "p-5" } }))).status).toBe(200);
        expect(await issueManualTripNumber(f.a.tenantId, at)).toBe("SX-P5-261125-03");
        expect(await issueManualTripNumber(f.b.tenantId, at)).toBe("SX-261125-02");
        expect((await PUT(req("/api/settings", { method: "PUT", body: { branchCode: "P 5!" } }))).status).toBe(400);

        // Two dispatchers at once still get different numbers, first of the day included.
        const next = new Date("2026-11-26T08:00:00Z");
        const burst = await Promise.all(Array.from({ length: 6 }, () => issueManualTripNumber(f.a.tenantId, next)));
        expect(new Set(burst).size).toBe(6);
        expect(burst.sort()).toEqual(["01", "02", "03", "04", "05", "06"].map((n) => `SX-P5-261126-${n}`));
      } finally {
        await db().tripNumberCounter.deleteMany({ where: { tenantId: { in: [f.a.tenantId, f.b.tenantId] } } });
        await db().appConfig.deleteMany({ where: { tenantId: f.a.tenantId, key: "branchCode" } });
      }
    });

    it("shows the source only where that branch has run a manual trip, and keeps it through reallocation and completion", async () => {
      const { saveTripSheet, completeTripSheet, getCompletedTripSheets } = await import("@/lib/trip-data");
      const { GET } = await import("@/app/api/trip-sheet/route");
      const { GET: dashboard } = await import("@/app/api/dashboard/route");
      const { POST: reallocate } = await import("@/app/api/trip-sheet/reallocate/route");
      const flag = async (fx: typeof f.a) => {
        useSession(adminSession(fx));
        const list = (await (await GET(req("/api/trip-sheet"))).json()).hasManualTrips;
        const dash = (await (await dashboard(req("/api/dashboard"))).json()).hasManualTrips;
        expect(dash).toBe(list);
        return list;
      };

      const relief = await db().driver.create({ data: { name: "Source Relief", tenantId: f.a.tenantId } });
      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "",
        uploadedBy: "test",
        sourceFilename: "SX-261125-07",
        stops: [1, 2].map((n) => ({
          stopNumber: n,
          invoiceNumber: `INV-SRC${n}`,
          customerName: "Source Co",
          address: "1 Source Rd",
          nop: 1,
          status: "PENDING" as const,
        })),
      });
      expect(trip.source).toBe("EXCEL");
      try {
        expect(await flag(f.a)).toBe(false);
        expect(await flag(f.b)).toBe(false);

        // Session 7 creates these; here the row is marked by hand.
        await db().tripSheet.update({ where: { id: trip.id }, data: { source: "MANUAL" } });
        expect(await flag(f.a)).toBe(true);
        expect(await flag(f.b)).toBe(false);

        // The run continued by another driver is still a manual trip.
        useSession(adminSession(f.a));
        const moved = await reallocate(
          req("/api/trip-sheet/reallocate", {
            method: "POST",
            body: { tripSheetId: trip.id, stopIds: [trip.stops[1].id], toDriverId: relief.id },
          })
        );
        expect(moved.status).toBe(200);
        const continued = await db().tripSheet.findFirstOrThrow({ where: { driverId: relief.id } });
        expect(continued.source).toBe("MANUAL");
        expect(continued.sourceFilename).toBe("SX-261125-07");

        // Completion freezes the source into the archive, and the flag stays on
        // once no live manual trip is left.
        await db().stop.updateMany({ where: { tripSheetId: trip.id }, data: { status: "SIGNED", signedAt: new Date() } });
        expect((await completeTripSheet(f.a.tenantId, trip.id, "Admin A")).success).toBe(true);
        await db().tripSheet.update({ where: { id: continued.id }, data: { source: "EXCEL" } });
        const archived = (await getCompletedTripSheets(f.a.tenantId)).find((c) => c.tripSheetId === trip.id);
        expect(archived?.source).toBe("MANUAL");
        expect(await flag(f.a)).toBe(true);
        expect(await flag(f.b)).toBe(false);
      } finally {
        await db().completedTripSheet.deleteMany({ where: { tripSheetId: trip.id } });
        await db().stop.deleteMany({ where: { tripSheet: { driverId: relief.id } } });
        await db().tripSheet.deleteMany({ where: { OR: [{ id: trip.id }, { driverId: relief.id }] } });
        await db().reallocatedStop.deleteMany({ where: { fromTripSheetId: trip.id } });
        await db().driver.delete({ where: { id: relief.id } });
      }
    });

    it("deleting an admin takes their courier companies and trip counters with it", async () => {
      const { POST, DELETE } = await import("@/app/api/admin/users/route");
      useSession(superAdminSession(f));
      const created = await (
        await POST(
          req("/api/admin/users", {
            method: "POST",
            body: { name: "Admin cc1", email: "admin-cc1@example.test", username: "office.cc1", password: "office-cc1-pass1" },
          })
        )
      ).json();
      const tenantId = created.scope.tenantId as string;
      const admin = await db().admin.findUniqueOrThrow({ where: { email: "admin-cc1@example.test" } });
      await db().courierCompany.create({ data: { tenantId, name: "Dawn Wing", nameKey: "dawn wing" } });
      await db().tripNumberCounter.create({ data: { tenantId, day: "261125", value: 3 } });

      expect((await DELETE(req("/api/admin/users", { method: "DELETE", body: { id: admin.id } }))).status).toBe(200);
      expect(await db().courierCompany.count({ where: { tenantId } })).toBe(0);
      expect(await db().tripNumberCounter.count({ where: { tenantId } })).toBe(0);
      expect(await db().tenant.count({ where: { id: tenantId } })).toBe(0);
    });
  });

  // ── Manual trips (drafts) ────────────────────────────────────────────
  //
  // A draft is a branch's own, holds its invoices against the branch's other
  // drafts and the picker, and deploys through the same gates as a sheet.
  // Both scopes use the same invoice numbers, so only scoping can tell them apart.
  describe("manual trips (drafts)", () => {
    const createDraft = async (fx: typeof f.a) => {
      const { POST } = await import("@/app/api/trip-drafts/route");
      useSession(adminSession(fx));
      const res = await POST(req("/api/trip-drafts", { method: "POST" }));
      expect(res.status).toBe(201);
      return (await res.json()).draft as { id: string; tripNumber: string; updatedAt: string };
    };
    const putDraft = async (fx: typeof f.a, id: string, body: Record<string, unknown>) => {
      const { PUT } = await import("@/app/api/trip-drafts/[id]/route");
      useSession(adminSession(fx));
      return PUT(req(`/api/trip-drafts/${id}`, { method: "PUT", body }), params({ id }));
    };
    const vehicleIn = (fx: typeof f.a, registration: string) =>
      db().vehicle.create({
        data: { registration, registrationKey: registration.replace(/[^A-Z0-9]/gi, "").toUpperCase(), tenantId: fx.tenantId },
        select: { id: true, registration: true },
      });
    const stopsWith = (...invoiceNos: string[]) => [
      {
        customerName: "Acme Trading",
        deliveries: invoiceNos.map((n) => ({ invoiceNo: n, pdfFilename: `${n}.pdf`, nop: 2 })),
      },
    ];

    /** Scope A's invoice folder over Graph, holding these PDFs. */
    const withInvoiceFolderA = async <T>(files: string[], run: () => Promise<T>): Promise<T> => {
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        // A signed copy looked up by name: none filed (Graph answers 404).
        if ((init?.method ?? "GET") === "GET" && u.includes("/items/invoice-folder-A:/signed/")) {
          graphCalls.push({ url: u, token: null });
          return new Response(JSON.stringify({ error: { code: "itemNotFound" } }), { status: 404, headers: { "Content-Type": "application/json" } });
        }
        if ((init?.method ?? "GET") === "GET" && u.includes("/items/invoice-folder-A/children")) {
          graphCalls.push({ url: u, token: null });
          return new Response(
            JSON.stringify({
              value: files.map((name) => ({ id: `item-${name}`, name, size: 900, file: {}, lastModifiedDateTime: "2026-11-30T08:00:00Z" })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return original(url, init);
      });
      try {
        return await run();
      } finally {
        fetchMock.mockImplementation(original);
      }
    };

    it("a draft is its own scope's: listed, read, saved, previewed, deployed and deleted only there", async () => {
      const { GET: list } = await import("@/app/api/trip-drafts/route");
      const { GET, DELETE } = await import("@/app/api/trip-drafts/[id]/route");
      const { POST: preview } = await import("@/app/api/trip-drafts/[id]/preview/route");
      const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");

      const draft = await createDraft(f.a);
      expect(draft.tripNumber).toMatch(/^SX-\d{6}-\d{2}$/);

      useSession(adminSession(f.b));
      expect((await (await list(req("/api/trip-drafts"))).json()).drafts).toEqual([]);
      const id = params({ id: draft.id });
      expect((await GET(req(`/api/trip-drafts/${draft.id}`), id)).status).toBe(404);
      expect((await putDraft(f.b, draft.id, { tripDate: "2026-12-01", stops: [], basedOn: draft.updatedAt })).status).toBe(404);
      useSession(adminSession(f.b));
      expect((await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), id)).status).toBe(404);
      expect((await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: {} }), id)).status).toBe(404);
      expect((await DELETE(req(`/api/trip-drafts/${draft.id}`, { method: "DELETE" }), id)).status).toBe(404);

      // Still A's, untouched.
      useSession(adminSession(f.a));
      const mine = await (await list(req("/api/trip-drafts"))).json();
      expect(mine.drafts.map((d: { id: string }) => d.id)).toEqual([draft.id]);
      expect((await DELETE(req(`/api/trip-drafts/${draft.id}`, { method: "DELETE" }), id)).status).toBe(200);
    });

    it("another scope's driver or vehicle cannot be chosen", async () => {
      const draft = await createDraft(f.a);
      const bVehicle = await vehicleIn(f.b, "CA 900-001");
      try {
        const driver = await putDraft(f.a, draft.id, { tripDate: "2026-12-01", driverId: f.b.driver.id, stops: [], basedOn: draft.updatedAt });
        expect(driver.status).toBe(404);
        const vehicle = await putDraft(f.a, draft.id, { tripDate: "2026-12-01", vehicleId: bVehicle.id, stops: [], basedOn: draft.updatedAt });
        expect(vehicle.status).toBe(404);
        expect(await db().tripDraft.findUnique({ where: { id: draft.id }, select: { driverId: true, vehicleId: true } })).toEqual({
          driverId: null,
          vehicleId: null,
        });
      } finally {
        await db().tripDraft.delete({ where: { id: draft.id } });
        await db().vehicle.delete({ where: { id: bVehicle.id } });
      }
    });

    it("holds its invoices against the branch's other drafts — never against another branch", async () => {
      const { readInvoiceAllocations } = await import("@/lib/invoice-allocation");
      const first = await createDraft(f.a);
      const second = await createDraft(f.a);
      const inB = await createDraft(f.b);
      try {
        expect((await putDraft(f.a, first.id, { tripDate: "2026-12-01", stops: stopsWith("IV-8801"), basedOn: first.updatedAt })).status).toBe(200);

        // A's other draft cannot take it…
        const taken = await putDraft(f.a, second.id, { tripDate: "2026-12-01", stops: stopsWith("IV-8801"), basedOn: second.updatedAt });
        expect(taken.status).toBe(409);
        expect((await taken.json()).code).toBe("INVOICE_NOT_AVAILABLE");

        // …B's can: the same number in another branch is another invoice.
        expect((await putDraft(f.b, inB.id, { tripDate: "2026-12-01", stops: stopsWith("IV-8801"), basedOn: inB.updatedAt })).status).toBe(200);

        const forA = await readInvoiceAllocations(f.a.tenantId, ["8801"]);
        expect(forA.get("8801")).toMatchObject({ state: "ON_DRAFT", draft: { id: first.id } });
        // The draft being edited does not hold its own invoices against itself.
        expect((await readInvoiceAllocations(f.a.tenantId, ["8801"], { exceptDraftId: first.id })).get("8801")?.state).toBe("AVAILABLE");
        const forB = await readInvoiceAllocations(f.b.tenantId, ["8801"]);
        expect(forB.get("8801")).toMatchObject({ state: "ON_DRAFT", draft: { id: inB.id } });
        expect(JSON.stringify(forB.get("8801"))).not.toContain(first.id);

        // Deleting the draft releases it.
        const { DELETE } = await import("@/app/api/trip-drafts/[id]/route");
        useSession(adminSession(f.a));
        await DELETE(req(`/api/trip-drafts/${first.id}`, { method: "DELETE" }), params({ id: first.id }));
        expect((await readInvoiceAllocations(f.a.tenantId, ["8801"])).get("8801")?.state).toBe("AVAILABLE");
      } finally {
        await db().tripDraft.deleteMany({ where: { id: { in: [first.id, second.id, inB.id] } } });
      }
    });

    it("a stale save is refused with the draft as it is now", async () => {
      const draft = await createDraft(f.a);
      try {
        const saved = await putDraft(f.a, draft.id, { tripDate: "2026-12-02", stops: [], basedOn: draft.updatedAt });
        expect(saved.status).toBe(200);
        const stale = await putDraft(f.a, draft.id, { tripDate: "2026-12-03", stops: [], basedOn: draft.updatedAt });
        expect(stale.status).toBe(409);
        const body = await stale.json();
        expect(body.code).toBe("DRAFT_CHANGED");
        expect(body.draft.tripDate).toBe("2026-12-02");
      } finally {
        await db().tripDraft.delete({ where: { id: draft.id } });
      }
    });

    it("deploys through the sheet's gates as a MANUAL trip under its SX number, with the chosen vehicle", async () => {
      const { POST: preview } = await import("@/app/api/trip-drafts/[id]/preview/route");
      const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");
      const vehicle = await vehicleIn(f.a, "CA 800-123");
      const draft = await createDraft(f.a);
      const id = params({ id: draft.id });
      let tripId: string | null = null;
      try {
        // Not ready: no driver or vehicle.
        await putDraft(f.a, draft.id, { tripDate: "2026-12-01", stops: stopsWith("IV-8811", "IV-8812"), basedOn: draft.updatedAt });
        useSession(adminSession(f.a));
        // Deploying needs the version that was previewed.
        expect((await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: {} }), id)).status).toBe(400);
        const incomplete = await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: (await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).updatedAt.toISOString() } }), id);
        expect(incomplete.status).toBe(400);
        expect((await incomplete.json()).code).toBe("DRAFT_INCOMPLETE");

        const current = await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } });
        expect(
          (
            await putDraft(f.a, draft.id, {
              tripDate: "2026-12-01",
              driverId: f.a.driver.id,
              vehicleId: vehicle.id,
              stops: stopsWith("IV-8811", "IV-8812"),
              basedOn: current.updatedAt.toISOString(),
            })
          ).status
        ).toBe(200);

        // No PDF for IV-8812: the missing-invoice gate, exactly as for a sheet.
        await withInvoiceFolderA(["IV-8811.pdf"], async () => {
          useSession(adminSession(f.a));
          const res = await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: (await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).updatedAt.toISOString() } }), id);
          expect(res.status).toBe(409);
          expect((await res.json()).code).toBe("MISSING_INVOICES");
        });
        // Refused: the draft stays, its claim released.
        expect((await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).deployClaimedAt).toBeNull();

        await withInvoiceFolderA(["IV-8811.pdf", "IV-8812.pdf"], async () => {
          useSession(adminSession(f.a));
          const shown = await (await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), id)).json();
          expect(shown.manual).toMatchObject({ draftId: draft.id, tripNumber: draft.tripNumber, registration: "CA 800-123", courierBlocked: [] });
          expect(shown.preview.driverResults).toHaveLength(1);
          expect(shown.preview.driverResults[0]).toMatchObject({ driverId: f.a.driver.id, regNo: "CA 800-123" });
          expect(shown.preview.missingInvoices).toEqual([]);
          expect(shown.manual.version).toBe((await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).updatedAt.toISOString());

          // A version other than the one previewed (a colleague's edit since) is refused, nothing written.
          const stale = await deploy(
            req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: new Date(0).toISOString() } }),
            id
          );
          expect(stale.status).toBe(409);
          expect((await stale.json()).code).toBe("DRAFT_CHANGED");
          expect(await db().tripSheet.count({ where: { sourceFilename: draft.tripNumber } })).toBe(0);
          expect((await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).deployClaimedAt).toBeNull();

          const res = await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: shown.manual.version } }), id);
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ deployed: true, tripSheets: 1, totalStops: 2 });
        });

        const trip = await db().tripSheet.findFirstOrThrow({
          where: { tenantId: f.a.tenantId, sourceFilename: draft.tripNumber },
          include: { stops: { orderBy: { stopNumber: "asc" } } },
        });
        tripId = trip.id;
        expect(trip).toMatchObject({ source: "MANUAL", vehicleId: vehicle.id, regNo: "CA 800-123", driverId: f.a.driver.id });
        expect(trip.stops.map((s) => [s.stopNumber, s.invoiceNumber, s.customerName, s.nop])).toEqual([
          [1, "IV-8811", "Acme Trading", 2],
          [2, "IV-8812", "Acme Trading", 2],
        ]);
        // The draft is gone; deploying it again finds nothing.
        expect(await db().tripDraft.count({ where: { id: draft.id } })).toBe(0);
        useSession(adminSession(f.a));
        expect((await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: {} }), id)).status).toBe(404);
        // Scope B saw nothing of it.
        expect(await db().tripSheet.count({ where: { tenantId: f.b.tenantId, sourceFilename: draft.tripNumber } })).toBe(0);
      } finally {
        if (tripId) {
          await db().stop.deleteMany({ where: { tripSheetId: tripId } });
          await db().tripSheet.delete({ where: { id: tripId } });
        }
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
        await db().vehicle.delete({ where: { id: vehicle.id } });
      }
    });

    it("the Excel preview warns about an invoice on a draft — the uploader's own branch only, never on the draft's own preview", async () => {
      const { POST: upload } = await import("@/app/api/trip-sheet/route");
      const { POST: preview } = await import("@/app/api/trip-drafts/[id]/preview/route");
      const vehicle = await vehicleIn(f.a, "CA 600-777");
      const draft = await createDraft(f.a);
      try {
        expect(
          (
            await putDraft(f.a, draft.id, {
              tripDate: "2026-12-01",
              driverId: f.a.driver.id,
              vehicleId: vehicle.id,
              stops: stopsWith("INV-8821"),
              basedOn: draft.updatedAt,
            })
          ).status
        ).toBe(200);

        const sheet = (driverName: string) => {
          const form = new FormData();
          form.append("file", tripSheetCsv(driverName, "INV-8821"));
          return form;
        };

        useSession(adminSession(f.a));
        const forA = await (await upload(formReq("/api/trip-sheet", sheet(f.a.driver.name)))).json();
        expect(forA.preview.onDraft).toEqual([{ invoiceNumber: "INV-8821", tripNumber: draft.tripNumber }]);
        // A warning, not a skip: the stop is still in the preview.
        expect(forA.preview.driverResults[0].stops.map((s: { invoiceNumber: string }) => s.invoiceNumber)).toContain("INV-8821");

        // B's sheet with the same number: B has no such draft.
        useSession(adminSession(f.b));
        const forB = await (await upload(formReq("/api/trip-sheet", sheet(f.b.driver.name)))).json();
        expect(forB.preview.onDraft).toBeUndefined();

        // The draft's own preview does not warn about itself.
        useSession(adminSession(f.a));
        const own = await (await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), params({ id: draft.id }))).json();
        expect(own.preview.onDraft).toBeUndefined();
      } finally {
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
        await db().vehicle.delete({ where: { id: vehicle.id } });
      }
    });

    it("a refused driver delete leaves the drafts that chose them as they were", async () => {
      const { deleteDriver } = await import("@/lib/accounts");
      const driver = await db().driver.create({ data: { name: "Has History Driver", tenantId: f.a.tenantId }, select: { id: true } });
      // An archived collection this driver brought back: the delete is refused (HAS_HISTORY).
      const collection = await db().collection.create({
        data: { collectionNo: "COL-H1", type: "CREDIT_RETURN", driverId: driver.id, customerName: "Acme Trading", tenantId: f.a.tenantId },
        select: { id: true },
      });
      const draft = await createDraft(f.a);
      try {
        expect((await putDraft(f.a, draft.id, { tripDate: "2026-12-01", driverId: driver.id, stops: [], basedOn: draft.updatedAt })).status).toBe(200);
        const before = await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id }, select: { driverId: true, updatedAt: true } });

        expect(await deleteDriver(f.a.tenantId, driver.id)).toMatchObject({ success: false, code: "HAS_HISTORY" });
        // Same driver, same version: an open builder is not told the draft changed.
        expect(await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id }, select: { driverId: true, updatedAt: true } })).toEqual(before);
      } finally {
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
        await db().collection.delete({ where: { id: collection.id } });
        await db().driver.deleteMany({ where: { id: driver.id } });
      }
    });

    it("the trip goes to the driver chosen, even when another's name differs only in capitals", async () => {
      const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");
      const chosen = await db().driver.create({ data: { name: "Case Twin", tenantId: f.a.tenantId }, select: { id: true } });
      const twin = await db().driver.create({ data: { name: "case twin", tenantId: f.a.tenantId }, select: { id: true } });
      const vehicle = await vehicleIn(f.a, "CA 500-222");
      const draft = await createDraft(f.a);
      let tripId: string | null = null;
      try {
        expect(
          (
            await putDraft(f.a, draft.id, {
              tripDate: "2026-12-01",
              driverId: chosen.id,
              vehicleId: vehicle.id,
              stops: stopsWith("IV-8831"),
              basedOn: draft.updatedAt,
            })
          ).status
        ).toBe(200);
        await withInvoiceFolderA(["IV-8831.pdf"], async () => {
          useSession(adminSession(f.a));
          const res = await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: (await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id } })).updatedAt.toISOString() } }), params({ id: draft.id }));
          expect(res.status).toBe(200);
        });
        const trip = await db().tripSheet.findFirstOrThrow({
          where: { tenantId: f.a.tenantId, sourceFilename: draft.tripNumber },
          select: { id: true, driverId: true },
        });
        tripId = trip.id;
        expect(trip.driverId).toBe(chosen.id);
      } finally {
        if (tripId) {
          await db().stop.deleteMany({ where: { tripSheetId: tripId } });
          await db().tripSheet.delete({ where: { id: tripId } });
        }
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
        await db().vehicle.delete({ where: { id: vehicle.id } });
        await db().driver.deleteMany({ where: { id: { in: [chosen.id, twin.id] } } });
      }
    });

    it("a new invoice-number pattern moves a draft's hold with it — in that scope only", async () => {
      const { renormalizeInvoiceNumbers } = await import("@/lib/trip-data");
      const { compileInvoiceNoPattern, normalizeInvoiceNo } = await import("@/lib/invoice-number");
      const { readInvoiceAllocations } = await import("@/lib/invoice-allocation");
      const mine = await createDraft(f.a);
      const theirs = await createDraft(f.b);
      try {
        // A branch printing "IV-<branch>-<number>": the pattern reads the number after the branch.
        const body = { tripDate: "2026-12-01", stops: stopsWith("IV-12-8841") };
        const builtIn = normalizeInvoiceNo("IV-12-8841", null);
        expect(builtIn).not.toBe("8841");
        expect((await putDraft(f.a, mine.id, { ...body, basedOn: mine.updatedAt })).status).toBe(200);
        expect((await putDraft(f.b, theirs.id, { ...body, basedOn: theirs.updatedAt })).status).toBe(200);
        const keyOf = async (draftId: string) =>
          (await db().tripDraftDelivery.findFirstOrThrow({ where: { draftId } })).invoiceNoNormalized;
        expect(await keyOf(mine.id)).toBe(builtIn);

        const compiled = compileInvoiceNoPattern("^IV-\\d+-(?<num>\\d+)$");
        if (!compiled.ok) throw new Error(compiled.error);
        const result = await renormalizeInvoiceNumbers(f.a.tenantId, compiled.pattern);
        expect(result).toMatchObject({ draftDeliveries: 1, draftConflicts: 0 });

        // Held under the number the pattern now gives — what the picker and the Excel preview look up.
        expect(await keyOf(mine.id)).toBe("8841");
        expect((await readInvoiceAllocations(f.a.tenantId, ["8841"])).get("8841")).toMatchObject({
          state: "ON_DRAFT",
          draft: { id: mine.id },
        });
        // B's pattern did not change, and neither did its draft.
        expect(await keyOf(theirs.id)).toBe(builtIn);
      } finally {
        await db().tripDraft.deleteMany({ where: { id: { in: [mine.id, theirs.id] } } });
        // Scope A's other live rows back under the built-in rule, for the tests after this one.
        await renormalizeInvoiceNumbers(f.a.tenantId, null);
      }
    });

    it("deleting a driver or vehicle a draft chose clears it from the draft", async () => {
      const { deleteDriver } = await import("@/lib/accounts");
      const { deleteVehicle } = await import("@/lib/vehicles");
      const driver = await db().driver.create({ data: { name: "Draft Only Driver", tenantId: f.a.tenantId }, select: { id: true } });
      const vehicle = await vehicleIn(f.a, "CA 700-555");
      const draft = await createDraft(f.a);
      try {
        expect(
          (await putDraft(f.a, draft.id, { tripDate: "2026-12-01", driverId: driver.id, vehicleId: vehicle.id, stops: [], basedOn: draft.updatedAt })).status
        ).toBe(200);
        expect((await deleteDriver(f.a.tenantId, driver.id)).success).toBe(true);
        expect((await deleteVehicle(f.a.tenantId, vehicle.id)).success).toBe(true);
        expect(await db().tripDraft.findUniqueOrThrow({ where: { id: draft.id }, select: { driverId: true, vehicleId: true } })).toEqual({
          driverId: null,
          vehicleId: null,
        });
      } finally {
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
        await db().driver.deleteMany({ where: { id: driver.id } });
        await db().vehicle.deleteMany({ where: { id: vehicle.id } });
      }
    });
    describe("collections on a draft (session 8)", () => {
      /** A registered invoice in `fx`'s scope with read lines. */
      const invoiceWithLines = (fx: typeof f.a, invoiceNo: string, linesStatus: string, lines: { code: string; description: string; qty: number }[]) =>
        db().invoice.create({
          data: {
            tenantId: fx.tenantId,
            invoiceNo,
            invoiceNoNormalized: invoiceNo.replace(/\D/g, ""),
            pdfFilename: `${invoiceNo}.pdf`,
            customerName: "Acme Trading",
            linesStatus,
            linesSource: "TEXT",
            lines: {
              create: lines.map((l, i) => ({ lineNo: i + 1, itemCode: l.code, description: l.description, qty: l.qty })),
            },
          },
          select: { id: true },
        });
      const collectionAgainst = (invoiceNo: string, qty: number, over: Record<string, unknown> = {}) => ({
        collectionNo: null,
        invoiceNo,
        kind: "CREDIT_RETURN",
        reason: "Damaged",
        reasonNote: "box crushed",
        notes: "",
        nop: 1,
        lines: [{ itemCode: "INV-24", shortName: null, description: "Pure sine inverter 24V", qty, uom: "EACH" }],
        ...over,
      });
      const custom = (description: string, over: Record<string, unknown> = {}) => ({
        collectionNo: null,
        invoiceNo: null,
        kind: "EQUIPMENT_OR_CRATES",
        notes: "",
        nop: 0,
        lines: [{ itemCode: null, description, qty: 4 }],
        ...over,
      });
      const collectionStop = (...collections: unknown[]) => ({ customerName: "Acme Trading", deliveries: [], collections });
      const versionOf = async (id: string) => (await db().tripDraft.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString();

      it("books against the branch's own invoice and bookings only; numbers are the trip's and never reused", async () => {
        const { GET: collectable } = await import("@/app/api/trip-drafts/[id]/collectable/route");
        const lines = [{ code: "INV-24", description: "Pure sine inverter 24V", qty: 5 }];
        const invA = await invoiceWithLines(f.a, "IV-8851", "OK", lines);
        const invB = await invoiceWithLines(f.b, "IV-8851", "OK", lines);
        const first = await createDraft(f.a);
        const second = await createDraft(f.a);
        const inB = await createDraft(f.b);
        try {
          const saved = await putDraft(f.a, first.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8851", 3))], basedOn: first.updatedAt });
          expect(saved.status).toBe(200);
          const view = (await saved.json()).draft;
          // A save answers without the proof lookup (the builder keeps what it shows)…
          expect(view.stops[0].collections[0]).toMatchObject({
            collectionNo: `${first.tripNumber}-C1`,
            recordId: invA.id,
            linesStatus: "OK",
            proofOfDelivery: null,
          });
          // …loading the draft looks it up: never signed for, no signed copy filed.
          await withInvoiceFolderA([], async () => {
            const { GET } = await import("@/app/api/trip-drafts/[id]/route");
            useSession(adminSession(f.a));
            const loaded = await (await GET(req(`/api/trip-drafts/${first.id}`), params({ id: first.id }))).json();
            expect(loaded.draft.stops[0].collections[0].proofOfDelivery).toBe(false);
          });

          // A's other draft: only 2 of the 5 are left.
          const over = await putDraft(f.a, second.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8851", 3))], basedOn: second.updatedAt });
          expect(over.status).toBe(409);
          expect((await over.json()).code).toBe("OVER_COLLECTED");
          useSession(adminSession(f.a));
          const left = await (await collectable(req(`/api/trip-drafts/${second.id}/collectable?invoice=${invA.id}`), params({ id: second.id }))).json();
          expect(left.invoice.lines).toEqual([expect.objectContaining({ qty: 5, booked: 3, available: 2 })]);

          // B's invoice of the same number is another invoice: all 5 are B's to book.
          expect((await putDraft(f.b, inB.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8851", 5))], basedOn: inB.updatedAt })).status).toBe(200);
          useSession(adminSession(f.b));
          // Neither A's draft nor A's invoice can be read through B's session — and B's numbers do not move A's.
          expect((await collectable(req(`/api/trip-drafts/${first.id}/collectable?invoice=${invB.id}`), params({ id: first.id }))).status).toBe(404);
          expect((await collectable(req(`/api/trip-drafts/${inB.id}/collectable?invoice=${invA.id}`), params({ id: inB.id }))).status).toBe(404);
          useSession(adminSession(f.a));
          const again = await (await collectable(req(`/api/trip-drafts/${second.id}/collectable?invoice=${invA.id}`), params({ id: second.id }))).json();
          expect(again.invoice.lines[0]).toMatchObject({ booked: 3, available: 2 });

          // Numbers: C1 kept on a re-save; a new one is C2; after C1 goes, the next is C3 — never C1 again.
          const keep = await putDraft(f.a, first.id, {
            tripDate: "2026-12-01",
            stops: [collectionStop({ ...collectionAgainst("IV-8851", 3), collectionNo: `${first.tripNumber}-C1` }, custom("Crates"))],
            basedOn: await versionOf(first.id),
          });
          expect((await keep.json()).draft.stops[0].collections.map((c: { collectionNo: string }) => c.collectionNo)).toEqual([
            `${first.tripNumber}-C1`,
            `${first.tripNumber}-C2`,
          ]);
          const swap = await putDraft(f.a, first.id, {
            tripDate: "2026-12-01",
            stops: [collectionStop({ ...custom("Crates"), collectionNo: `${first.tripNumber}-C2` }, custom("Pallets"))],
            basedOn: await versionOf(first.id),
          });
          expect((await swap.json()).draft.stops[0].collections.map((c: { collectionNo: string }) => c.collectionNo)).toEqual([
            `${first.tripNumber}-C2`,
            `${first.tripNumber}-C3`,
          ]);
          // A number from another draft is not this draft's to keep.
          const foreign = await putDraft(f.a, second.id, {
            tripDate: "2026-12-01",
            stops: [collectionStop({ ...custom("Crates"), collectionNo: `${first.tripNumber}-C3` })],
            basedOn: await versionOf(second.id),
          });
          expect((await foreign.json()).draft.stops[0].collections[0].collectionNo).toBe(`${second.tripNumber}-C1`);
        } finally {
          await db().tripDraft.deleteMany({ where: { id: { in: [first.id, second.id, inB.id] } } });
          await db().invoice.deleteMany({ where: { id: { in: [invA.id, invB.id] } } });
        }
      });

      it("deploys as a DATA collection with its lines — after the invoice's lines are checked", async () => {
        const { POST: preview } = await import("@/app/api/trip-drafts/[id]/preview/route");
        const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");
        const inv = await invoiceWithLines(f.a, "IV-8852", "NEEDS_REVIEW", [{ code: "INV-24", description: "Pure sine inverter 24V", qty: 4 }]);
        const vehicle = await vehicleIn(f.a, "CA 400-852");
        const draft = await createDraft(f.a);
        const id = params({ id: draft.id });
        let tripId: string | null = null;
        try {
          expect(
            (
              await putDraft(f.a, draft.id, {
                tripDate: "2026-12-01",
                driverId: f.a.driver.id,
                vehicleId: vehicle.id,
                stops: [
                  { customerName: "Acme Trading", deliveries: [{ invoiceNo: "IV-8862", pdfFilename: "IV-8862.pdf", nop: 1 }], collections: [] },
                  // A collection-only stop for the same customer rides on the delivery's stop.
                  collectionStop(collectionAgainst("IV-8852", 2, { nop: 3 })),
                  { customerName: "Beta Stores", deliveries: [], collections: [custom("Crates")] },
                ],
                basedOn: draft.updatedAt,
              })
            ).status
          ).toBe(200);

          await withInvoiceFolderA(["IV-8862.pdf", "IV-8852.pdf"], async () => {
            useSession(adminSession(f.a));
            // The invoice's lines need review: no preview, no deploy.
            const held = await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), id);
            expect(held.status).toBe(409);
            expect((await held.json()).code).toBe("INVOICE_NEEDS_REVIEW");
          });

          await db().invoice.update({ where: { id: inv.id }, data: { linesStatus: "OK" } });
          await withInvoiceFolderA(["IV-8862.pdf", "IV-8852.pdf"], async () => {
            useSession(adminSession(f.a));
            const shown = await (await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), id)).json();
            expect(shown.manual.unprovenInvoices).toEqual(["IV-8852"]);
            expect(shown.preview).toMatchObject({ totalCollections: 2, dataCollections: 2, unmatchedCollections: 0 });
            expect(shown.preview.driverResults[0].stops).toHaveLength(2);
            const res = await deploy(req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: shown.manual.version } }), id);
            expect(res.status).toBe(200);
          });

          const trip = await db().tripSheet.findFirstOrThrow({
            where: { tenantId: f.a.tenantId, sourceFilename: draft.tripNumber },
            include: { stops: { orderBy: { stopNumber: "asc" } } },
          });
          tripId = trip.id;
          const collections = await db().collection.findMany({
            where: { tripSheetId: trip.id },
            orderBy: { collectionNo: "asc" },
            include: { lines: { orderBy: { lineNo: "asc" } } },
          });
          expect(collections.map((c) => [c.collectionNo, c.collectionSource, c.sheetStatus, c.tenantId])).toEqual([
            [`${draft.tripNumber}-C1`, "DATA", "READY", f.a.tenantId],
            [`${draft.tripNumber}-C2`, "DATA", "READY", f.a.tenantId],
          ]);
          const [cr, crates] = collections;
          expect(cr).toMatchObject({
            type: "CREDIT_RETURN",
            originalInvoiceNo: "IV-8852",
            invoiceId: inv.id,
            expectedQty: 3,
            sourceFilePath: null,
            stopId: trip.stops[0].id,
            customerName: "Acme Trading",
          });
          expect(cr.lines.map((l) => [l.itemCode, l.description, l.qtyListed, l.reasonCode, l.type])).toEqual([
            ["INV-24", "Pure sine inverter 24V", 2, "Damaged — box crushed", "CREDIT_RETURN"],
          ]);
          expect(crates).toMatchObject({ type: "NON_CREDIT_UPLIFT", upliftSubtype: "EQUIPMENT_OR_CRATES", stopId: trip.stops[1].id });
          expect(crates.lines.map((l) => [l.description, l.qtyListed, l.type])).toEqual([["Crates", 4, "NON_CREDIT_UPLIFT"]]);

          // Now on a live run, they count against the invoice for everyone else in A.
          const { readInvoiceBookings } = await import("@/lib/draft-collections");
          expect((await readInvoiceBookings(f.a.tenantId, ["8852"])).get("8852")).toEqual([
            { itemCode: "INV-24", shortName: null, description: "Pure sine inverter 24V", qty: 2 },
          ]);
          expect((await readInvoiceBookings(f.b.tenantId, ["8852"])).get("8852")).toEqual([]);

          // A DATA collection is never given an office sheet.
          const { POST: sheet } = await import("@/app/api/collections/[id]/sheet/route");
          useSession(adminSession(f.a));
          const form = new FormData();
          form.append("file", pdfFile("sheet.pdf"));
          const attach = await sheet(formReq(`/api/collections/${cr.id}/sheet`, form), params({ id: cr.id }));
          expect(attach.status).toBe(409);
          expect((await attach.json()).code).toBe("DATA_COLLECTION");
        } finally {
          if (tripId) {
            await db().collection.deleteMany({ where: { tripSheetId: tripId } });
            await db().stop.deleteMany({ where: { tripSheetId: tripId } });
            await db().tripSheet.delete({ where: { id: tripId } });
          }
          await db().tripDraft.deleteMany({ where: { id: draft.id } });
          await db().invoice.deleteMany({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: { in: ["8852", "8862"] } } });
          await db().vehicle.delete({ where: { id: vehicle.id } });
        }
      });
      it("two drafts booking an invoice's last units at once: one gets them, the other is refused", async () => {
        const inv = await invoiceWithLines(f.a, "IV-8853", "OK", [{ code: "INV-24", description: "Pure sine inverter 24V", qty: 5 }]);
        const one = await createDraft(f.a);
        const two = await createDraft(f.a);
        try {
          const [x, y] = await Promise.all([
            putDraft(f.a, one.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8853", 3))], basedOn: one.updatedAt }),
            putDraft(f.a, two.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8853", 3))], basedOn: two.updatedAt }),
          ]);
          expect([x.status, y.status].sort()).toEqual([200, 409]);
          const refused = x.status === 409 ? x : y;
          expect((await refused.json()).code).toBe("OVER_COLLECTED");
          const { readInvoiceBookings } = await import("@/lib/draft-collections");
          const booked = (await readInvoiceBookings(f.a.tenantId, ["8853"])).get("8853")!;
          expect(booked.reduce((n, b) => n + b.qty, 0)).toBe(3);
        } finally {
          await db().tripDraft.deleteMany({ where: { id: { in: [one.id, two.id] } } });
          await db().invoice.delete({ where: { id: inv.id } });
        }
      });

      it("a credit return recorded COLLECTED without line counts still counts what its lines listed", async () => {
        const { readInvoiceBookings } = await import("@/lib/draft-collections");
        const collection = await db().collection.create({
          data: {
            tenantId: f.a.tenantId,
            collectionNo: "COL-8854",
            type: "CREDIT_RETURN",
            status: "COLLECTED",
            originalInvoiceNo: "IV-8854",
            invoiceNoNormalized: "8854",
            customerName: "Acme Trading",
            lines: { create: [{ lineNo: 1, itemCode: "INV-24", description: "Pure sine inverter 24V", qtyListed: 5 }] },
          },
          select: { id: true },
        });
        try {
          expect((await readInvoiceBookings(f.a.tenantId, ["8854"])).get("8854")).toEqual([
            { itemCode: "INV-24", shortName: null, description: "Pure sine inverter 24V", qty: 5 },
          ]);
          // Another branch's invoice of that number is untouched by it.
          expect((await readInvoiceBookings(f.b.tenantId, ["8854"])).get("8854")).toEqual([]);
        } finally {
          await db().collection.delete({ where: { id: collection.id } });
        }
      });

      it("a builder from before collections cannot wipe a draft's collections", async () => {
        const draft = await createDraft(f.a);
        try {
          expect((await putDraft(f.a, draft.id, { tripDate: "2026-12-01", stops: [collectionStop(custom("Crates"))], basedOn: draft.updatedAt })).status).toBe(200);
          const old = await putDraft(f.a, draft.id, {
            tripDate: "2026-12-01",
            stops: [{ customerName: "Acme Trading", deliveries: [] }],
            basedOn: await versionOf(draft.id),
          });
          expect(old.status).toBe(409);
          expect((await old.json()).code).toBe("BUILDER_OUTDATED");
          expect(await db().tripDraftCollection.count({ where: { draftId: draft.id } })).toBe(1);
        } finally {
          await db().tripDraft.deleteMany({ where: { id: draft.id } });
        }
      });

      it("skipping a delivery on the preview keeps the collections on its stop", async () => {
        const { POST: preview } = await import("@/app/api/trip-drafts/[id]/preview/route");
        const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");
        const inv = await invoiceWithLines(f.a, "IV-8855", "OK", [{ code: "INV-24", description: "Pure sine inverter 24V", qty: 4 }]);
        const vehicle = await vehicleIn(f.a, "CA 400-855");
        const draft = await createDraft(f.a);
        const id = params({ id: draft.id });
        let tripId: string | null = null;
        try {
          expect(
            (
              await putDraft(f.a, draft.id, {
                tripDate: "2026-12-01",
                driverId: f.a.driver.id,
                vehicleId: vehicle.id,
                stops: [
                  {
                    customerName: "Acme Trading",
                    deliveries: [{ invoiceNo: "IV-8865", pdfFilename: "IV-8865.pdf", nop: 1 }],
                    collections: [collectionAgainst("IV-8855", 2)],
                  },
                ],
                basedOn: draft.updatedAt,
              })
            ).status
          ).toBe(200);
          await withInvoiceFolderA(["IV-8865.pdf", "IV-8855.pdf"], async () => {
            useSession(adminSession(f.a));
            const shown = await (await preview(req(`/api/trip-drafts/${draft.id}/preview`, { method: "POST" }), id)).json();
            const res = await deploy(
              req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: shown.manual.version, skipInvoices: ["IV-8865"] } }),
              id
            );
            expect(res.status).toBe(200);
          });
          const trip = await db().tripSheet.findFirstOrThrow({
            where: { tenantId: f.a.tenantId, sourceFilename: draft.tripNumber },
            include: { stops: true, collections: true },
          });
          tripId = trip.id;
          expect(trip.stops.map((s) => [s.invoiceNumber, s.invoiceFile, s.customerName])).toEqual([["", null, "Acme Trading"]]);
          expect(trip.collections.map((c) => [c.collectionNo, c.collectionSource, c.stopId])).toEqual([
            [`${draft.tripNumber}-C1`, "DATA", trip.stops[0].id],
          ]);
        } finally {
          if (tripId) {
            await db().collection.deleteMany({ where: { tripSheetId: tripId } });
            await db().stop.deleteMany({ where: { tripSheetId: tripId } });
            await db().tripSheet.delete({ where: { id: tripId } });
          }
          await db().tripDraft.deleteMany({ where: { id: draft.id } });
          await db().invoice.deleteMany({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: { in: ["8855", "8865"] } } });
          await db().vehicle.delete({ where: { id: vehicle.id } });
        }
      });
      it("a draft left behind by a deploy is neither deployed again nor counted twice", async () => {
        const { POST: deploy } = await import("@/app/api/trip-drafts/[id]/deploy/route");
        const { readInvoiceBookings } = await import("@/lib/draft-collections");
        const inv = await invoiceWithLines(f.a, "IV-8856", "OK", [{ code: "INV-24", description: "Pure sine inverter 24V", qty: 5 }]);
        const draft = await createDraft(f.a);
        // The run this draft already became (its delete failed after the deploy).
        const run = await db().tripSheet.create({
          data: { tenantId: f.a.tenantId, driverId: f.a.driver.id, uploadedBy: "test", sourceFilename: draft.tripNumber, source: "MANUAL", status: "ACTIVE" },
          select: { id: true },
        });
        try {
          expect((await putDraft(f.a, draft.id, { tripDate: "2026-12-01", stops: [collectionStop(collectionAgainst("IV-8856", 2))], basedOn: draft.updatedAt })).status).toBe(200);
          // Its booking is the live run's now — not counted a second time.
          expect((await readInvoiceBookings(f.a.tenantId, ["8856"])).get("8856")).toEqual([]);
          useSession(adminSession(f.a));
          const res = await deploy(
            req(`/api/trip-drafts/${draft.id}/deploy`, { method: "POST", body: { basedOn: await versionOf(draft.id) } }),
            params({ id: draft.id })
          );
          expect(res.status).toBe(409);
          expect((await res.json()).code).toBe("ALREADY_DEPLOYED");
          expect(await db().collection.count({ where: { tenantId: f.a.tenantId, collectionNo: { startsWith: draft.tripNumber } } })).toBe(0);
        } finally {
          await db().tripSheet.delete({ where: { id: run.id } });
          await db().tripDraft.deleteMany({ where: { id: draft.id } });
          await db().invoice.delete({ where: { id: inv.id } });
        }
      });
    });
  });
  // ── The printed trip sheet and the Excel export (session 10) ────────
  //
  // Both read one trip by id — live or completed — so another scope's id
  // must be 404 for both. The acceptance round trip: a manual trip
  // deployed in one scope, exported, and uploaded in another reads back
  // as the same stops, jobs, grouping and order (its DATA lines aside).
  describe("trip sheet print and Excel export (session 10)", () => {
    const exportGet = async (id: string, query: string) => {
      const { GET } = await import("@/app/api/trip-sheet/export/[id]/route");
      return GET(req(`/api/trip-sheet/export/${id}?${query}`), params({ id }));
    };
    const line = (description: string, qty: number) => ({
      lineNo: 1,
      itemCode: "A1",
      shortName: null,
      description,
      qtyListed: qty,
      reasonCode: null,
      type: "CREDIT_RETURN" as const,
    });

    it("another scope's trip is 404 for print and Excel, live or completed; the round trip keeps the stops", async () => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const { parseTripSheet } = await import("@/lib/trip-parser");
      const trip = await saveTripSheet(f.a.tenantId, {
        driverId: f.a.driver.id,
        driverName: f.a.driver.name,
        regNo: "REG-S10",
        uploadedBy: f.a.admin.id,
        sourceFilename: "SX-T1-261210-01",
        source: "MANUAL",
        stops: [
          {
            stopNumber: 1,
            invoiceNumber: "IV-9301",
            customerName: "Acme Trading",
            address: "",
            nop: 2,
            status: "PENDING",
            collections: [
              {
                id: "unused-1",
                collectionNo: "SX-T1-261210-01-C1",
                type: "CREDIT_RETURN",
                collectionSource: "DATA",
                originalInvoiceNo: "IV-9200",
                status: "PENDING",
                expectedQty: 3,
                lines: [line("Widget", 3)],
              },
            ],
          },
          {
            stopNumber: 2,
            invoiceNumber: "",
            customerName: "Beta Stores",
            address: "",
            nop: 0,
            status: "PENDING",
            collections: [
              {
                id: "unused-2",
                collectionNo: "SX-T1-261210-01-C2",
                type: "NON_CREDIT_UPLIFT",
                upliftSubtype: "EQUIPMENT_OR_CRATES",
                collectionSource: "DATA",
                status: "PENDING",
                expectedQty: 6,
                lines: [{ ...line("Empty crates", 6), type: "NON_CREDIT_UPLIFT" as const }],
              },
            ],
          },
          { stopNumber: 3, invoiceNumber: "IV-9302", customerName: "Cape Fittings", address: "", nop: 1, status: "PENDING" },
        ],
      });
      const archived = await db().completedTripSheet.create({
        data: {
          tenantId: f.a.tenantId,
          tripSheetId: "gone-trip",
          driverId: f.a.driver.id,
          driverName: f.a.driver.name,
          regNo: "REG-OLD",
          sourceFilename: "ts-555777-p5.xls",
          uploadedAt: new Date("2026-12-08T06:00:00Z"),
          uploadedBy: f.a.admin.id,
          totalStops: 1,
          signedStops: 1,
          stops: [{ stopNumber: 1, invoiceNumber: "IV-9303", customerName: "Delta Ltd", address: "", nop: 4, signedAt: null, emailStatus: "SENT" }],
          collections: [],
        },
      });

      try {
        // Another scope: not found, live or archived, print or Excel.
        useSession(adminSession(f.b));
        expect((await exportGet(trip.id, "format=json")).status).toBe(404);
        expect((await exportGet(trip.id, "format=xlsx")).status).toBe(404);
        expect((await exportGet(archived.id, "format=json&from=completed")).status).toBe(404);
        expect((await exportGet(archived.id, "format=xlsx&from=completed")).status).toBe(404);
        // A live id is not an archive id, nor the other way round.
        useSession(adminSession(f.a));
        expect((await exportGet(trip.id, "format=json&from=completed")).status).toBe(404);
        expect((await exportGet(archived.id, "format=json")).status).toBe(404);

        // The office's own: the print view's trip, and the archived one as frozen.
        const live = await (await exportGet(trip.id, "format=json")).json();
        expect(live.trip).toMatchObject({ name: "SX-T1-261210-01", manual: true, regNo: "REG-S10", completed: false });
        expect(live.trip.stops.map((s: { stopNumber: number; collections: unknown[] }) => [s.stopNumber, s.collections.length])).toEqual([
          [1, 1],
          [2, 1],
          [3, 0],
        ]);
        const old = await (await exportGet(archived.id, "format=json&from=completed")).json();
        expect(old.trip).toMatchObject({ name: "ts-555777-p5", manual: false, completed: true, regNo: "REG-OLD" });

        // The Excel export downloads, named so the courier import never takes it for a sheet number.
        const res = await exportGet(trip.id, "format=xlsx");
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toContain("spreadsheetml");
        expect(res.headers.get("Content-Disposition")).toContain("Trip%20sheet%20SX-T1-261210-01.xlsx");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const buffer = Buffer.from(await res.arrayBuffer());
        const audit = await db().auditLog.findFirst({
          where: { tenantId: f.a.tenantId, action: "EXPORT", entity: "trip_sheet", entityId: trip.id },
        });
        expect(audit?.details).toContain("SX-T1-261210-01");

        // Uploaded again in another scope (the "test tenant"): same stops,
        // jobs, grouping and order, under that scope's own driver of the
        // same name. Its collections come back as sheet collections.
        const back = await parseTripSheet(f.b.tenantId, buffer, "Trip sheet SX-T1-261210-01.xlsx");
        expect(back.success).toBe(true);
        expect(back.driverResults).toHaveLength(1);
        const [group] = back.driverResults;
        expect(group.driverId).toBe(f.b.driver.id);
        expect(group.regNo).toBe("REG-S10");
        expect(
          group.stops.map((s) => ({
            n: s.stopNumber,
            customer: s.customerName,
            invoice: s.invoiceNumber,
            nop: s.nop,
            collections: (s.collections ?? []).map((c) => [c.collectionNo, c.type, c.upliftSubtype ?? null, c.originalInvoiceNo ?? null, c.expectedQty ?? null]),
          }))
        ).toEqual([
          { n: 1, customer: "Acme Trading", invoice: "IV-9301", nop: 2, collections: [["SX-T1-261210-01-C1", "CREDIT_RETURN", null, "IV-9200", 3]] },
          { n: 2, customer: "Beta Stores", invoice: "", nop: 0, collections: [["SX-T1-261210-01-C2", "NON_CREDIT_UPLIFT", "EQUIPMENT_OR_CRATES", null, 6]] },
          { n: 3, customer: "Cape Fittings", invoice: "IV-9302", nop: 1, collections: [] },
        ]);
        expect(back.dataCollections).toBeUndefined();
      } finally {
        await db().tripSheet.delete({ where: { id: trip.id } });
        await db().completedTripSheet.delete({ where: { id: archived.id } });
        await db().invoice.deleteMany({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: { in: ["9301", "9302", "9200"] } } });
      }
    });
  });

  // ── Editing a live trip (session 9) ─────────────────────────────────
  //
  // Adding invoices, reordering and changing the vehicle after a run went
  // out: another scope's trip is 404 for every edit, an added invoice passes
  // the deploy's own checks in the caller's scope only, and each edit leaves
  // the note the driver's run shows.
  describe("editing a live trip", () => {
    const deploy = async (
      fx: typeof f.a,
      stops: { invoice: string; customer: string; signed?: boolean }[],
      sourceFilename = "live-edit.csv"
    ) => {
      const { saveTripSheet } = await import("@/lib/trip-data");
      const trip = await saveTripSheet(fx.tenantId, {
        driverId: fx.driver.id,
        driverName: fx.driver.name,
        regNo: "REG-LIVE",
        uploadedBy: fx.admin.id,
        sourceFilename,
        stops: stops.map((s, i) => ({
          stopNumber: i + 1,
          invoiceNumber: s.invoice,
          customerName: s.customer,
          address: "",
          nop: 1,
          status: "PENDING",
        })),
      });
      for (const [i, s] of stops.entries()) {
        if (s.signed) await db().stop.update({ where: { id: trip.stops[i].id }, data: { status: "SIGNED", signedAt: new Date() } });
      }
      return trip;
    };
    const addDeliveries = async (tripId: string, invoices: unknown[]) => {
      const { POST } = await import("@/app/api/trip-sheet/live/[id]/deliveries/route");
      return POST(req(`/api/trip-sheet/live/${tripId}/deliveries`, { method: "POST", body: { invoices } }), params({ id: tripId }));
    };
    const patchTrip = async (tripId: string, body: unknown) => {
      const { PATCH } = await import("@/app/api/trip-sheet/live/[id]/route");
      return PATCH(req(`/api/trip-sheet/live/${tripId}`, { method: "PATCH", body }), params({ id: tripId }));
    };
    const stopsOf = (tripId: string) =>
      db().stop.findMany({
        where: { tripSheetId: tripId },
        orderBy: { stopNumber: "asc" },
        select: { id: true, stopNumber: true, invoiceNumber: true, customerName: true, invoiceFile: true, status: true },
      });
    const editsOf = async (tripId: string) =>
      ((await db().tripSheet.findUnique({ where: { id: tripId }, select: { officeEdits: true } }))?.officeEdits ?? []) as {
        at: string;
        text: string;
      }[];

    /** Scope A's invoice folder over Graph, holding these PDFs (no signed copies). */
    const withInvoiceFolderA = async <T>(files: string[], run: () => Promise<T>): Promise<T> => {
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        if ((init?.method ?? "GET") === "GET" && u.includes("/items/invoice-folder-A/children")) {
          graphCalls.push({ url: u, token: null });
          return new Response(
            JSON.stringify({
              value: files.map((name) => ({ id: `item-${name}`, name, size: 900, file: {}, lastModifiedDateTime: "2026-12-03T08:00:00Z" })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return original(url, init);
      });
      try {
        return await run();
      } finally {
        fetchMock.mockImplementation(original);
      }
    };

    it("another scope's trip is 404 for every edit, and nothing changes", async () => {
      const trip = await deploy(f.a, [
        { invoice: "IV-9101", customer: "Acme Trading" },
        { invoice: "IV-9102", customer: "Beta Stores" },
      ]);
      const vehicle = await db().vehicle.create({
        data: { registration: "CA 910-001", registrationKey: "CA910001", tenantId: f.b.tenantId },
      });
      try {
        useSession(adminSession(f.b));
        expect((await addDeliveries(trip.id, [{ invoiceNo: "IV-9103", customerName: "Acme Trading" }])).status).toBe(404);
        expect((await patchTrip(trip.id, { action: "reorder", order: [trip.stops[1].id, trip.stops[0].id] })).status).toBe(404);
        expect((await patchTrip(trip.id, { action: "vehicle", vehicleId: vehicle.id })).status).toBe(404);

        // A's own admin cannot put B's vehicle on A's run either.
        useSession(adminSession(f.a));
        expect((await patchTrip(trip.id, { action: "vehicle", vehicleId: vehicle.id })).status).toBe(404);

        // A driver is not the office.
        useSession(driverSession(f.a));
        expect((await patchTrip(trip.id, { action: "reorder", order: [trip.stops[1].id, trip.stops[0].id] })).status).toBe(403);
        expect((await addDeliveries(trip.id, [{ invoiceNo: "IV-9103", customerName: "Acme Trading" }])).status).toBe(403);

        const stops = await stopsOf(trip.id);
        expect(stops.map((s) => s.invoiceNumber)).toEqual(["IV-9101", "IV-9102"]);
        expect(await editsOf(trip.id)).toEqual([]);
        expect((await db().tripSheet.findUnique({ where: { id: trip.id } }))?.regNo).toBe("REG-LIVE");
      } finally {
        await db().tripSheet.delete({ where: { id: trip.id } });
        await db().vehicle.delete({ where: { id: vehicle.id } });
      }
    });

    it("adds an invoice through the deploy's checks, next to its customer, and tells the driver", async () => {
      const trip = await deploy(f.a, [
        { invoice: "IV-9201", customer: "Acme Trading", signed: true },
        { invoice: "IV-9202", customer: "Acme Trading" },
        { invoice: "IV-9203", customer: "Beta Stores" },
      ]);
      let bTrip: { id: string } = { id: "" };
      try {
        useSession(adminSession(f.a));
        // No PDF in the folder: refused, as a deploy is.
        const missing = await withInvoiceFolderA([], () => addDeliveries(trip.id, [{ invoiceNo: "IV-9204", customerName: "Acme Trading" }]));
        expect(missing.status).toBe(409);
        expect((await missing.json()).code).toBe("MISSING_INVOICES");

        // B has IV-9205 out on its own run: the same number here is A's own invoice.
        bTrip = await deploy(f.b, [{ invoice: "IV-9205", customer: "Acme Trading" }]);
        const res = await withInvoiceFolderA(["IV-9204.pdf", "IV-9205.pdf"], () =>
          addDeliveries(trip.id, [
            { invoiceNo: "IV-9204", customerName: "ACME trading", nop: 3 },
            { invoiceNo: "IV-9205", customerName: "Gamma Ltd" },
          ])
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.added.map((a: { invoiceNo: string; stopNumber: number }) => [a.invoiceNo, a.stopNumber])).toEqual([
          ["IV-9204", 3],
          ["IV-9205", 5],
        ]);

        const stops = await stopsOf(trip.id);
        expect(stops.map((s) => [s.stopNumber, s.invoiceNumber])).toEqual([
          [1, "IV-9201"],
          [2, "IV-9202"],
          [3, "IV-9204"],
          [4, "IV-9203"],
          [5, "IV-9205"],
        ]);
        expect(stops.find((s) => s.invoiceNumber === "IV-9204")?.invoiceFile).toBe("IV-9204.pdf");
        // B's run is untouched.
        expect((await stopsOf(bTrip.id)).map((s) => s.invoiceNumber)).toEqual(["IV-9205"]);
        expect(await editsOf(bTrip.id)).toEqual([]);

        const edits = await editsOf(trip.id);
        expect(edits).toHaveLength(1);
        expect(edits[0].text).toContain("IV-9204");
        const audit = await db().auditLog.findFirst({ where: { action: "TRIP_EDIT", entityId: trip.id } });
        expect(audit?.tenantId).toBe(f.a.tenantId);

        // Now on a run: it cannot be added again, here or anywhere.
        const again = await withInvoiceFolderA(["IV-9204.pdf"], () => addDeliveries(trip.id, [{ invoiceNo: "IV-9204", customerName: "Acme Trading" }]));
        expect(again.status).toBe(409);
        expect((await again.json()).code).toBe("INVOICE_NOT_AVAILABLE");

        // The driver's run carries the note.
        useSession(driverSession(f.a));
        const { GET } = await import("@/app/api/trip-sheet/stops/route");
        const run = await (await GET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))).json();
        const mine = run.tripSheets.find((t: { id: string }) => t.id === trip.id);
        expect(mine.officeEdits).toHaveLength(1);
      } finally {
        await db().tripSheet.deleteMany({ where: { id: { in: [trip.id, bTrip.id] } } });
      }
    });

    it("reorders only what is still to do, refuses a stale order, and changes the vehicle", async () => {
      const trip = await deploy(f.a, [
        { invoice: "IV-9301", customer: "Acme Trading" },
        { invoice: "IV-9302", customer: "Beta Stores", signed: true },
        { invoice: "IV-9303", customer: "Gamma Ltd" },
      ]);
      const vehicle = await db().vehicle.create({
        data: { registration: "CA 930-001", registrationKey: "CA930001", tenantId: f.a.tenantId },
      });
      const parked = await db().vehicle.create({
        data: { registration: "CA 930-002", registrationKey: "CA930002", tenantId: f.a.tenantId, isActive: false },
      });
      try {
        useSession(adminSession(f.a));
        const [s1, s2, s3] = trip.stops;
        // A signed stop is not the office's to move.
        expect((await patchTrip(trip.id, { action: "reorder", order: [s3.id, s2.id, s1.id] })).status).toBe(409);

        const ok = await patchTrip(trip.id, { action: "reorder", order: [s3.id, s1.id] });
        expect(ok.status).toBe(200);
        expect((await stopsOf(trip.id)).map((s) => [s.stopNumber, s.invoiceNumber])).toEqual([
          [1, "IV-9303"],
          [2, "IV-9302"],
          [3, "IV-9301"],
        ]);

        // A screen that missed a stop being signed is refused whole.
        await db().stop.update({ where: { id: s3.id }, data: { status: "SIGNED", signedAt: new Date() } });
        const stale = await patchTrip(trip.id, { action: "reorder", order: [s1.id, s3.id] });
        expect(stale.status).toBe(409);
        expect((await stale.json()).code).toBe("TRIP_CHANGED");

        expect((await patchTrip(trip.id, { action: "vehicle", vehicleId: parked.id })).status).toBe(400);
        const moved = await patchTrip(trip.id, { action: "vehicle", vehicleId: vehicle.id });
        expect(moved.status).toBe(200);
        const row = await db().tripSheet.findUnique({ where: { id: trip.id }, select: { vehicleId: true, regNo: true } });
        expect(row).toEqual({ vehicleId: vehicle.id, regNo: "CA 930-001" });

        const edits = await editsOf(trip.id);
        expect(edits.map((e) => e.text)).toEqual([expect.stringContaining("Stop order changed"), "Vehicle changed to CA 930-001"]);
      } finally {
        await db().tripSheet.delete({ where: { id: trip.id } });
        await db().vehicle.deleteMany({ where: { id: { in: [vehicle.id, parked.id] } } });
      }
    });

    it("taking a stop off or moving it to another driver leaves the note on that run only", async () => {
      const trip = await deploy(f.a, [
        { invoice: "IV-9401", customer: "Acme Trading" },
        { invoice: "IV-9402", customer: "Beta Stores" },
      ]);
      const relief = await db().driver.create({ data: { name: "Relief 94", tenantId: f.a.tenantId }, select: { id: true } });
      try {
        useSession(adminSession(f.a));
        const { DELETE } = await import("@/app/api/trip-sheet/stops/[id]/route");
        const removed = await DELETE(
          req(`/api/trip-sheet/stops/${trip.stops[0].id}`, { method: "DELETE", body: { reason: "Customer closed" } }),
          params({ id: trip.stops[0].id })
        );
        expect(removed.status).toBe(200);

        const { POST } = await import("@/app/api/trip-sheet/reallocate/route");
        const moved = await POST(
          req("/api/trip-sheet/reallocate", { method: "POST", body: { tripSheetId: trip.id, stopIds: [trip.stops[1].id], toDriverId: relief.id } })
        );
        expect(moved.status).toBe(200);
        const { toTripSheetId } = await moved.json();

        const edits = await editsOf(trip.id);
        expect(edits.map((e) => e.text)).toEqual([
          expect.stringContaining("IV-9401"),
          expect.stringContaining("moved to Relief 94"),
        ]);
        // The receiving run is new, not edited; B's run has nothing.
        expect(await editsOf(toTripSheetId)).toEqual([]);
        expect(await editsOf(f.b.tripSheet.id)).toEqual([]);
        await db().tripSheet.delete({ where: { id: toTripSheetId } });
      } finally {
        await db().tripSheet.deleteMany({ where: { id: trip.id } });
        await db().removedStop.deleteMany({ where: { tripSheetId: trip.id } });
        await db().reallocatedStop.deleteMany({ where: { fromTripSheetId: trip.id } });
        await db().driver.delete({ where: { id: relief.id } });
      }
    });

    it("a trip save looks again under the invoice's lock: one already out on this scope's run is refused, nothing written", async () => {
      const { AlreadyOnRunRace } = await import("@/lib/trip-data");
      const { deployRaceRefusal } = await import("@/lib/trip-deploy");
      const trip = await deploy(f.a, [{ invoice: "IV-9601", customer: "Acme Trading" }]);
      const made: string[] = [];
      try {
        // As if the deploy's gate ran before the other run went out: the save
        // itself refuses (case aside, as the gate matches), and writes nothing.
        const before = await db().tripSheet.count({ where: { tenantId: f.a.tenantId } });
        const err = await deploy(f.a, [{ invoice: "iv-9601", customer: "Acme Trading" }]).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AlreadyOnRunRace);
        expect((err as InstanceType<typeof AlreadyOnRunRace>).invoices).toEqual([
          // The sheet's own spelling, which skips are keyed on.
          { invoiceNumber: "iv-9601", driverName: f.a.driver.name, sourceFilename: "live-edit.csv", status: "PENDING" },
        ]);
        expect(deployRaceRefusal(err)).toMatchObject({ status: 409, body: { code: "ALREADY_ON_RUN" } });
        expect(deployRaceRefusal(new Error("other"))).toBeNull();
        // The same invoice written another way is the same invoice (normalized number).
        const other = await deploy(f.a, [{ invoice: "9601", customer: "Acme Trading" }]).catch((e: unknown) => e);
        expect(other).toBeInstanceOf(AlreadyOnRunRace);
        expect((other as InstanceType<typeof AlreadyOnRunRace>).invoices[0].invoiceNumber).toBe("9601");
        expect(await db().tripSheet.count({ where: { tenantId: f.a.tenantId } })).toBe(before);

        // A run the same deploy just saved is not a clash (one invoice under two drivers).
        const { saveTripSheet } = await import("@/lib/trip-data");
        const sibling = await saveTripSheet(f.a.tenantId, {
          driverId: f.a.driver.id,
          driverName: f.a.driver.name,
          regNo: "REG-LIVE",
          uploadedBy: f.a.admin.id,
          sourceFilename: "live-edit.csv",
          stops: [{ stopNumber: 1, invoiceNumber: "IV-9601", customerName: "Acme Trading", address: "", nop: 1, status: "PENDING" }],
          deployedWith: [trip.id],
        });
        made.push(sibling.id);

        // Refused after other drivers' runs went out: the answer names them.
        const partial = new AlreadyOnRunRace([
          { invoiceNumber: "IV-1", driverName: "Jane", sourceFilename: "x.xls", status: "PENDING" },
        ]);
        partial.deployed = [{ id: "t1", driverName: "Sam" }];
        const refusal = deployRaceRefusal(partial)!;
        expect(refusal.status).toBe(409);
        expect(refusal.body.deployedTrips).toEqual([{ id: "t1", driverName: "Sam" }]);
        expect(refusal.body.error).toContain("Sam went out before this was found");

        // Another scope's run with the same number is no hold here, nor A's on B.
        made.push((await deploy(f.b, [{ invoice: "IV-9601", customer: "Acme Trading" }])).id);
        // Once signed it is the already-signed check's business, not this one.
        await db().stop.updateMany({ where: { tripSheetId: { in: [trip.id, sibling.id] } }, data: { status: "SIGNED", signedAt: new Date() } });
        made.push((await deploy(f.a, [{ invoice: "IV-9601", customer: "Acme Trading" }])).id);
      } finally {
        await db().tripSheet.deleteMany({ where: { id: { in: [trip.id, ...made] } } });
      }
    });

    describe("adding a collection (session 9b)", () => {
      const addCollection = async (tripId: string, body: unknown) => {
        const { POST } = await import("@/app/api/trip-sheet/live/[id]/collections/route");
        return POST(req(`/api/trip-sheet/live/${tripId}/collections`, { method: "POST", body }), params({ id: tripId }));
      };
      const collectableOf = async (tripId: string, invoiceId: string) => {
        const { GET } = await import("@/app/api/trip-sheet/live/[id]/collectable/route");
        return GET(req(`/api/trip-sheet/live/${tripId}/collectable?invoice=${invoiceId}`), params({ id: tripId }));
      };
      const invoiceWithLines = (fx: typeof f.a, invoiceNo: string, linesStatus: string, qty: number) =>
        db().invoice.create({
          data: {
            tenantId: fx.tenantId,
            invoiceNo,
            invoiceNoNormalized: invoiceNo.replace(/\D/g, ""),
            pdfFilename: `${invoiceNo}.pdf`,
            customerName: "Acme Trading",
            linesStatus,
            linesSource: "TEXT",
            lines: { create: [{ lineNo: 1, itemCode: "INV-24", description: "Pure sine inverter 24V", qty }] },
          },
          select: { id: true },
        });
      const against = (invoiceNo: string, qty: number) => ({
        invoiceNo,
        kind: "CREDIT_RETURN",
        reason: "Damaged",
        reasonNote: "box crushed",
        notes: "",
        nop: 1,
        lines: [{ lineNo: 1, itemCode: "INV-24", shortName: null, description: "Pure sine inverter 24V", qty, uom: "EACH" }],
      });
      const crates = (description = "Empty crates") => ({
        invoiceNo: null,
        kind: "EQUIPMENT_OR_CRATES",
        notes: "Behind the loading bay",
        nop: 0,
        lines: [{ itemCode: null, description, qty: 4 }],
      });
      const createDraftFor = async (fx: typeof f.a) => {
        const { POST } = await import("@/app/api/trip-drafts/route");
        useSession(adminSession(fx));
        const res = await POST(req("/api/trip-drafts", { method: "POST" }));
        expect(res.status).toBe(201);
        return (await res.json()).draft as { id: string; tripNumber: string };
      };
      const collectionsOf = (tripId: string) =>
        db().collection.findMany({
          where: { tripSheetId: tripId },
          orderBy: { collectionNo: "asc" },
          include: { lines: { orderBy: { lineNo: "asc" } }, stop: { select: { stopNumber: true, invoiceNumber: true } } },
        });

      it("another scope's trip or invoice is 404, a driver is refused, and nothing is written", async () => {
        const trip = await deploy(f.a, [{ invoice: "IV-9701", customer: "Acme Trading" }], "ts-9701-p5.xlsx");
        const invA = await invoiceWithLines(f.a, "IV-9702", "OK", 5);
        const invB = await invoiceWithLines(f.b, "IV-9703", "OK", 5);
        try {
          useSession(adminSession(f.b));
          expect((await addCollection(trip.id, { customerName: "Acme Trading", collection: crates() })).status).toBe(404);
          expect((await collectableOf(trip.id, invA.id)).status).toBe(404);

          useSession(adminSession(f.a));
          // A's own trip, B's invoice: still 404 — and B's number is no invoice of A's.
          expect((await collectableOf(trip.id, invB.id)).status).toBe(404);
          const foreign = await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9703", 1) });
          expect(foreign.status).toBe(400);
          expect((await foreign.json()).code).toBe("INVOICE_NOT_FOUND");
          // Incomplete: no reason against an invoice.
          const noReason = await addCollection(trip.id, { customerName: "Acme Trading", collection: { ...against("IV-9702", 1), reason: null } });
          expect(noReason.status).toBe(400);

          useSession(driverSession(f.a));
          expect((await addCollection(trip.id, { customerName: "Acme Trading", collection: crates() })).status).toBe(403);

          expect(await db().collection.count({ where: { tripSheetId: trip.id } })).toBe(0);
          expect((await stopsOf(trip.id)).length).toBe(1);
          expect(await editsOf(trip.id)).toEqual([]);
        } finally {
          await db().tripSheet.delete({ where: { id: trip.id } });
          await db().invoice.deleteMany({ where: { id: { in: [invA.id, invB.id] } } });
        }
      });

      it("joins the customer's stop still to do, else a new stop at the end; numbered from the sheet, never reused", async () => {
        const trip = await deploy(
          f.a,
          [
            { invoice: "IV-9711", customer: "Acme Trading", signed: true },
            { invoice: "IV-9712", customer: "Beta Stores" },
            { invoice: "IV-9713", customer: "Gamma Ltd" },
          ],
          "ts-9711-p5.xlsx"
        );
        // A second run from the same sheet (another driver on it) shares the series.
        const sibling = await deploy(f.a, [{ invoice: "IV-9714", customer: "Delta" }], "ts-9711-p5.xlsx");
        // B's run from a sheet of the same name: its numbers are B's own.
        const bTrip = await deploy(f.b, [{ invoice: "IV-9715", customer: "Beta Stores" }], "ts-9711-p5.xlsx");
        try {
          useSession(adminSession(f.b));
          expect((await addCollection(bTrip.id, { customerName: "Beta Stores", collection: crates() })).status).toBe(200);

          useSession(adminSession(f.a));
          // Beta Stores still has its delivery to do: the collection rides on that stop.
          const first = await addCollection(trip.id, { customerName: "BETA stores", collection: crates() });
          expect(first.status).toBe(200);
          expect((await first.json()).added).toMatchObject({ collectionNo: "ts-9711-p5-C1", stopNumber: 2, newStop: false, customerName: "Beta Stores" });

          // Acme's only stop is signed: a new collection-only stop at the end.
          const second = await addCollection(sibling.id, { customerName: "Delta", collection: crates("Pallets") });
          expect((await second.json()).added).toMatchObject({ collectionNo: "ts-9711-p5-C2", newStop: false });
          // A number removed from the series is never issued again.
          await db().removedCollection.create({
            data: {
              tenantId: f.a.tenantId,
              tripSheetId: trip.id,
              driverId: f.a.driver.id,
              driverName: f.a.driver.name,
              stopNumber: 3,
              collectionNo: "ts-9711-p5-C3",
              type: "NON_CREDIT_UPLIFT",
              customerName: "Gamma Ltd",
              reason: "Customer rang",
              removedBy: "dispatch",
            },
          });
          const third = await addCollection(trip.id, { customerName: "Acme Trading", collection: crates() });
          expect(third.status).toBe(200);
          expect((await third.json()).added).toMatchObject({ collectionNo: "ts-9711-p5-C4", stopNumber: 4, newStop: true });

          const stops = await stopsOf(trip.id);
          expect(stops.map((s) => [s.stopNumber, s.invoiceNumber, s.customerName, s.status])).toEqual([
            [1, "IV-9711", "Acme Trading", "SIGNED"],
            [2, "IV-9712", "Beta Stores", "PENDING"],
            [3, "IV-9713", "Gamma Ltd", "PENDING"],
            [4, "", "Acme Trading", "PENDING"],
          ]);
          const collections = await collectionsOf(trip.id);
          expect(
            collections.map((c) => [c.collectionNo, c.stop?.stopNumber, c.type, c.upliftSubtype, c.collectionSource, c.sheetStatus, c.tenantId])
          ).toEqual([
            ["ts-9711-p5-C1", 2, "NON_CREDIT_UPLIFT", "EQUIPMENT_OR_CRATES", "DATA", "READY", f.a.tenantId],
            ["ts-9711-p5-C4", 4, "NON_CREDIT_UPLIFT", "EQUIPMENT_OR_CRATES", "DATA", "READY", f.a.tenantId],
          ]);
          expect(collections[0].lines.map((l) => [l.lineNo, l.description, l.qtyListed, l.tenantId])).toEqual([[1, "Empty crates", 4, f.a.tenantId]]);
          expect(collections[0].notes).toBe("Behind the loading bay");
          // B's series started on its own.
          expect((await collectionsOf(bTrip.id)).map((c) => c.collectionNo)).toEqual(["ts-9711-p5-C1"]);

          // The driver is told, and the office's log has it.
          const edits = await editsOf(trip.id);
          expect(edits.map((e) => e.text)).toEqual([
            "Collection ts-9711-p5-C1 added to stop 2 (Beta Stores)",
            "Collection ts-9711-p5-C4 added as stop 4 (Acme Trading)",
          ]);
          expect(await db().auditLog.count({ where: { action: "TRIP_EDIT", entityId: trip.id, tenantId: f.a.tenantId } })).toBe(2);

          // The driver's run lists it with its lines, on the stop it joined.
          useSession(driverSession(f.a));
          const { GET } = await import("@/app/api/trip-sheet/stops/route");
          const run = await (await GET(req(`/api/trip-sheet/stops?driverId=${f.a.driver.id}`))).json();
          const mine = run.tripSheets.find((t: { id: string }) => t.id === trip.id);
          const beta = mine.stops.find((s: { stopNumber: number }) => s.stopNumber === 2);
          expect(beta.collections.map((c: { collectionNo: string }) => c.collectionNo)).toEqual(["ts-9711-p5-C1"]);
        } finally {
          await db().tripSheet.deleteMany({ where: { id: { in: [trip.id, sibling.id, bTrip.id] } } });
          await db().removedCollection.deleteMany({ where: { tripSheetId: trip.id } });
        }
      });

      it("against an invoice: its lines checked, within what is left, once per run — as a draft's", async () => {
        const trip = await deploy(f.a, [{ invoice: "IV-9721", customer: "Acme Trading" }], "SX-261204-01");
        const inv = await invoiceWithLines(f.a, "IV-9722", "NEEDS_REVIEW", 5);
        // B's invoice of the same number, fully booked on B's side: no bearing on A.
        const invB = await invoiceWithLines(f.b, "IV-9722", "OK", 5);
        const draft = await createDraftFor(f.a);
        try {
          useSession(adminSession(f.a));
          const held = await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9722", 2) });
          expect(held.status).toBe(409);
          expect((await held.json()).code).toBe("INVOICE_NEEDS_REVIEW");

          await db().invoice.update({ where: { id: inv.id }, data: { linesStatus: "OK" } });
          // A draft holds 2 of the 5.
          await db().tripDraftCollection.create({
            data: {
              tenantId: f.a.tenantId,
              draftId: draft.id,
              stopId: (await db().tripDraftStop.create({ data: { tenantId: f.a.tenantId, draftId: draft.id, position: 1, customerName: "Acme Trading" } })).id,
              position: 1,
              collectionNo: `${draft.tripNumber}-C1`,
              type: "CREDIT_RETURN",
              invoiceNo: "IV-9722",
              invoiceNoNormalized: "9722",
              nop: 0,
              lines: [{ itemCode: "INV-24", shortName: null, description: "Pure sine inverter 24V", qty: 2, uom: null }],
            },
          });
          useSession(adminSession(f.a));
          const left = await (await collectableOf(trip.id, inv.id)).json();
          expect(left.invoice.lines).toEqual([expect.objectContaining({ qty: 5, booked: 2, available: 3 })]);
          const over = await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9722", 4) });
          expect(over.status).toBe(409);
          expect((await over.json()).code).toBe("OVER_COLLECTED");

          const ok = await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9722", 3) });
          expect(ok.status).toBe(200);
          expect((await ok.json()).added).toMatchObject({ collectionNo: "SX-261204-01-C1", stopNumber: 1, newStop: false, invoiceNo: "IV-9722" });
          const [c] = await collectionsOf(trip.id);
          expect(c).toMatchObject({
            type: "CREDIT_RETURN",
            originalInvoiceNo: "IV-9722",
            invoiceNoNormalized: "9722",
            invoiceId: inv.id,
            expectedQty: 1,
            collectionSource: "DATA",
            customerName: "Acme Trading",
          });
          expect(c.lines.map((l) => [l.itemCode, l.qtyListed, l.reasonCode, l.type])).toEqual([["INV-24", 3, "Damaged — box crushed", "CREDIT_RETURN"]]);

          // Nothing left, and one pending collection per invoice per run.
          const twice = await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9722", 1) });
          expect(twice.status).toBe(409);
          expect((await twice.json()).code).toBe("DUPLICATE_COLLECTION");
          const leftNow = await (await collectableOf(trip.id, inv.id)).json();
          expect(leftNow.invoice.lines[0]).toMatchObject({ booked: 5, available: 0 });
          expect(await editsOf(trip.id)).toEqual([
            expect.objectContaining({ text: "Collection SX-261204-01-C1 against invoice IV-9722 added to stop 1 (Acme Trading)" }),
          ]);
        } finally {
          await db().tripSheet.delete({ where: { id: trip.id } });
          await db().tripDraft.deleteMany({ where: { id: draft.id } });
          await db().invoice.deleteMany({ where: { id: { in: [inv.id, invB.id] } } });
        }
      });

      // ── Changing what a custom collection is (session 11) ──
      const retype = async (tripId: string, body: unknown) => {
        const { PATCH } = await import("@/app/api/trip-sheet/live/[id]/collections/route");
        return PATCH(req(`/api/trip-sheet/live/${tripId}/collections`, { method: "PATCH", body }), params({ id: tripId }));
      };

      it("changes a pending custom collection's type, its lines with it, and tells the driver; another scope is 404", async () => {
        const trip = await deploy(f.a, [{ invoice: "IV-9731", customer: "Acme Trading" }], "SX-261210-01");
        try {
          useSession(adminSession(f.a));
          const added = (await (await addCollection(trip.id, { customerName: "Acme Trading", collection: crates() })).json()).added;
          // A return reason from when it was a credit return goes with the type.
          await db().collectionLine.updateMany({ where: { collectionId: added.collectionId }, data: { reasonCode: "Damaged" } });

          useSession(adminSession(f.b));
          expect((await retype(trip.id, { collectionId: added.collectionId, kind: "COMPANY_PARCEL" })).status).toBe(404);
          useSession(driverSession(f.a));
          expect((await retype(trip.id, { collectionId: added.collectionId, kind: "COMPANY_PARCEL" })).status).toBe(403);
          expect((await db().collection.findUniqueOrThrow({ where: { id: added.collectionId } })).upliftSubtype).toBe("EQUIPMENT_OR_CRATES");

          useSession(adminSession(f.a));
          const bad = await retype(trip.id, { collectionId: added.collectionId, kind: "PALLETS" });
          expect(bad.status).toBe(400);
          // A special request needs notes.
          const noNotes = await retype(trip.id, { collectionId: added.collectionId, kind: "SPECIAL_REQUEST", notes: "" });
          expect(noNotes.status).toBe(400);
          expect((await noNotes.json()).code).toBe("NEEDS_NOTES");

          const ok = await retype(trip.id, { collectionId: added.collectionId, kind: "COMPANY_PARCEL" });
          expect(ok.status).toBe(200);
          expect(await ok.json()).toMatchObject({ changed: true, collectionNo: added.collectionNo });
          const row = await db().collection.findUniqueOrThrow({ where: { id: added.collectionId }, include: { lines: true } });
          expect(row).toMatchObject({ type: "NON_CREDIT_UPLIFT", upliftSubtype: "COMPANY_PARCEL", notes: "Behind the loading bay" });
          expect(row.lines.map((l) => [l.type, l.reasonCode])).toEqual([["NON_CREDIT_UPLIFT", null]]);
          // The same again changes nothing and tells nobody.
          expect(await (await retype(trip.id, { collectionId: added.collectionId, kind: "COMPANY_PARCEL" })).json()).toMatchObject({ changed: false });

          const toCredit = await retype(trip.id, { collectionId: added.collectionId, kind: "CREDIT_RETURN", notes: "Two boxes" });
          expect(toCredit.status).toBe(200);
          expect(await db().collection.findUniqueOrThrow({ where: { id: added.collectionId } })).toMatchObject({
            type: "CREDIT_RETURN",
            upliftSubtype: null,
            notes: "Two boxes",
          });

          const edits = (await editsOf(trip.id)).map((e) => e.text);
          expect(edits.slice(-2)).toEqual([
            `Collection ${added.collectionNo} at stop 1 (Acme Trading) is now Parcel, not Crates / equipment`,
            `Collection ${added.collectionNo} at stop 1 (Acme Trading) is now Credit return, not Parcel`,
          ]);
          expect(
            await db().auditLog.count({ where: { action: "TRIP_EDIT", entityId: trip.id, tenantId: f.a.tenantId, details: { contains: "→" } } })
          ).toBe(2);

          // Done: the driver recorded it, so it stays what it was.
          await db().collection.update({ where: { id: added.collectionId }, data: { status: "NOT_AVAILABLE", exceptionReason: "Closed" } });
          const done = await retype(trip.id, { collectionId: added.collectionId, kind: "DOCUMENTS" });
          expect(done.status).toBe(409);
          expect((await done.json()).code).toBe("COLLECTION_DONE");
        } finally {
          await db().tripSheet.delete({ where: { id: trip.id } });
        }
      });

      it("never changes one booked against an invoice, nor one from the trip sheet, nor another run's", async () => {
        const trip = await deploy(f.a, [{ invoice: "IV-9741", customer: "Acme Trading" }], "SX-261210-02");
        const other = await deploy(f.a, [{ invoice: "IV-9743", customer: "Beta Stores" }], "SX-261210-03");
        const inv = await invoiceWithLines(f.a, "IV-9742", "OK", 5);
        try {
          useSession(adminSession(f.a));
          const credit = (await (await addCollection(trip.id, { customerName: "Acme Trading", collection: against("IV-9742", 1) })).json()).added;
          const onOther = (await (await addCollection(other.id, { customerName: "Beta Stores", collection: crates() })).json()).added;
          const [stop] = await stopsOf(trip.id);
          const excel = await db().collection.create({
            data: {
              tenantId: f.a.tenantId,
              collectionNo: "1950",
              type: "CREDIT_RETURN",
              tripSheetId: trip.id,
              stopId: stop.id,
              customerName: "Acme Trading",
            },
          });

          const onInvoice = await retype(trip.id, { collectionId: credit.collectionId, kind: "COMPANY_PARCEL" });
          expect(onInvoice.status).toBe(409);
          expect((await onInvoice.json()).code).toBe("AGAINST_INVOICE");
          const fromSheet = await retype(trip.id, { collectionId: excel.id, kind: "COMPANY_PARCEL" });
          expect(fromSheet.status).toBe(409);
          expect((await fromSheet.json()).code).toBe("SHEET_COLLECTION");
          // Addressed through a run it is not on.
          expect((await retype(trip.id, { collectionId: onOther.collectionId, kind: "COMPANY_PARCEL" })).status).toBe(404);

          expect(
            (await db().collection.findMany({ where: { id: { in: [credit.collectionId, excel.id, onOther.collectionId] } }, select: { type: true } })).map(
              (c) => c.type
            ).sort()
          ).toEqual(["CREDIT_RETURN", "CREDIT_RETURN", "NON_CREDIT_UPLIFT"]);
          expect((await editsOf(trip.id)).map((e) => e.text).some((t) => t.includes("is now"))).toBe(false);
        } finally {
          await db().tripSheet.deleteMany({ where: { id: { in: [trip.id, other.id] } } });
          await db().invoice.deleteMany({ where: { id: inv.id } });
        }
      });
    });
  });


  // ── Manual courier dispatch (session 12) ─────────────────────────────
  //
  // A courier sheet built in Signex: the creator's own scope's courier
  // company, invoices and contacts only, refused (never flagged) when an
  // invoice is not free, and then an ordinary courier sheet.
  describe("manual courier dispatch", () => {
    /** Scope A's invoice folder over Graph, holding these PDFs (no signed copies). */
    const withFolderA = async <T>(files: string[], run: () => Promise<T>): Promise<T> => {
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: any, init: any) => {
        const u = String(url);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if ((init?.method ?? "GET") === "GET") {
          if (u.includes("/items/invoice-folder-A/children")) {
            graphCalls.push({ url: u, token: null });
            return json({
              value: files.map((name) => ({ id: `item-${name}`, name, size: 900, file: {}, lastModifiedDateTime: "2026-12-10T08:00:00Z" })),
            });
          }
          if (u.toLowerCase().endsWith("/items/invoice-folder-a:/signed")) {
            return json({ id: "signed-A", name: "signed", size: 0, folder: { childCount: 0 } });
          }
          if (u.includes("/items/signed-A/children")) return json({ value: [] });
        }
        return original(url, init);
      });
      try {
        return await run();
      } finally {
        fetchMock.mockImplementation(original);
      }
    };
    const companyIn = (fx: typeof f.a, name: string) =>
      db().courierCompany.create({
        data: { tenantId: fx.tenantId, name, nameKey: name.toLowerCase() },
        select: { id: true, name: true },
      });
    const dispatch = async (fx: typeof f.a | null, body: unknown, driver = false) => {
      const { POST } = await import("@/app/api/courier/dispatch/route");
      useSession(driver ? driverSession(f.a) : fx ? adminSession(fx) : null);
      const res = await POST(req("/api/courier/dispatch", { method: "POST", body }));
      return { status: res.status, body: await res.json() };
    };
    const lines = (...rows: [string, string, string, string][]) =>
      rows.map(([invoiceNo, customerName, waybillNo, parcels]) => ({ invoiceNo, customerName, waybillNo, parcels }));

    let mine: { id: string; name: string };
    let theirs: { id: string; name: string };
    beforeAll(async () => {
      mine = await companyIn(f.a, "Dawn Wing");
      theirs = await companyIn(f.b, "Skynet");
    });
    afterAll(async () => {
      await db().courierTripSheet.deleteMany({ where: { source: "MANUAL" } });
      await db().courierCompany.deleteMany({ where: { id: { in: [mine.id, theirs.id] } } });
    });

    it("is the creator's own: an SGX number, MANUAL, its own company and contacts — 404 to another scope", async () => {
      const made = await withFolderA(["IV-9101.pdf", "IV-9102.pdf"], () =>
        dispatch(f.a, {
          courierCompanyId: mine.id,
          lines: lines(["IV-9101", "Acme Trading", "w901", "2"], ["IV-9102", "Nobody Ltd", "W902", ""]),
        })
      );
      expect(made.status).toBe(201);
      expect(made.body.courierSheetNo).toMatch(/^SGX-(?:[A-Z0-9]+-)?\d{6}-\d{2,}$/);

      const row = await db().courierTripSheet.findUniqueOrThrow({
        where: { id: made.body.id },
        include: { customers: { orderBy: { position: "asc" } }, invoices: { orderBy: { lineNo: "asc" } } },
      });
      expect(row).toMatchObject({
        tenantId: f.a.tenantId,
        source: "MANUAL",
        status: "AWAITING_COLLECTION",
        courierCompany: "Dawn Wing",
        courierCompanyId: mine.id,
        customerName: "Acme Trading + 1 more",
        contactId: null,
        parcels: 2,
        waybills: ["W901", "W902"],
        sourceFileName: "",
      });
      // Each customer is its own, with a contact from A's own scope only.
      expect(row.customers.map((c) => [c.customerName, c.contactId])).toEqual([
        ["Acme Trading", f.a.contact.id],
        ["Nobody Ltd", null],
      ]);
      expect(row.invoices.map((i) => [i.invoiceNo, i.invoiceNoNormalized, i.invoiceFile, i.waybillNo, i.parcels])).toEqual([
        ["IV-9101", "9101", "IV-9101.pdf", "W901", 2],
        ["IV-9102", "9102", "IV-9102.pdf", "W902", null],
      ]);
      expect(row.invoices.every((i) => i.customerId && row.customers.some((c) => c.id === i.customerId))).toBe(true);
      // Registered in A's invoice registry, not B's.
      expect(await db().invoice.count({ where: { tenantId: f.a.tenantId, invoiceNoNormalized: "9101" } })).toBe(1);
      expect(await db().invoice.count({ where: { tenantId: f.b.tenantId, invoiceNoNormalized: "9101" } })).toBe(0);

      const { GET } = await import("@/app/api/courier/[id]/route");
      useSession(adminSession(f.b));
      expect((await GET(req(`/api/courier/${row.id}`), params({ id: row.id }))).status).toBe(404);
      useSession(adminSession(f.a));
      const read = await (await GET(req(`/api/courier/${row.id}`), params({ id: row.id }))).json();
      expect(read.sheet).toMatchObject({ source: "MANUAL", courierSheetNo: row.courierSheetNo });

      // Held in A only.
      const { readInvoiceAllocations } = await import("@/lib/invoice-allocation");
      expect((await readInvoiceAllocations(f.a.tenantId, ["9101"])).get("9101")?.state).toBe("ON_COURIER_SHEET");
      expect((await readInvoiceAllocations(f.b.tenantId, ["9101"])).get("9101")?.state).toBe("AVAILABLE");

      const { listCourierSheetsPage } = await import("@/lib/courier-import");
      expect((await listCourierSheetsPage(f.a.tenantId, { q: row.courierSheetNo })).sheets.map((s) => [s.id, s.source])).toEqual([
        [row.id, "MANUAL"],
      ]);
      expect((await listCourierSheetsPage(f.b.tenantId, { q: row.courierSheetNo })).total).toBe(0);
    });

    it("another scope's courier company is not found, and nothing is saved", async () => {
      const before = await db().courierTripSheet.count();
      const res = await withFolderA(["IV-9111.pdf"], () =>
        dispatch(f.a, { courierCompanyId: theirs.id, lines: lines(["IV-9111", "Acme Trading", "W911", "1"]) })
      );
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("COURIER_COMPANY_NOT_FOUND");
      expect(await db().courierTripSheet.count()).toBe(before);
    });

    it("office only: a driver and a signed-out caller are turned away", async () => {
      const body = { courierCompanyId: mine.id, lines: lines(["IV-9121", "Acme Trading", "W921", "1"]) };
      expect((await dispatch(null, body, true)).status).toBe(403);
      expect((await dispatch(null, body)).status).toBe(401);
    });

    it("refuses — never flags — an invoice that is not free: taken, on a draft, or with no PDF", async () => {
      // Taken by the first test's dispatch.
      const again = await withFolderA(["IV-9101.pdf"], () =>
        dispatch(f.a, { courierCompanyId: mine.id, lines: lines(["IV-9101", "Acme Trading", "W931", "1"]) })
      );
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("INVOICE_NOT_AVAILABLE");

      // On a draft manual trip.
      const { POST: newDraft } = await import("@/app/api/trip-drafts/route");
      const { PUT: putDraft } = await import("@/app/api/trip-drafts/[id]/route");
      useSession(adminSession(f.a));
      const draft = (await (await newDraft(req("/api/trip-drafts", { method: "POST" }))).json()).draft;
      try {
        await withFolderA(["IV-9131.pdf"], async () => {
          useSession(adminSession(f.a));
          const saved = await putDraft(
            req(`/api/trip-drafts/${draft.id}`, {
              method: "PUT",
              body: {
                tripDate: "2026-12-11",
                stops: [{ customerName: "Acme Trading", deliveries: [{ invoiceNo: "IV-9131", pdfFilename: "IV-9131.pdf", nop: 1 }] }],
                basedOn: draft.updatedAt,
              },
            }),
            params({ id: draft.id })
          );
          expect(saved.status).toBe(200);
          const onDraft = await dispatch(f.a, { courierCompanyId: mine.id, lines: lines(["IV-9131", "Acme Trading", "W932", "1"]) });
          expect(onDraft.status).toBe(409);
          expect(onDraft.body.invoices).toEqual([expect.objectContaining({ invoiceNo: "IV-9131", state: "ON_DRAFT" })]);
        });
      } finally {
        await db().tripDraft.deleteMany({ where: { id: draft.id } });
      }

      // B has no PDF for it: an import would flag NEEDS_ATTENTION, a dispatch refuses.
      const noPdf = await dispatch(f.b, { courierCompanyId: theirs.id, lines: lines(["IV-9101", "Acme Trading", "W933", "1"]) });
      expect(noPdf.status).toBe(409);
      expect(noPdf.body.code).toBe("NEEDS_ATTENTION");
      expect(noPdf.body.issues).toEqual([expect.objectContaining({ code: "INVOICE_NOT_FOUND", level: "block" })]);
      expect(await db().courierTripSheet.count({ where: { tenantId: f.b.tenantId, source: "MANUAL" } })).toBe(0);
    });

    it("a deactivated courier company cannot be chosen; one named on a dispatch is deleted and the dispatch keeps its name", async () => {
      const spare = await companyIn(f.a, "Fastway Spare");
      try {
        await db().courierCompany.update({ where: { id: spare.id }, data: { isActive: false } });
        const res = await withFolderA(["IV-9141.pdf"], () =>
          dispatch(f.a, { courierCompanyId: spare.id, lines: lines(["IV-9141", "Acme Trading", "W941", "1"]) })
        );
        expect(res.status).toBe(409);
        expect(res.body.code).toBe("COURIER_COMPANY_INACTIVE");
      } finally {
        await db().courierCompany.delete({ where: { id: spare.id } });
      }

      // A company a dispatch names can still be deleted: the list says how
      // many name it (the panel warns), and the dispatch keeps the name.
      const list = await import("@/app/api/courier-companies/route");
      const { DELETE } = await import("@/app/api/courier-companies/[id]/route");
      useSession(adminSession(f.a));
      const listed = await (await list.GET(req("/api/courier-companies"))).json();
      const used = listed.courierCompanies.find((c: { id: string }) => c.id === mine.id);
      expect(used.dispatchCount).toBeGreaterThan(0);
      const deleted = await DELETE(req(`/api/courier-companies/${mine.id}`, { method: "DELETE" }), params({ id: mine.id }));
      expect(deleted.status).toBe(200);
      expect((await deleted.json()).detachedDispatches).toBe(used.dispatchCount);
      expect(await db().courierCompany.count({ where: { id: mine.id } })).toBe(0);
      const kept = await db().courierTripSheet.findMany({ where: { tenantId: f.a.tenantId, source: "MANUAL" } });
      expect(kept.length).toBeGreaterThan(0);
      for (const sheet of kept) {
        expect(sheet.courierCompanyId).toBeNull();
        expect(sheet.courierCompany).toBe(mine.name);
      }
    });

    it("is then an ordinary courier sheet: re-checked, and deleted to free its invoices", async () => {
      const sheet = await db().courierTripSheet.findFirstOrThrow({ where: { tenantId: f.a.tenantId, source: "MANUAL" } });
      const route = await import("@/app/api/courier/[id]/route");
      await withFolderA(["IV-9101.pdf", "IV-9102.pdf"], async () => {
        useSession(adminSession(f.a));
        const checked = await route.PUT(req(`/api/courier/${sheet.id}`, { method: "PUT", body: { action: "recheck" } }), params({ id: sheet.id }));
        expect(checked.status).toBe(200);
      });
      expect((await db().courierTripSheet.findUniqueOrThrow({ where: { id: sheet.id } })).status).toBe("AWAITING_COLLECTION");

      useSession(adminSession(f.a));
      expect((await route.DELETE(req(`/api/courier/${sheet.id}`, { method: "DELETE" }), params({ id: sheet.id }))).status).toBe(200);
      const { readInvoiceAllocations } = await import("@/lib/invoice-allocation");
      expect((await readInvoiceAllocations(f.a.tenantId, ["9101"])).get("9101")?.state).toBe("AVAILABLE");
    });
  });
});
