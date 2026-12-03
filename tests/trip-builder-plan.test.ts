import { describe, it, expect } from "vitest";
import { planPicks, type PlanPick } from "@/lib/trip-builder-plan";

const pick = (invoiceNo: string, customerName: string | null): PlanPick => ({ key: invoiceNo.replace(/\D/g, ""), invoiceNo, customerName });
const stops = (...names: string[]) => names.map((customerName) => ({ customerName }));
const shape = (plan: ReturnType<typeof planPicks>) =>
  plan.groups.map((g) => ({ stop: g.stop, customer: g.customerName, invoices: g.picks.map((p) => p.invoiceNo) }));

describe("planPicks — from the action bar", () => {
  it("one stop per customer: several invoices for one customer share it", () => {
    const plan = planPicks(stops(), [pick("IV-1", "Acme"), pick("IV-2", "Beta"), pick("IV-3", "ACME")]);
    expect(shape(plan)).toEqual([
      { stop: null, customer: "Acme", invoices: ["IV-1", "IV-3"] },
      { stop: null, customer: "Beta", invoices: ["IV-2"] },
    ]);
  });

  it("joins the stop already visiting the customer, compared as companies (case, punctuation, &/and)", () => {
    const plan = planPicks(stops("Visa Auto", "Smith & Sons (Pty)"), [pick("IV-1", "SMITH AND SONS PTY"), pick("IV-2", "visa auto")]);
    expect(shape(plan)).toEqual([
      { stop: 1, customer: "Smith & Sons (Pty)", invoices: ["IV-1"] },
      { stop: 0, customer: "Visa Auto", invoices: ["IV-2"] },
    ]);
  });

  it("an invoice with no customer known is never grouped", () => {
    const plan = planPicks(stops(""), [pick("IV-1", null), pick("IV-2", " ")]);
    expect(shape(plan)).toEqual([
      { stop: null, customer: "", invoices: ["IV-1"] },
      { stop: null, customer: "", invoices: ["IV-2"] },
    ]);
  });
});

describe("planPicks — for one stop", () => {
  it("the stop's own customer's invoices go there; another customer's go to its own stop", () => {
    const plan = planPicks(stops("Acme", "Beta"), [pick("IV-1", "Acme"), pick("IV-2", "Beta"), pick("IV-3", "Gamma"), pick("IV-4", null)], {
      target: 0,
    });
    expect(shape(plan)).toEqual([
      { stop: 0, customer: "Acme", invoices: ["IV-1", "IV-4"] },
      { stop: 1, customer: "Beta", invoices: ["IV-2"] },
      { stop: null, customer: "Gamma", invoices: ["IV-3"] },
    ]);
    expect(plan.otherCustomer.map((p) => p.invoiceNo)).toEqual(["IV-2", "IV-3"]);
  });

  it("keepOnTarget keeps everything on the chosen stop (a cash sale, a name spelt differently)", () => {
    const plan = planPicks(stops("Acme"), [pick("IV-1", "Acme"), pick("IV-2", "Cash Sales")], { target: 0, keepOnTarget: true });
    expect(shape(plan)).toEqual([{ stop: 0, customer: "Acme", invoices: ["IV-1", "IV-2"] }]);
    expect(plan.otherCustomer.map((p) => p.invoiceNo)).toEqual(["IV-2"]);
  });

  it("a stop with no customer yet takes the first named invoice's, and later ones are checked against it", () => {
    const plan = planPicks(stops(""), [pick("IV-1", null), pick("IV-2", "Acme"), pick("IV-3", "Beta")], { target: 0 });
    expect(shape(plan)).toEqual([
      { stop: 0, customer: "Acme", invoices: ["IV-1", "IV-2"] },
      { stop: null, customer: "Beta", invoices: ["IV-3"] },
    ]);
  });
});
