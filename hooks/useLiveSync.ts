"use client";

/**
 * Live updates by polling the change feed — ONE loop per tab.
 *
 * `LiveSyncProvider` sits in the admin and driver layouts and is the only
 * thing that polls /api/sync. Pages subscribe with `useLiveSync(onChange)` and
 * are called whenever the cursor moves, so a page refetches only when there is
 * something to refetch.
 *
 * The same response carries everything else a tab used to poll for on its own
 * timer, because each poll is a function invocation billed on its own:
 *
 *   - the SESSION check: a revoked or evicted session answers 401 here (every
 *     API call validates it), and only then does the layout ask
 *     /api/auth/session why — which clears the cookie and says "signed out
 *     elsewhere";
 *   - the office's nav BADGES (`badges`, lib/nav-badges.ts);
 *   - TOPICS a page asks for by name (`useLiveSync(cb, { topic })`), sent as
 *     `?watch=` only while such a page is open, so data no other page needs
 *     (the invoice folder index) is stamped only for the tab watching it, and
 *     moving it wakes no other page.
 *
 * Every guard below exists because the alternative costs somebody something
 * real:
 *
 *   - A HIDDEN tab does not poll. A driver's phone spends most of the shift in
 *     a pocket with the screen off; polling there burns battery and mobile data
 *     to learn nothing.
 *   - An OFFLINE device does not poll, and resumes the moment it reconnects.
 *   - Requests never STACK. A slow response on a bad connection must not queue
 *     a second request behind it — that is how a struggling phone turns into a
 *     stampede.
 *   - Errors BACK OFF exponentially, so an outage does not become a retry storm
 *     from a hundred devices at once.
 *
 * Waking on focus/visibility matters more than the interval: the common case
 * is a driver pulling the phone out at a stop, and that should feel instant
 * rather than "up to thirty seconds stale".
 */

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { NavBadges } from "@/lib/nav-badges";

/**
 * 30s while a page is following live data, not the 12s it was. Every open tab
 * polls all day (the dashboard is a wallboard), and the wake-on-focus above is
 * what makes a newly deployed trip sheet reach a driver quickly — not the
 * interval.
 */
const LIVE_INTERVAL_MS = 30_000;

/**
 * A page with nothing subscribed (Contacts, Settings, the sign screen) only
 * needs the session check and the badges, which ran once a minute before.
 */
const IDLE_INTERVAL_MS = 60_000;

/** Ceiling for error backoff — an outage settles to one attempt a minute. */
const MAX_BACKOFF_MS = 60_000;

type Listener = () => void;
/** Called with the topic's latest value whenever any part of it changes. */
type TopicListener = (value: unknown) => void;

/** Topics the server answers (app/api/sync/route.ts). */
export type LiveSyncTopic = "invoices";

interface LiveSync {
  subscribe(listener: Listener): () => void;
  subscribeTopic(topic: LiveSyncTopic, listener: TopicListener): () => void;
}

const LiveSyncContext = createContext<LiveSync | null>(null);

export interface LiveSyncProviderProps {
  children: ReactNode;
  /**
   * /api/sync answered 401/403. The layout re-checks the session, which
   * redirects to sign-in if it is gone. Polling carries on at the backoff
   * ceiling in case it was not (a company admin with no branch chosen).
   */
  onAuthProblem: () => void;
  /** The office's nav badges. Never called for a driver. */
  onBadges?: (badges: NavBadges) => void;
}

export function LiveSyncProvider({ children, onAuthProblem, onBadges }: LiveSyncProviderProps) {
  /** The polling loop's wake(), while it runs. */
  const wakeRef = useRef<(() => void) | null>(null);
  /**
   * Each watched topic's last answer (serialised, and as sent); absent until
   * first seen. Here, not in the polling loop, so subscribing can reset it.
   */
  const topicSeen = useRef(new Map<LiveSyncTopic, { seen: string; value: unknown }>());
  const [{ listeners, topics, value }] = useState(() => {
    const listeners = new Set<Listener>();
    const topics = new Map<LiveSyncTopic, Set<TopicListener>>();
    const value: LiveSync = {
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      subscribeTopic(topic, listener) {
        const isNew = !topics.has(topic);
        const set = topics.get(topic) ?? new Set<TopicListener>();
        set.add(listener);
        topics.set(topic, set);
        if (isNew) {
          // A page coming back before the next poll forgot the topic must
          // still get a first value: whatever was seen before is not its.
          topicSeen.current.delete(topic);
          // Ask now rather than at the next tick (up to a minute away): the
          // page compares the first answer with what it loaded.
          wakeRef.current?.();
        } else {
          // Another page already watching: hand this one the latest answer.
          const last = topicSeen.current.get(topic);
          if (last) queueMicrotask(() => set.has(listener) && listener(last.value));
        }
        return () => {
          set.delete(listener);
          if (set.size === 0) topics.delete(topic);
        };
      },
    };
    return { listeners, topics, value };
  });

  // Held in a ref so a layout passing inline arrows does not tear down and
  // rebuild the polling loop on every render.
  const callbacks = useRef({ onAuthProblem, onBadges });
  useEffect(() => {
    callbacks.current = { onAuthProblem, onBadges };
  });

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cursor: string | null = null;
    /** A wake arrived while a request was in flight: ask again once it answers. */
    let pollAgain = false;
    const seenTopics = topicSeen.current;
    let backoff = LIVE_INTERVAL_MS;

    const interval = () => (listeners.size > 0 || topics.size > 0 ? LIVE_INTERVAL_MS : IDLE_INTERVAL_MS);

    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = (delay: number) => {
      clear();
      if (stopped) return;
      timer = setTimeout(poll, delay);
    };

    const poll = async () => {
      if (stopped) return;
      if (inFlight) {
        // The request in flight may predate what woke us (a page that just
        // began watching a topic is not in its ?watch=).
        pollAgain = true;
        return;
      }

      // Deliberately do NOT reschedule while hidden or offline — the listeners
      // below restart the loop on the event that makes polling useful again.
      if (document.hidden) return;
      if (!navigator.onLine) return;

      inFlight = true;
      let answered = false;
      try {
        // A topic no page watches any more is forgotten, so watching it
        // again starts from a fresh baseline instead of firing on stale state.
        for (const t of [...seenTopics.keys()]) if (!topics.has(t)) seenTopics.delete(t);
        const watch = [...topics.keys()].sort().join(",");
        const res = await fetch(watch ? `/api/sync?watch=${watch}` : "/api/sync", { cache: "no-store" });

        // Respect the limiter rather than fighting it.
        if (res.status === 429) {
          const retryAfter = Number(res.headers.get("Retry-After"));
          backoff = Math.min(
            MAX_BACKOFF_MS,
            retryAfter > 0 ? retryAfter * 1000 : backoff * 2
          );
          schedule(backoff);
          return;
        }

        if (res.status === 401 || res.status === 403) {
          callbacks.current.onAuthProblem();
          schedule(MAX_BACKOFF_MS);
          return;
        }

        if (!res.ok) throw new Error(`sync ${res.status}`);

        const data: { cursor?: string; badges?: NavBadges; topics?: Partial<Record<LiveSyncTopic, unknown>> } =
          await res.json();
        backoff = LIVE_INTERVAL_MS;

        if (data.badges && typeof data.badges === "object") callbacks.current.onBadges?.(data.badges);

        // Unlike the cursor, a topic's FIRST value is handed to the page too:
        // the page holds the value its own load was built from and compares.
        // Taking the first answer as a silent baseline lost any change that
        // landed between the page's load and that answer — e.g. the header
        // reads the load itself scheduled. After that, only changes call it.
        if (data.topics && typeof data.topics === "object") {
          for (const [topic, set] of topics) {
            const v = data.topics[topic];
            if (v === undefined) continue;
            const seen = JSON.stringify(v);
            const before = seenTopics.get(topic);
            seenTopics.set(topic, { seen, value: v });
            if (before?.seen !== seen) for (const l of [...set]) l(v);
          }
        }

        if (typeof data.cursor === "string") {
          if (cursor === null) {
            // First observation. The page loaded its own data moments ago, so
            // adopt the cursor rather than firing a redundant refetch.
            cursor = data.cursor;
          } else if (data.cursor !== cursor) {
            cursor = data.cursor;
            for (const listener of [...listeners]) listener();
          }
        }

        schedule(interval());
        answered = true;
      } catch {
        backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
        schedule(backoff);
      } finally {
        inFlight = false;
        // Only after a good answer: a 429 or an error keeps its backoff.
        const again = pollAgain && answered;
        pollAgain = false;
        if (again) schedule(0);
      }
    };

    /** Something happened that makes a check worthwhile right now. */
    const wake = () => {
      if (stopped || document.hidden || !navigator.onLine) return;
      backoff = LIVE_INTERVAL_MS;
      schedule(0);
    };
    wakeRef.current = wake;

    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    // The offline queue just drained, so the server holds writes this tab has
    // not seen yet. Dispatched by lib/offline-sync.ts.
    window.addEventListener("signex:sync-complete", wake as EventListener);

    // At once: this first answer is the session check on load, the badges, and
    // the cursor baseline the pages' own first fetch is compared against.
    schedule(0);

    return () => {
      stopped = true;
      wakeRef.current = null;
      clear();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("signex:sync-complete", wake as EventListener);
    };
  }, [listeners, topics]);

  return createElement(LiveSyncContext.Provider, { value }, children);
}

export interface UseLiveSyncOptions {
  /** Set false to suspend entirely (e.g. before a driver has signed in). */
  enabled?: boolean;
  /**
   * Follow one named topic instead of the scope's cursor: `onChange` gets the
   * topic's FIRST value once subscribed, then its value whenever any part of
   * it changes, and is NOT called when only the cursor moves. Compare the
   * first one with the stamp your own load returned.
   */
  topic?: LiveSyncTopic;
}

/** Call `onChange` whenever the caller's data moves. Needs a `LiveSyncProvider` above it. */
export function useLiveSync(
  onChange: (value?: unknown) => void,
  { enabled = true, topic }: UseLiveSyncOptions = {}
): void {
  const liveSync = useContext(LiveSyncContext);

  // Held in a ref so a caller passing an inline arrow does not resubscribe on
  // every render. Assigned in an effect rather than during render, which would
  // be a side effect in the render phase.
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    if (!enabled) return;
    if (!liveSync) {
      // A page outside the admin/driver layouts would silently never update.
      if (process.env.NODE_ENV !== "production") {
        console.error("useLiveSync needs a LiveSyncProvider above it");
      }
      return;
    }
    if (topic) return liveSync.subscribeTopic(topic, (value) => onChangeRef.current(value));
    return liveSync.subscribe(() => onChangeRef.current());
  }, [liveSync, enabled, topic]);
}
