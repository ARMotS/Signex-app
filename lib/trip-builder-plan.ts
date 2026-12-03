/**
 * Where picked invoices land on a manual trip (the trip builder). One rule,
 * used both to say it in the picker before Add is pressed and to do it, so
 * the two can never disagree.
 *
 *   • Grouped by customer: invoices for one customer share a stop — the stop
 *     already visiting that customer, else one new stop at the end. Names
 *     are compared as the courier sheet compares companies (`companyKey`:
 *     case, punctuation and &/and ignored).
 *   • An invoice whose customer is not known yet is never grouped — each
 *     gets its own new stop (as the trip sheet parser never groups unnamed
 *     customers: every blank would collapse into one stop).
 *   • Picked for ONE stop (`target`): what is for that stop's customer goes
 *     there. An invoice for ANOTHER customer is moved to its own customer's
 *     stop unless `keepOnTarget` — because a stop's customer is who the
 *     delivery is made out to and whose contact gets the confirmation email.
 *     An invoice with no customer known goes to the stop; a stop with no
 *     customer yet takes the first named invoice's customer.
 */

import { companyKey } from "./courier-sheet";

export interface PlanStop {
  customerName: string;
}

export interface PlanPick {
  key: string;
  invoiceNo: string;
  customerName: string | null;
}

export interface PlannedGroup<P extends PlanPick = PlanPick> {
  /** The stop's customer: the existing stop's, else the first named pick's. */
  customerName: string;
  picks: P[];
  /** The existing stop (index) it joins, or null for a new stop at the end. */
  stop: number | null;
}

export interface PickPlan<P extends PlanPick = PlanPick> {
  groups: PlannedGroup<P>[];
  /** Picked for `target` but for another customer (wherever they went). */
  otherCustomer: P[];
}

export function customerKeyOf(name: string | null | undefined): string {
  return companyKey(name ?? "");
}

export function planPicks<P extends PlanPick>(
  stops: readonly PlanStop[],
  picks: readonly P[],
  opts: { target?: number; keepOnTarget?: boolean } = {}
): PickPlan<P> {
  const groups: PlannedGroup<P>[] = [];
  const otherCustomer: P[] = [];
  const target = opts.target !== undefined && stops[opts.target] ? opts.target : undefined;
  // A target stop with no customer yet takes the first named pick's.
  let targetKey = target !== undefined ? customerKeyOf(stops[target].customerName) : "";
  const byStop = new Map<number, PlannedGroup<P>>();
  const byNewCustomer = new Map<string, PlannedGroup<P>>();

  const onStop = (i: number): PlannedGroup<P> => {
    let g = byStop.get(i);
    if (!g) {
      g = { customerName: stops[i].customerName.trim(), picks: [], stop: i };
      byStop.set(i, g);
      groups.push(g);
    }
    return g;
  };

  for (const p of picks) {
    const key = customerKeyOf(p.customerName);
    if (target !== undefined) {
      if (!targetKey) targetKey = key;
      const other = !!key && key !== targetKey;
      if (other) otherCustomer.push(p);
      if (!other || opts.keepOnTarget) {
        const g = onStop(target);
        if (!g.customerName && p.customerName?.trim()) g.customerName = p.customerName.trim();
        g.picks.push(p);
        continue;
      }
    }
    if (!key) {
      groups.push({ customerName: "", picks: [p], stop: null });
      continue;
    }
    const existing = stops.findIndex((s) => customerKeyOf(s.customerName) === key);
    if (existing >= 0) {
      onStop(existing).picks.push(p);
      continue;
    }
    let g = byNewCustomer.get(key);
    if (!g) {
      g = { customerName: p.customerName!.trim(), picks: [], stop: null };
      byNewCustomer.set(key, g);
      groups.push(g);
    }
    g.picks.push(p);
  }
  return { groups, otherCustomer };
}
