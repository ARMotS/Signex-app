"use client";

/**
 * The manual trip builder: one driver, a vehicle chosen on purpose, and stops
 * (customer visits) holding the invoices to deliver. Saved as you go
 * (PUT /api/trip-drafts/[id], the whole draft, conditional on the version it
 * was loaded at). "Review & deploy" opens the existing trip sheet preview on
 * this draft — the same matching, checks and deploy as an uploaded sheet.
 *
 * Two invoices at one stop deploy as two consecutive stops for the same
 * customer, exactly as an Excel sheet with those two rows would.
 *
 * A stop can also carry collections (session 8, CollectionCard): against an
 * invoice, or custom. They deploy as the sheet's collection rows would — so
 * a collection stop for a customer who also gets a delivery on this trip is
 * carried on that delivery's stop, as an uploaded sheet groups them.
 *
 * Layout: ONE action bar above the list (sticky) adds everything; where it
 * lands is automatic (a customer already on the trip → that stop, else a new
 * stop at the end). Each stop is a card that shows only its own things and
 * opens on its header; collapsed, it still shows what is missing (amber
 * edge + badge), and the checklist under the list opens the stop it names.
 * A stop opens by itself when it first appears with something missing, or
 * when something was just added to it — never because a problem appeared
 * while it was being edited, so fixing one never snaps it shut.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { DocChip, StatusBadge, TripSourceBadge } from "@/components/ui/Chips";
import InvoicePickerDialog, { type PickedInvoice } from "@/components/admin/InvoicePicker";
import InvoiceReviewPanel from "@/components/admin/InvoiceReviewPanel";
import CollectionCard, { collectionToInput, nextLineUid, type LocalCollection } from "@/components/admin/trip-builder/CollectionCard";
import { draftIssues, readNop, type DraftInput, type DraftIssue } from "@/lib/trip-draft-input";
import { customerKeyOf, planPicks } from "@/lib/trip-builder-plan";
import type { DraftView, DraftDeliveryView, DraftCollectionView } from "@/lib/trip-draft";

const SAVE_DELAY_MS = 700;

const INPUT_CLASS =
  "w-full px-3 py-2 bg-ink-surface border border-ink-border rounded text-sm text-ink-black placeholder:text-ink-muted-light focus:outline-none focus:border-ink-green focus:ring-1 focus:ring-ink-green/20 transition-colors";
const LABEL_CLASS = "block text-[11px] font-medium text-ink-muted uppercase tracking-wide mb-1";
/** A required field still empty: amber until it is filled. */
const NEEDED_CLASS = "!border-[color:var(--tone-amber-fg)] !bg-[color:var(--tone-amber-bg)]/50";
const MENU_ITEM = "w-full min-h-10 px-3 text-left text-sm text-ink-black rounded hover:bg-ink-surface disabled:opacity-40";
/** Up / down / ⋯ on a stop: 44px on a phone (no drag there), compact from sm. */
const ICON_BUTTON =
  "inline-flex items-center justify-center w-11 h-11 sm:w-8 sm:h-8 rounded text-ink-muted hover:bg-ink-surface hover:text-ink-black disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-muted transition-colors";

interface LocalDelivery {
  key: string;
  invoiceNo: string;
  pdfFilename: string;
  nop: number;
  recordId: string | null;
  allocation: DraftDeliveryView["allocation"] | null;
  allocationLabel: string | null;
  heldBy: string | null;
}

interface LocalStop {
  /** Stable for React and drag-and-drop; never sent. */
  uid: string;
  customerName: string;
  deliveries: LocalDelivery[];
  collections: LocalCollection[];
}

interface LocalDraft {
  tripDate: string;
  driverId: string | null;
  vehicleId: string | null;
  stops: LocalStop[];
}

interface DriverOption {
  id: string;
  name: string;
  active: boolean;
}

interface VehicleOption {
  id: string;
  registration: string;
  make: string | null;
  model: string | null;
  type: string | null;
  isActive: boolean;
}

let uidCounter = 0;
const nextUid = () => `s${++uidCounter}`;

function collectionFromView(c: DraftCollectionView): LocalCollection {
  return {
    uid: nextUid(),
    collectionNo: c.collectionNo,
    invoiceNo: c.invoiceNo,
    invoiceKey: c.invoiceNoNormalized,
    recordId: c.recordId,
    kind: c.kind,
    reason: c.reason,
    reasonNote: c.reasonNote ?? "",
    notes: c.notes ?? "",
    nop: c.nop,
    lines: c.lines.map((l) => ({ ...l, uid: nextLineUid(), qty: String(l.qty) })),
    proofOfDelivery: c.proofOfDelivery,
    linesStatus: c.linesStatus,
  };
}

/**
 * The server's collections for one stop. After the builder's own save
 * (`prev` holds what was sent, plus any line still being typed): keep what
 * is on screen and take only what the server decides — the number, proof of
 * delivery, the lines' status — so a half-typed item is not wiped by the save.
 */
function collectionsFromView(v: DraftCollectionView[], prev: LocalCollection[] | null): LocalCollection[] {
  if (!prev || prev.length !== v.length) return v.map(collectionFromView);
  return v.map((c, i) => ({
    ...prev[i],
    collectionNo: c.collectionNo,
    recordId: c.recordId,
    // A save answers without the proof lookup (null): keep what is shown.
    proofOfDelivery: c.proofOfDelivery ?? prev[i].proofOfDelivery,
    linesStatus: c.linesStatus,
  }));
}

/** Proof of delivery from `prev`, where `next` has none (a save's view), by collection number. */
function keepProofFrom(next: LocalDraft, prev: LocalDraft | null): LocalDraft {
  if (!prev) return next;
  const proofOf = new Map(
    prev.stops.flatMap((s) => s.collections).filter((c) => c.collectionNo).map((c) => [c.collectionNo!, c.proofOfDelivery])
  );
  return {
    ...next,
    stops: next.stops.map((s) => ({
      ...s,
      collections: s.collections.map((c) =>
        c.proofOfDelivery === null && c.collectionNo && proofOf.has(c.collectionNo)
          ? { ...c, proofOfDelivery: proofOf.get(c.collectionNo)! }
          : c
      ),
    })),
  };
}

/**
 * After a save that answered while newer edits were pending: give the
 * collections it numbered their numbers, matched by uid through what was sent
 * (the server's collections come back in the order they were sent). Without
 * this the next save sent them unnumbered again and each got a fresh number.
 */
function adoptCollectionNumbers(latest: LocalDraft, sent: LocalDraft, v: DraftView): LocalDraft {
  const numberOf = new Map<string, string>();
  sent.stops.forEach((s, i) =>
    s.collections.forEach((c, k) => {
      const issued = v.stops[i]?.collections[k]?.collectionNo;
      if (!c.collectionNo && issued) numberOf.set(c.uid, issued);
    })
  );
  if (numberOf.size === 0) return latest;
  return {
    ...latest,
    stops: latest.stops.map((s) => ({
      ...s,
      collections: s.collections.map((c) => (!c.collectionNo && numberOf.has(c.uid) ? { ...c, collectionNo: numberOf.get(c.uid)! } : c)),
    })),
  };
}

/**
 * The server's draft as the builder holds it. With `prev` (the builder's own
 * copy, after its own save): stops keep their uid — the React key — so the
 * input being typed in is not rebuilt and does not lose focus, and a name
 * that differs only by the spaces the server trims keeps what was typed.
 */
function fromView(v: DraftView, prev?: LocalDraft | null): LocalDraft {
  const same = prev && prev.stops.length === v.stops.length ? prev.stops : null;
  return {
    tripDate: v.tripDate,
    driverId: v.driverId,
    vehicleId: v.vehicleId,
    stops: v.stops.map((s, i) => ({
      uid: same ? same[i].uid : nextUid(),
      customerName: same && same[i].customerName.trim() === s.customerName ? same[i].customerName : s.customerName,
      collections: collectionsFromView(s.collections, same ? same[i].collections : null),
      deliveries: s.deliveries.map((d) => ({
        key: d.invoiceNoNormalized,
        invoiceNo: d.invoiceNo,
        pdfFilename: d.pdfFilename,
        nop: d.nop,
        recordId: d.recordId,
        allocation: d.allocation,
        allocationLabel: d.allocationLabel,
        heldBy: d.heldBy,
      })),
    })),
  };
}

function toInput(l: LocalDraft): DraftInput {
  return {
    tripDate: l.tripDate,
    driverId: l.driverId,
    vehicleId: l.vehicleId,
    stops: l.stops.map((s) => ({
      customerName: s.customerName.trim(),
      deliveries: s.deliveries.map((d) => ({ invoiceNo: d.invoiceNo, pdfFilename: d.pdfFilename, nop: d.nop })),
      collections: s.collections.map(collectionToInput),
    })),
  };
}

/** One customer, compared as everywhere in the builder (`customerKeyOf`). */
const sameCustomer = (a: string, b: string) => !!customerKeyOf(a) && customerKeyOf(a) === customerKeyOf(b);

function vehicleLabel(v: VehicleOption): string {
  const what = [v.make, v.model].filter(Boolean).join(" ") || v.type;
  return what ? `${v.registration} · ${what}` : v.registration;
}

type SaveState = "saved" | "dirty" | "saving" | "error";

export default function TripBuilder({ draftId }: { draftId: string }) {
  const router = useRouter();
  const [draft, setDraft] = useState<DraftView | null>(null);
  const [local, setLocal] = useState<LocalDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [notice, setNotice] = useState<{ tone: "amber" | "red"; text: string } | null>(null);

  const [drivers, setDrivers] = useState<DriverOption[]>([]);
  const [vehicles, setVehicles] = useState<VehicleOption[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);

  /**
   * Which stop the picker adds to ("new" groups the picks into stops by
   * customer), and what for: invoices to deliver, or the invoice a
   * collection goes back against.
   */
  const [pickerFor, setPickerFor] = useState<{ target: number | "new"; purpose: "deliver" | "collect"; keepOnTarget: boolean } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  /** Stops shown open, by uid. */
  const [openStops, setOpenStops] = useState<Set<string>>(() => new Set());
  /** Stops seen so far (a new uid is a stop that just appeared). */
  const seenStops = useRef(new Set<string>());
  /** Stops something was just added to: open them when they render. */
  const openOnArrival = useRef(new Set<string>());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  // Each edit bumps the version; a save that answers for an older version
  // leaves the newer edits in place (and another save follows them).
  const version = useRef(0);
  const savedVersion = useRef(0);
  const draftRef = useRef<DraftView | null>(null);
  const localRef = useRef<LocalDraft | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    draftRef.current = draft;
    localRef.current = local;
  });

  // ─── Loading ──────────────────────────────────────────────────────────

  useEffect(() => {
    fetch(`/api/trip-drafts/${draftId}`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(res.status === 404 ? "This draft trip no longer exists — it may have been deployed or deleted." : json.error || "Could not load the draft");
        setDraft(json.draft);
        setLocal(fromView(json.draft));
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Could not load the draft"));

    fetch("/api/drivers")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => json && setDrivers(json.drivers))
      .catch(() => {});
    fetch("/api/vehicles")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => json && setVehicles(json.vehicles))
      .catch(() => {});
  }, [draftId]);

  // ─── Saving ───────────────────────────────────────────────────────────

  const save = useCallback(async (): Promise<boolean> => {
    // One save at a time. A loop, not one await: two callers waiting on the
    // same save would otherwise both send, with the same basedOn, and the
    // second be refused as if a colleague had changed the draft.
    while (saving.current) await saving.current;
    const current = localRef.current;
    const base = draftRef.current;
    if (!current || !base) return false;
    if (savedVersion.current === version.current) return true;

    const sending = version.current;
    const run = (async () => {
      setSaveState("saving");
      try {
        const res = await fetch(`/api/trip-drafts/${draftId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...toInput(current), basedOn: base.updatedAt }),
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok) {
          setDraft(json.draft);
          draftRef.current = json.draft;
          savedVersion.current = sending;
          if (version.current === sending) {
            // Nothing typed since: take the server's view (allocations, record
            // ids), keeping the stops' keys so no input is rebuilt mid-typing.
            setLocal((prev) => fromView(json.draft, prev));
            setSaveState("saved");
          } else {
            // Edits are pending: keep them, but take the collection numbers
            // this save issued, so the next save does not issue new ones. Into
            // the ref at once as well: a save queued behind this one reads it
            // before React has rendered the update.
            if (localRef.current) localRef.current = adoptCollectionNumbers(localRef.current, current, json.draft);
            setLocal((prev) => (prev ? adoptCollectionNumbers(prev, current, json.draft) : prev));
            setSaveState("dirty");
          }
          return true;
        }
        if (res.status === 409 && json.draft) {
          // A colleague's save, or a deploy in progress: show what is there now.
          setDraft(json.draft);
          draftRef.current = json.draft;
          setLocal(fromView(json.draft));
          version.current += 1;
          savedVersion.current = version.current;
          setSaveState("saved");
          setNotice({ tone: "amber", text: json.error || "This draft changed elsewhere and has been reloaded." });
          return false;
        }
        if (res.status === 409 || res.status === 400 || res.status === 404) {
          // Refused (an invoice taken meanwhile, a deactivated driver…): back
          // to what is saved, and say why.
          // The last save answered without the proof lookup: keep what was shown.
          if (base) setLocal((prev) => keepProofFrom(fromView(base), prev));
          version.current += 1;
          savedVersion.current = version.current;
          setSaveState("saved");
          setNotice({ tone: "red", text: json.error || "That change could not be saved." });
          return false;
        }
        setSaveState("error");
        setNotice({ tone: "red", text: json.error || "Could not save the draft. Your changes are kept here — try again." });
        return false;
      } catch {
        setSaveState("error");
        setNotice({ tone: "red", text: "Could not reach the server. Your changes are kept here — they save when it is back." });
        return false;
      }
    })();
    saving.current = run;
    const ok = await run;
    // Only our own: a waiter may already have started the next save.
    if (saving.current === run) saving.current = null;
    return ok;
  }, [draftId]);

  const edit = (fn: (d: LocalDraft) => LocalDraft) => {
    setLocal((d) => (d ? fn(d) : d));
    version.current += 1;
    setSaveState("dirty");
  };

  // Save after a pause in editing.
  useEffect(() => {
    if (saveState !== "dirty") return;
    const t = setTimeout(() => void save(), SAVE_DELAY_MS);
    return () => clearTimeout(t);
  }, [saveState, local, save]);

  // ─── Customer suggestions (Contacts) ──────────────────────────────────

  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suggest = (q: string) => {
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    const term = q.trim();
    if (term.length < 2) return;
    suggestTimer.current = setTimeout(() => {
      fetch(`/api/contacts?search=${encodeURIComponent(term)}&limit=8`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          const names: string[] = (json?.contacts ?? []).map((c: { companyName: string }) => c.companyName).filter(Boolean);
          setSuggestions([...new Set(names)]);
        })
        .catch(() => {});
    }, 250);
  };

  // ─── Derived ──────────────────────────────────────────────────────────

  const keysOnTrip = useMemo(() => new Set(local?.stops.flatMap((s) => s.deliveries.map((d) => d.key)) ?? []), [local]);
  // By the normalized number, as the server checks: IV-365 and INV-365 are one invoice.
  const collectedOnTrip = useMemo(
    () => new Set(local?.stops.flatMap((s) => s.collections.map((c) => c.invoiceKey ?? "")).filter(Boolean) ?? []),
    [local]
  );
  const issues = useMemo(() => (local ? draftIssues(toInput(local)) : []), [local]);
  /** Each stop's own problems, by index — its badge and amber edge. */
  const stopIssues = useMemo(() => {
    const map = new Map<number, DraftIssue[]>();
    for (const issue of issues) {
      if (typeof issue.target !== "object") continue;
      map.set(issue.target.stop, [...(map.get(issue.target.stop) ?? []), issue]);
    }
    return map;
  }, [issues]);

  // Open a stop the first time it appears with something missing (a draft
  // loaded or reloaded), and any stop something was just added to.
  useEffect(() => {
    if (!local) return;
    const toOpen: string[] = [];
    local.stops.forEach((s, i) => {
      const added = openOnArrival.current.delete(s.uid);
      const fresh = !seenStops.current.has(s.uid);
      seenStops.current.add(s.uid);
      if (added || (fresh && stopIssues.has(i))) toOpen.push(s.uid);
    });
    if (toOpen.length > 0) setOpenStops((prev) => new Set([...prev, ...toOpen]));
  }, [local, stopIssues]);

  const toggleStop = (uid: string) =>
    setOpenStops((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });

  /** The checklist's link: open the stop (or field) it names and bring it into view. */
  const goTo = (issue: DraftIssue) => {
    const t = issue.target;
    let el: HTMLElement | null = null;
    let focus: HTMLElement | null = null;
    if (t === "driver" || t === "vehicle") {
      el = focus = document.getElementById(`trip-${t}`);
    } else if (t === "stops") {
      el = focus = document.getElementById("trip-add-invoices");
    } else {
      const stop = local?.stops[t.stop];
      if (!stop) return;
      flushSync(() => setOpenStops((prev) => new Set(prev).add(stop.uid)));
      const c = t.collection !== undefined ? stop.collections[t.collection] : undefined;
      el = document.getElementById(c ? `collection-${c.uid}` : `stop-${stop.uid}`);
      if (!c) focus = document.getElementById(`stop-customer-${stop.uid}`);
    }
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    focus?.focus({ preventScroll: true });
  };
  const invoiceCount = keysOnTrip.size;
  const collectionCount = local?.stops.reduce((n, s) => n + s.collections.length, 0) ?? 0;
  /**
   * A customer's collections deploy on that customer's FIRST delivery stop
   * (the sheet's grouping), wherever they were put — say so on any stop whose
   * collections move.
   */
  const carriedTo = useMemo(() => {
    const map = new Map<number, number>();
    local?.stops.forEach((s, i) => {
      if (s.collections.length === 0 || !s.customerName.trim()) return;
      const j = local.stops.findIndex((o) => o.deliveries.length > 0 && sameCustomer(o.customerName, s.customerName));
      if (j >= 0 && j !== i) map.set(i, j);
    });
    return map;
  }, [local]);
  const heldElsewhere = useMemo(
    () => local?.stops.flatMap((s) => s.deliveries).filter((d) => d.allocation && d.allocation !== "AVAILABLE") ?? [],
    [local]
  );
  const activeDrivers = drivers.filter((d) => d.active || d.id === local?.driverId);
  const activeVehicles = vehicles.filter((v) => v.isActive || v.id === local?.vehicleId);

  // ─── Edits ────────────────────────────────────────────────────────────

  /**
   * Put picked jobs where `planPicks` says (the same plan the picker showed):
   * an existing stop, or a new stop at the end per customer. `place` adds
   * one group's picks to its stop. Every stop touched opens.
   */
  const applyPlan = <P extends PickedInvoice>(
    target: number | "new",
    picks: P[],
    keepOnTarget: boolean,
    place: (stop: LocalStop, picks: P[]) => LocalStop
  ) =>
    edit((d) => {
      const plan = planPicks(d.stops, picks, {
        target: target === "new" ? undefined : target,
        keepOnTarget,
      });
      const stops = [...d.stops];
      for (const g of plan.groups) {
        if (g.stop !== null) {
          const s = stops[g.stop];
          stops[g.stop] = place({ ...s, customerName: s.customerName.trim() ? s.customerName : g.customerName }, g.picks);
          openOnArrival.current.add(s.uid);
        } else {
          const uid = nextUid();
          stops.push(place({ uid, customerName: g.customerName, deliveries: [], collections: [] }, g.picks));
          openOnArrival.current.add(uid);
        }
      }
      return { ...d, stops };
    });

  const addPicked = (target: number | "new", picked: PickedInvoice[], keepOnTarget = false) => {
    const fresh = picked.filter((p) => !keysOnTrip.has(p.key));
    if (fresh.length === 0) return;
    const asDelivery = (p: PickedInvoice): LocalDelivery => ({
      key: p.key,
      invoiceNo: p.invoiceNo,
      pdfFilename: p.filename,
      nop: 0,
      recordId: p.recordId,
      allocation: null,
      allocationLabel: null,
      heldBy: null,
    });
    applyPlan(target, fresh, keepOnTarget, (stop, picks) => ({ ...stop, deliveries: [...stop.deliveries, ...picks.map(asDelivery)] }));
  };

  const newCollection = (patch: Partial<LocalCollection>): LocalCollection => ({
    uid: nextUid(),
    collectionNo: null,
    invoiceNo: null,
    invoiceKey: null,
    recordId: null,
    kind: "CREDIT_RETURN",
    reason: null,
    reasonNote: "",
    notes: "",
    nop: 0,
    lines: [],
    proofOfDelivery: null,
    linesStatus: null,
    ...patch,
  });

  /** A collection against the picked invoice, on that stop (or its customer's). */
  const addCollectionFor = (target: number | "new", picked: PickedInvoice[], keepOnTarget = false) => {
    const p = picked[0];
    if (!p || collectedOnTrip.has(p.key)) return;
    const collection = newCollection({
      invoiceNo: p.invoiceNo,
      invoiceKey: p.key,
      recordId: p.recordId,
      proofOfDelivery: p.proofOfDelivery,
    });
    applyPlan(target, [p], keepOnTarget, (stop) => ({ ...stop, collections: [...stop.collections, collection] }));
  };

  const addCustomCollection = (stopIndex: number | "new") =>
    edit((d) => {
      const collection = newCollection({
        lines: [{ uid: nextLineUid(), itemCode: null, shortName: null, description: "", qty: "1", uom: null }],
      });
      if (stopIndex === "new") {
        const uid = nextUid();
        openOnArrival.current.add(uid);
        return { ...d, stops: [...d.stops, { uid, customerName: "", deliveries: [], collections: [collection] }] };
      }
      if (d.stops[stopIndex]) openOnArrival.current.add(d.stops[stopIndex].uid);
      return {
        ...d,
        stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, collections: [...s.collections, collection] } : s)),
      };
    });

  const setCollection = (stopIndex: number, uid: string, next: LocalCollection) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) =>
        i === stopIndex ? { ...s, collections: s.collections.map((c) => (c.uid === uid ? next : c)) } : s
      ),
    }));

  const removeCollection = (stopIndex: number, uid: string) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, collections: s.collections.filter((c) => c.uid !== uid) } : s)),
    }));

  const moveStop = (from: number, to: number) => {
    if (from === to) return;
    edit((d) => {
      const stops = [...d.stops];
      const [moved] = stops.splice(from, 1);
      stops.splice(to, 0, moved);
      return { ...d, stops };
    });
  };

  const removeDelivery = (stopIndex: number, key: string) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, deliveries: s.deliveries.filter((x) => x.key !== key) } : s)),
    }));

  const setStop = (stopIndex: number, patch: Partial<LocalStop>) =>
    edit((d) => ({ ...d, stops: d.stops.map((s, i) => (i === stopIndex ? { ...s, ...patch } : s)) }));

  const setNop = (stopIndex: number, key: string, raw: string) =>
    edit((d) => ({
      ...d,
      stops: d.stops.map((s, i) =>
        i === stopIndex ? { ...s, deliveries: s.deliveries.map((x) => (x.key === key ? { ...x, nop: readNop(raw) } : x)) } : s
      ),
    }));

  const reviewAndDeploy = async () => {
    setLeaving(true);
    // save() is true when everything is saved (or there was nothing to save);
    // a refused or failed save stays here, with its notice on screen.
    if (!(await save())) {
      setLeaving(false);
      return;
    }
    router.push(`/trip-sheet?draft=${draftId}`);
  };

  const deleteDraft = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/trip-drafts/${draftId}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 404) throw new Error(json.error || "Could not delete the draft");
      router.push("/trip-sheet/build");
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Could not delete the draft");
      setDeleting(false);
    }
  };

  // ─── Render ───────────────────────────────────────────────────────────

  if (loadError) {
    return (
      <div className="max-w-3xl">
        <Link href="/trip-sheet/build" className="text-xs font-mono text-ink-muted hover:text-ink-black">
          ← Build Trip
        </Link>
        <p className="mt-6 text-sm text-ink-red bg-ink-red/5 border border-ink-red/20 rounded px-4 py-3">{loadError}</p>
      </div>
    );
  }
  if (!draft || !local) return <p className="text-sm text-ink-muted py-10 text-center">Loading draft…</p>;

  const saveLabel =
    saveState === "saving" ? "Saving…" : saveState === "dirty" ? "Unsaved changes" : saveState === "error" ? "Not saved" : "Saved";

  return (
    <div className="animate-fade-in max-w-4xl pb-28 md:pb-10">
      <Link href="/trip-sheet/build" className="text-xs font-mono text-ink-muted hover:text-ink-black">
        ← Build Trip
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3 mt-3 mb-5">
        <div className="min-w-0">
          <h1 className="font-mono text-xl sm:text-2xl font-medium text-ink-black tracking-tight flex items-center gap-2 flex-wrap">
            {draft.tripNumber}
            <TripSourceBadge source="MANUAL" />
            <StatusBadge tone="amber">Draft</StatusBadge>
          </h1>
          <p className="text-xs text-ink-muted mt-1">
            Started by {draft.createdBy}. Its invoices are held for this trip until it is deployed or deleted.
          </p>
        </div>
        <p
          className={`text-xs font-mono ${saveState === "error" ? "text-ink-red" : saveState === "saved" ? "text-ink-muted" : "text-ink-amber"}`}
          aria-live="polite"
        >
          {saveLabel}
        </p>
      </div>

      {notice && (
        <div
          className={`mb-4 flex items-start gap-3 px-4 py-3 rounded border text-sm ${
            notice.tone === "red" ? "border-ink-red/30 bg-ink-red/5" : "border-ink-amber/30 bg-ink-amber/10"
          }`}
          role="alert"
        >
          <p className="flex-1 text-ink-black">{notice.text}</p>
          <button type="button" className="text-ink-muted hover:text-ink-black text-sm" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {/* Header: date, driver, vehicle */}
      <section className="bg-ink-card border border-ink-border rounded p-4 sm:p-5 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="trip-date" className={LABEL_CLASS}>
              Date
            </label>
            <input
              id="trip-date"
              type="date"
              value={local.tripDate}
              onChange={(e) => e.target.value && edit((d) => ({ ...d, tripDate: e.target.value }))}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="trip-driver" className={LABEL_CLASS}>
              Driver
            </label>
            <select
              id="trip-driver"
              value={local.driverId ?? ""}
              onChange={(e) => edit((d) => ({ ...d, driverId: e.target.value || null }))}
              className={INPUT_CLASS}
            >
              <option value="">Choose a driver…</option>
              {activeDrivers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.active ? "" : " (deactivated)"}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="trip-vehicle" className={LABEL_CLASS}>
              Vehicle
            </label>
            <select
              id="trip-vehicle"
              value={local.vehicleId ?? ""}
              onChange={(e) => edit((d) => ({ ...d, vehicleId: e.target.value || null }))}
              className={INPUT_CLASS}
            >
              <option value="">Choose the vehicle…</option>
              {activeVehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {vehicleLabel(v)}
                  {v.isActive ? "" : " (deactivated)"}
                </option>
              ))}
            </select>
            {vehicles.length === 0 && (
              <p className="text-[11px] text-ink-muted mt-1">
                No vehicles yet — add them on{" "}
                <Link href="/drivers?tab=vehicles" className="underline hover:text-ink-black">
                  Drivers → Vehicles
                </Link>
                .
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Stops */}
      <section aria-label="Stops" className="space-y-3">
        {/* One action bar adds everything; where it lands is automatic. */}
        <div className="sticky top-0 z-20 -mx-1 px-1 py-2.5 bg-ink-surface border-b border-ink-border flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-ink-black">
            Stops <span className="text-ink-muted font-normal">· {local.stops.length}</span>
          </h2>
          <div className="flex gap-2 w-full sm:w-auto">
            <button
              id="trip-add-invoices"
              type="button"
              className="act act-primary flex-1 sm:flex-none justify-center"
              onClick={() => setPickerFor({ target: "new", purpose: "deliver", keepOnTarget: false })}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
              <span className="sm:hidden">Invoices</span>
              <span className="hidden sm:inline">Add invoices</span>
            </button>
            <button
              type="button"
              className="act flex-1 sm:flex-none justify-center"
              onClick={() => setPickerFor({ target: "new", purpose: "collect", keepOnTarget: false })}
              title="A collection against an invoice joins that customer's stop, or opens a new one"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" /></svg>
              <span className="sm:hidden">Collect</span>
              <span className="hidden sm:inline">Collect against an invoice</span>
            </button>
            <button
              type="button"
              className="act flex-1 sm:flex-none justify-center"
              onClick={() => addCustomCollection("new")}
              title="A new stop at the end — type its customer there"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></svg>
              <span className="sm:hidden">Custom</span>
              <span className="hidden sm:inline">Custom collection</span>
            </button>
          </div>
        </div>

        {local.stops.length === 0 && (
          <div className="bg-ink-card border border-dashed border-ink-border rounded px-5 py-10 text-center">
            <p className="text-sm text-ink-black">No stops yet.</p>
            <p className="text-xs text-ink-muted mt-1">
              Add invoices or collections — each customer becomes a stop, in the order you add them.
            </p>
          </div>
        )}

        {local.stops.map((stop, i) => {
          const open = openStops.has(stop.uid);
          const problems = stopIssues.get(i) ?? [];
          const badges = [...new Set(problems.map((p) => p.badge).filter((b): b is string => !!b))];
          const held = stop.deliveries.some((d) => d.allocation && d.allocation !== "AVAILABLE");
          const nop = stop.deliveries.reduce((n, d) => n + d.nop, 0);
          const chips = [
            ...stop.deliveries.map((d) => (
              <DocChip
                key={`d-${d.key}`}
                kind="INV"
                number={d.invoiceNo}
                tone={d.allocation && d.allocation !== "AVAILABLE" ? "red" : "idle"}
              />
            )),
            ...stop.collections.map((c) => (
              <DocChip
                key={`c-${c.uid}`}
                kind={c.invoiceNo ? "CR" : c.kind === "CREDIT_RETURN" ? "CO" : "UPL"}
                number={c.collectionNo ?? "new"}
                tone="violet"
              />
            )),
          ];
          const MAX_CHIPS = 3;
          const edge = held
            ? "border-[color:var(--tone-red-fg)]/40"
            : problems.length > 0
              ? "border-[color:var(--tone-amber-fg)]/50"
              : "border-ink-border";
          const stopTags = (
            <>
              {chips.slice(0, MAX_CHIPS)}
              {chips.length > MAX_CHIPS && <span className="text-xs text-ink-muted">+{chips.length - MAX_CHIPS} more</span>}
              {held && <StatusBadge tone="red">Allocated elsewhere</StatusBadge>}
              {badges.length > 0 && <StatusBadge tone="amber">{badges.join(" · ")}</StatusBadge>}
            </>
          );
          const customerNeeded = !stop.customerName.trim() && (stop.deliveries.length > 0 || stop.collections.length > 0);
          return (
            <div
              key={stop.uid}
              id={`stop-${stop.uid}`}
              onDragOver={(e) => {
                if (dragFrom !== null) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragFrom !== null) moveStop(dragFrom, i);
                setDragFrom(null);
              }}
              className={`scroll-mt-28 bg-ink-card border rounded transition-colors ${
                dragFrom !== null && dragFrom !== i ? "border-dashed border-ink-green/50" : edge
              } ${dragFrom === i ? "opacity-50" : ""}`}
            >
              <div className="flex items-center gap-1 pl-1.5 pr-1 sm:pr-2 py-1">
                <span
                  draggable
                  onDragStart={(e) => {
                    setDragFrom(i);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragEnd={() => setDragFrom(null)}
                  className="hidden sm:flex cursor-grab active:cursor-grabbing text-ink-muted-light hover:text-ink-black px-1 select-none"
                  title="Drag to reorder"
                  aria-hidden="true"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
                    <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
                    <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
                  </svg>
                </span>
                <button
                  type="button"
                  onClick={() => toggleStop(stop.uid)}
                  aria-expanded={open}
                  aria-controls={`stop-body-${stop.uid}`}
                  className="flex-1 min-w-0 min-h-11 flex items-center gap-2 sm:gap-3 px-1.5 py-1.5 text-left rounded hover:bg-ink-surface/60 transition-colors"
                >
                  {/* A disclosure arrow, left of the number: ▸ closed, ▾ open — never mistaken for move up / down. */}
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={`text-ink-muted shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
                    aria-hidden="true"
                  >
                    <polyline points="9 6 15 12 9 18" />
                  </svg>
                  <span className="w-6 h-6 rounded-full bg-ink-surface border border-ink-border text-xs font-medium text-ink-black inline-flex items-center justify-center shrink-0">
                    {i + 1}
                  </span>
                  {stop.customerName.trim() ? (
                    <span className="text-sm font-medium text-ink-black truncate min-w-0 sm:max-w-[18rem]">{stop.customerName}</span>
                  ) : (
                    <span className="text-sm italic text-ink-muted truncate min-w-0">No customer yet</span>
                  )}
                  {/* From sm the chips sit on the header line; on a phone they get their own row below. */}
                  <span className="hidden sm:flex flex-1 flex-wrap items-center gap-1.5 min-w-0">{stopTags}</span>
                  <span className="flex-1 sm:hidden" />
                  {stop.deliveries.length > 0 && (
                    <span className="hidden sm:inline text-xs text-ink-muted whitespace-nowrap shrink-0">NOP {nop}</span>
                  )}
                  <span className="sr-only">{open ? "Collapse" : "Expand"} stop {i + 1}</span>
                </button>
                <div className="flex items-center shrink-0">
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    disabled={i === 0}
                    onClick={() => moveStop(i, i - 1)}
                    aria-label={`Move stop ${i + 1} up`}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15" /></svg>
                  </button>
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    disabled={i === local.stops.length - 1}
                    onClick={() => moveStop(i, i + 1)}
                    aria-label={`Move stop ${i + 1} down`}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
                  </button>
                  <StopMenu
                    stopNumber={i + 1}
                    canAddCollection={stop.collections.length < 20}
                    onAddInvoices={() => setPickerFor({ target: i, purpose: "deliver", keepOnTarget: false })}
                    onCollect={() => setPickerFor({ target: i, purpose: "collect", keepOnTarget: false })}
                    onAddCustom={() => addCustomCollection(i)}
                    onRemove={() => edit((d) => ({ ...d, stops: d.stops.filter((_, j) => j !== i) }))}
                  />
                </div>
              </div>

              {chips.length + badges.length > 0 || held || stop.deliveries.length > 0 ? (
                <div
                  className="sm:hidden flex flex-wrap items-center gap-1.5 pl-[3.25rem] pr-3 pb-2.5 -mt-1 cursor-pointer"
                  onClick={() => toggleStop(stop.uid)}
                >
                  {stopTags}
                  {stop.deliveries.length > 0 && <span className="text-xs text-ink-muted whitespace-nowrap">NOP {nop}</span>}
                </div>
              ) : null}

              {open && (
                <div id={`stop-body-${stop.uid}`} className="border-t border-ink-border">
                  <div className="px-3 sm:px-4 pt-3">
                    <label htmlFor={`stop-customer-${stop.uid}`} className={LABEL_CLASS}>
                      Customer{customerNeeded ? " (required)" : ""}
                    </label>
                    <input
                      id={`stop-customer-${stop.uid}`}
                      value={stop.customerName}
                      list="trip-builder-customers"
                      placeholder="Customer name"
                      maxLength={200}
                      onChange={(e) => {
                        setStop(i, { customerName: e.target.value });
                        suggest(e.target.value);
                      }}
                      className={`${INPUT_CLASS} ${customerNeeded ? NEEDED_CLASS : ""}`}
                    />
                    {carriedTo.has(i) && (
                      <p className="mt-2 text-xs text-ink-muted">
                        {stop.deliveries.length > 0 ? "Its collections deploy" : "Deploys"} on stop {carriedTo.get(i)! + 1}, with this
                        customer&apos;s first delivery, as an uploaded sheet groups them.
                      </p>
                    )}
                  </div>
                  {stop.deliveries.length + stop.collections.length === 0 ? (
                    <p className="px-3 sm:px-4 py-3 text-xs text-ink-muted">
                      Nothing on this stop yet. Add to it from its ⋯ menu.
                    </p>
                  ) : (
                    <ul className="mt-3 border-t border-ink-border divide-y divide-ink-border">
                      {stop.deliveries.map((d) => {
                        const heldDelivery = d.allocation && d.allocation !== "AVAILABLE";
                        const reviewing = checking === d.key;
                        return (
                          <li key={d.key} className="px-3 sm:px-4 py-2.5">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                              <DocChip kind="INV" number={d.invoiceNo} tone={heldDelivery ? "red" : "idle"} title={d.pdfFilename} />
                              <span className="text-xs text-ink-muted">Delivery</span>
                              {heldDelivery && (
                                <span className="flex items-center gap-1.5 min-w-0">
                                  <StatusBadge tone="red">{d.allocationLabel}</StatusBadge>
                                  {d.heldBy && <span className="text-xs text-ink-muted truncate">{d.heldBy}</span>}
                                </span>
                              )}
                              <span className="flex-1" />
                              <label className="flex items-center gap-1.5 text-xs text-ink-muted">
                                NOP
                                <input
                                  type="number"
                                  inputMode="numeric"
                                  min={0}
                                  max={9999}
                                  value={d.nop}
                                  onChange={(e) => setNop(i, d.key, e.target.value)}
                                  className="w-16 px-2 py-1 bg-ink-surface border border-ink-border rounded text-sm text-ink-black text-right focus:outline-none focus:border-ink-green"
                                  aria-label={`Parcels for invoice ${d.invoiceNo}`}
                                />
                              </label>
                              {d.recordId && (
                                <button type="button" className="act" onClick={() => setChecking(reviewing ? null : d.key)} aria-expanded={reviewing}>
                                  {reviewing ? "Close" : "Check invoice"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="act act-icon"
                                onClick={() => removeDelivery(i, d.key)}
                                aria-label={`Remove invoice ${d.invoiceNo}`}
                                title="Remove (releases the invoice)"
                              >
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                              </button>
                            </div>
                            {reviewing && d.recordId && (
                              <div className="mt-3">
                                <InvoiceReviewPanel invoiceId={d.recordId} />
                              </div>
                            )}
                          </li>
                        );
                      })}
                      {stop.collections.map((c) => (
                        <li key={c.uid} className="px-3 sm:px-4 py-2.5">
                          <CollectionCard
                            collectableUrl={`/api/trip-drafts/${draftId}/collectable`}
                            value={c}
                            onChange={(next) => setCollection(i, c.uid, next)}
                            onRemove={() => removeCollection(i, c.uid)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </section>
      <datalist id="trip-builder-customers">
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>

      {/* Ready? */}
      <section className="mt-6 bg-ink-card border border-ink-border rounded p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div className="flex-1 min-w-[14rem]">
            <p className="font-mono text-sm text-ink-black">
              {invoiceCount} invoice{invoiceCount === 1 ? "" : "s"}
              {collectionCount > 0 && ` · ${collectionCount} collection${collectionCount === 1 ? "" : "s"}`} · {local.stops.length} stop
              {local.stops.length === 1 ? "" : "s"}
            </p>
            {issues.length > 0 ? (
              <>
                <p className="text-xs text-ink-muted mt-1.5">
                  {issues.length} thing{issues.length === 1 ? "" : "s"} to finish before deploy:
                </p>
                <ul className="mt-1 space-y-0.5">
                  {issues.map((issue, k) => (
                    <li key={`${k}-${issue.text}`}>
                      <button
                        type="button"
                        onClick={() => goTo(issue)}
                        className="text-left text-xs text-ink-green underline underline-offset-2 hover:text-ink-black"
                      >
                        {issue.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-xs text-ink-muted mt-1">
                Ready to review. The preview checks every invoice&apos;s PDF and runs, exactly as for an uploaded sheet.
              </p>
            )}
            {heldElsewhere.length > 0 && (
              <p className="text-xs text-ink-red mt-1.5">
                {heldElsewhere.map((d) => d.invoiceNo).join(", ")} {heldElsewhere.length === 1 ? "is" : "are"} now allocated elsewhere — remove{" "}
                {heldElsewhere.length === 1 ? "it" : "them"}, or skip {heldElsewhere.length === 1 ? "it" : "them"} on the preview.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" className="act act-danger" onClick={() => setConfirmDelete(true)}>
              Delete draft
            </button>
            <button
              type="button"
              className="act act-primary"
              disabled={issues.length > 0 || leaving || saveState === "saving"}
              onClick={reviewAndDeploy}
            >
              {leaving ? "Opening preview…" : "Review & deploy"}
            </button>
          </div>
        </div>
      </section>

      {pickerFor !== null && pickerFor.purpose === "deliver" && (
        <InvoicePickerDialog
          title={pickerFor.target === "new" ? "Add invoices" : `Add invoices to stop ${pickerFor.target + 1}`}
          subtitle={
            pickerFor.target === "new"
              ? "Invoices for one customer share a stop — the one already visiting them, else a new stop at the end."
              : local.stops[pickerFor.target]?.customerName || "This stop has no customer yet — it takes the first invoice's."
          }
          draftId={draftId}
          suggestSameCustomer
          disabledReason={(row) => (keysOnTrip.has(row.key) ? "Already on this trip" : null)}
          summary={(picked) => (
            <PlanSummary
              stops={local.stops}
              picks={picked.filter((p) => !keysOnTrip.has(p.key))}
              target={pickerFor.target}
              keepOnTarget={pickerFor.keepOnTarget}
              onKeepOnTarget={(keepOnTarget) => setPickerFor({ ...pickerFor, keepOnTarget })}
            />
          )}
          onCancel={() => setPickerFor(null)}
          onConfirm={(picked) => {
            addPicked(pickerFor.target, picked, pickerFor.keepOnTarget);
            setPickerFor(null);
          }}
        />
      )}
      {pickerFor !== null && pickerFor.purpose === "collect" && (
        <InvoicePickerDialog
          title={pickerFor.target === "new" ? "Collect against an invoice" : `Collect at stop ${pickerFor.target + 1}`}
          subtitle={
            pickerFor.target === "new"
              ? "Pick the invoice the goods go back against. It joins that customer's stop, else a new stop at the end."
              : local.stops[pickerFor.target]?.customerName || "Pick the invoice the goods go back against."
          }
          confirmLabel={() => "Collect against it"}
          draftId={draftId}
          purpose="collect"
          single
          disabledReason={(row) => (collectedOnTrip.has(row.key) ? "Already collected on this trip" : null)}
          summary={(picked) => (
            <PlanSummary
              stops={local.stops}
              picks={picked}
              target={pickerFor.target}
              keepOnTarget={pickerFor.keepOnTarget}
              onKeepOnTarget={(keepOnTarget) => setPickerFor({ ...pickerFor, keepOnTarget })}
            />
          )}
          onCancel={() => setPickerFor(null)}
          onConfirm={(picked) => {
            addCollectionFor(pickerFor.target, picked, pickerFor.keepOnTarget);
            setPickerFor(null);
          }}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`Delete draft ${draft.tripNumber}?`}
          confirmLabel="Delete draft"
          busyLabel="Deleting…"
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={deleteDraft}
        >
          <p className="text-sm text-ink-muted">
            Its {invoiceCount} invoice{invoiceCount === 1 ? "" : "s"} go back to available
            {collectionCount > 0 ? ` and its ${collectionCount} collection${collectionCount === 1 ? "" : "s"} are dropped` : ""}. Nothing was sent to a
            driver. The number {draft.tripNumber} is not used again.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/**
 * A stop's ⋯ menu: adding to THIS stop on purpose (the action bar places
 * everything by customer by itself), and removing it.
 */
function StopMenu({
  stopNumber,
  canAddCollection,
  onAddInvoices,
  onCollect,
  onAddCustom,
  onRemove,
}: {
  stopNumber: number;
  canAddCollection: boolean;
  onAddInvoices: () => void;
  onCollect: () => void;
  onAddCustom: () => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const choose = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        className={ICON_BUTTON}
        onClick={() => setOpen((o) => !o)}
        aria-label={`More for stop ${stopNumber}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-1 z-30 w-64 bg-ink-card border border-ink-border rounded shadow-lg p-1">
          <p className="px-3 pt-1.5 pb-1 text-[11px] font-medium text-ink-muted uppercase tracking-wide">Add to stop {stopNumber}</p>
          <button type="button" role="menuitem" onClick={choose(onAddInvoices)} className={MENU_ITEM}>
            Invoices
          </button>
          <button type="button" role="menuitem" disabled={!canAddCollection} onClick={choose(onCollect)} className={MENU_ITEM}>
            Collection against an invoice
          </button>
          <button type="button" role="menuitem" disabled={!canAddCollection} onClick={choose(onAddCustom)} className={MENU_ITEM}>
            Custom collection
          </button>
          <div className="my-1 border-t border-ink-border" role="separator" />
          <button
            type="button"
            role="menuitem"
            onClick={choose(onRemove)}
            className="w-full min-h-10 px-3 text-left text-sm text-ink-red rounded hover:bg-[color:var(--tone-red-bg)]"
            title="Releases its invoices"
          >
            Remove stop
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Where the picks will land, said in the picker before Add is pressed —
 * `planPicks`, the rule the builder then applies. Picked for one stop, an
 * invoice for another customer goes to its own customer's stop unless the
 * office keeps it here on purpose.
 */
function PlanSummary({
  stops,
  picks,
  target,
  keepOnTarget,
  onKeepOnTarget,
}: {
  stops: LocalStop[];
  picks: PickedInvoice[];
  target: number | "new";
  keepOnTarget: boolean;
  onKeepOnTarget: (keep: boolean) => void;
}) {
  if (picks.length === 0) return null;
  const plan = planPicks(stops, picks, { target: target === "new" ? undefined : target, keepOnTarget });
  const targetName = target === "new" ? "" : stops[target]?.customerName.trim() || plan.groups.find((g) => g.stop === target)?.customerName || "";
  const others = plan.otherCustomer;
  return (
    <div className="space-y-1.5">
      <ul className="space-y-0.5">
        {plan.groups.map((g, k) => (
          <li key={k} className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-ink-black">
            <span className="font-mono">{g.picks.map((p) => p.invoiceNo).join(", ")}</span>
            <span className="text-ink-muted" aria-hidden="true">→</span>
            <span>
              {g.stop !== null ? (
                <>
                  stop {g.stop + 1}
                  {g.customerName ? ` · ${g.customerName}` : ""}
                </>
              ) : (
                <>new stop · {g.customerName || <span className="italic text-ink-muted">customer not read yet</span>}</>
              )}
            </span>
          </li>
        ))}
      </ul>
      {target !== "new" && others.length > 0 && (
        <div className="rounded border border-[color:var(--tone-amber-fg)]/30 bg-[color:var(--tone-amber-bg)] px-2.5 py-2 space-y-1">
          <p className="text-xs text-ink-black">
            {others.map((p) => p.invoiceNo).join(", ")} {others.length === 1 ? "is" : "are"} for{" "}
            {[...new Set(others.map((p) => p.customerName?.trim()))].join(", ")}
            {targetName ? `, not ${targetName}` : ""}.
          </p>
          <label className="flex items-start gap-2 text-xs text-ink-black cursor-pointer">
            <input
              type="checkbox"
              checked={keepOnTarget}
              onChange={(e) => onKeepOnTarget(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded border-ink-border accent-[#00C07F]"
            />
            <span>
              Keep {others.length === 1 ? "it" : "them"} on stop {target + 1} anyway
              <span className="block text-ink-muted">
                Delivered — and emailed — as {targetName || "this stop's customer"}. Use it for a cash sale or a name spelt differently.
              </span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}
