import { describe, it, expect } from "vitest";
import { chainStatus, latestSignedAt, returnCredited, type ChainCollectionFacts, type ChainFacts } from "@/lib/invoice-chain";

const cr = (over: Partial<ChainCollectionFacts> = {}): ChainCollectionFacts => ({
  type: "CREDIT_RETURN",
  status: "COLLECTED",
  ...over,
});

const facts = (over: Partial<ChainFacts> = {}): ChainFacts => ({
  delivered: true,
  collections: [],
  creditNoteStatuses: [],
  ...over,
});

describe("chainStatus", () => {
  it("is Delivered, or Not delivered, with nothing coming back", () => {
    expect(chainStatus(facts())).toBe("DELIVERED");
    expect(chainStatus(facts({ delivered: false }))).toBe("NOT_DELIVERED");
  });

  it("is Collection pending while the driver has not been", () => {
    expect(chainStatus(facts({ collections: [cr({ status: "PENDING" })] }))).toBe("COLLECTION_PENDING");
  });

  it("is Awaiting credit once goods are back, Credited once a signed note names the invoice", () => {
    expect(chainStatus(facts({ collections: [cr()] }))).toBe("AWAITING_CREDIT");
    expect(chainStatus(facts({ collections: [cr({ status: "PARTIAL" })] }))).toBe("AWAITING_CREDIT");
    expect(chainStatus(facts({ collections: [cr()], creditNoteStatuses: ["SIGNED"] }))).toBe("FULLY_CREDITED");
  });

  it("is Credited by a signed note even when the invoice never had a collection", () => {
    expect(chainStatus(facts({ creditNoteStatuses: ["SIGNED"] }))).toBe("FULLY_CREDITED");
    // A note still waiting does not credit anything yet.
    expect(chainStatus(facts({ creditNoteStatuses: ["RECEIVED"] }))).toBe("DELIVERED");
  });

  it("is an Exception for a failed collection or a note needing review", () => {
    expect(chainStatus(facts({ collections: [cr({ status: "REFUSED" })] }))).toBe("EXCEPTION");
    expect(chainStatus(facts({ collections: [cr({ status: "NOT_AVAILABLE" })] }))).toBe("EXCEPTION");
    expect(chainStatus(facts({ collections: [cr()], creditNoteStatuses: ["NEEDS_REVIEW"] }))).toBe("EXCEPTION");
  });

  it("is Awaiting credit again when a return comes back after the last signed note", () => {
    const day = (n: number) => new Date(Date.UTC(2026, 11, n));
    const credited = cr({ collectedAt: day(1) });
    const later = cr({ collectedAt: day(10) });
    expect(chainStatus(facts({ collections: [credited], creditNoteStatuses: ["SIGNED"], lastSignedAt: day(5) }))).toBe("FULLY_CREDITED");
    expect(chainStatus(facts({ collections: [credited, later], creditNoteStatuses: ["SIGNED"], lastSignedAt: day(5) }))).toBe("AWAITING_CREDIT");
    // A second note signed after it covers it.
    expect(chainStatus(facts({ collections: [credited, later], creditNoteStatuses: ["SIGNED", "SIGNED"], lastSignedAt: day(12) }))).toBe("FULLY_CREDITED");
  });

  it("returnCredited and latestSignedAt", () => {
    const day = (n: number) => new Date(Date.UTC(2026, 11, n));
    expect(returnCredited(day(1), null)).toBe(false);
    expect(returnCredited(day(1), day(1))).toBe(true);
    expect(returnCredited(day(2), day(1))).toBe(false);
    expect(returnCredited(null, day(1))).toBe(true);
    expect(
      latestSignedAt([
        { status: "SIGNED", signedAt: day(3) },
        { status: "RECEIVED", signedAt: day(9) },
        { status: "SIGNED", signedAt: day(5) },
      ])
    ).toEqual(day(5));
  });

  it("ignores uplifts", () => {
    expect(chainStatus(facts({ collections: [cr({ type: "NON_CREDIT_UPLIFT", status: "PENDING" })] }))).toBe("DELIVERED");
  });
});
