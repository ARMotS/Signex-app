/**
 * Signex Service Worker — powered by Serwist.
 *
 * Handles:
 * - Precaching of Next.js build assets (auto-injected by @serwist/next)
 * - Runtime caching strategies for API calls, pages, and static assets
 * - Background sync for offline signature operations
 */

import { defaultCache } from "@serwist/next/worker";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { Serwist, CacheFirst, NetworkFirst, NetworkOnly, StaleWhileRevalidate, ExpirationPlugin } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: WorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    // A customer's delivery link (older courier emails) — never from a cache:
    // the page carries a secret token.
    {
      matcher: ({ url }) => /^\/(api\/public\/)?delivery\//.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // A printed or exported trip sheet — never from a cache: a copy up to a
    // day old printed as the run the driver takes out is worse than no sheet.
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/trip-sheet/export/"),
      handler: new NetworkOnly(),
    },
    // A month-end report — never from a cache: it reads several branches and
    // can take past the catch-all's 10s timeout, which would answer with a
    // copy up to a day old, figures and all, as if current.
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/reports/"),
      handler: new NetworkOnly(),
    },
    // A collection slip — never from a cache: it is the collection as it
    // stands, and an old copy would send a driver for items since changed.
    {
      matcher: ({ url }) => /^\/api\/collections\/[^/]+\/slip$/.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // The office's lists — network first with NO timeout. Slow is not offline:
    // with the 10s timeout below, a big invoice folder that took 11s to list
    // was answered from the cache instead — a copy up to a day old, shown as
    // current, totals and all. The cache still answers when the network fails.
    // The invoice picker reads the same folder.
    {
      matcher: ({ url }) =>
        /^\/api\/(invoices|invoices\/picker|collections|credit-notes|courier|dashboard|exceptions)$/.test(url.pathname),
      handler: new NetworkFirst({
        cacheName: "signex-api-cache",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 24 * 60 * 60, // 1 day
          }),
        ],
      }),
    },
    // API calls — network first with 10s timeout, cache fallback
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/"),
      handler: new NetworkFirst({
        cacheName: "signex-api-cache",
        networkTimeoutSeconds: 10,
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 24 * 60 * 60, // 1 day
          }),
        ],
      }),
    },
    // Static assets — cache first, long expiry
    {
      matcher: ({ url }) =>
        /\.(png|jpg|jpeg|svg|gif|webp|ico|woff2?)$/.test(url.pathname),
      handler: new CacheFirst({
        cacheName: "signex-static-assets",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 200,
            maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
          }),
        ],
      }),
    },
    // Entry points — always network first.
    //
    // /login is the one sign-in for every role; / and the retired driver PIN
    // pages (/select, /select/<slug>) now redirect to it. These must never be
    // served from a stale cache: a phone that cached the old PIN sign-in would
    // otherwise keep showing it, and auth entry points are the last place a
    // day-old response is acceptable. v3: drivers moved to username + password.
    {
      matcher: ({ url }) => /^\/((select|login)(\/|$)|$)/.test(url.pathname),
      handler: new NetworkFirst({
        cacheName: "signex-entry-v3",
        networkTimeoutSeconds: 10,
        plugins: [
          new ExpirationPlugin({
            maxEntries: 10,
            maxAgeSeconds: 60 * 60, // 1 hour
          }),
        ],
      }),
    },
    // Remaining app pages — stale-while-revalidate.
    //
    // Cache name is versioned: renaming it discards entries written by an earlier
    // deployment instead of revalidating them, which is what lets a route added
    // after a phone last loaded the app actually resolve.
    //
    // BUMP THIS WHENEVER A DRIVER-FACING PAGE CHANGES MEANINGFULLY. Under
    // stale-while-revalidate a phone serves the cached page first and only picks
    // up the new one on the load AFTER that, so a behavioural change appears not
    // to have deployed at all. v3: the signature screen lost its send-email
    // button when confirmations became automatic, and drivers kept seeing — and
    // pressing — the old one. v4: "Switch Driver" (a link to the retired /select)
    // became Sign out. v5: the run sheet lists a builder collection's items and notes.
    {
      matcher: ({ url }) =>
        /^\/(dashboard|run|sign|drivers|contacts|invoices|settings|trip-sheet|backups|users)/.test(
          url.pathname
        ),
      handler: new StaleWhileRevalidate({
        cacheName: "signex-pages-v5",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 30,
            maxAgeSeconds: 24 * 60 * 60, // 1 day
          }),
        ],
      }),
    },
    // Default cache rules from Serwist for everything else
    ...defaultCache,
  ],
});

serwist.addEventListeners();

/**
 * Drop runtime caches this service worker no longer uses.
 *
 * Serwist's precache is versioned automatically, but runtime caches are not — a
 * renamed cache leaves the old one on disk, still holding responses from an
 * earlier deployment. Without this, a phone that cached the old driver PIN
 * sign-in would keep serving it after drivers moved to username + password.
 *
 * Anything not named here is deleted on activation. With skipWaiting and
 * clientsClaim already set, that happens on the user's next load.
 */
const EXPECTED_RUNTIME_CACHES = new Set([
  "signex-api-cache",
  "signex-static-assets",
  "signex-entry-v3",
  "signex-pages-v5",
]);

self.addEventListener("activate", (event) => {
  (event as ExtendableEvent).waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              name.startsWith("signex-") && !EXPECTED_RUNTIME_CACHES.has(name)
          )
          .map((name) => caches.delete(name))
      );
    })()
  );
});
