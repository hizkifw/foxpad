/// <reference lib="webworker" />
/**
 * Foxpad service worker (built to /sw.js by the `foxpad-sw` plugin in vite.config.ts).
 * - Precache: the app shell ("/") + every built asset + public files, injected at build time with a build hash,
 *   so the app launches offline right after the first visit.
 * - Runtime: cache-first for hashed /assets/*, network-first (3s timeout) with cached-shell fallback for
 *   navigations, stale-while-revalidate for other same-origin GETs. /api/*, /p/*, /s/* are never touched.
 * Must not use imports: it is emitted as a classic script.
 */

declare const self: ServiceWorkerGlobalScope;
declare const __FP_BUILD__: string;
declare const __FP_PRECACHE__: string[];

const PREFIX = "foxpad-";
const PRECACHE = `${PREFIX}precache-${__FP_BUILD__}`;
const RUNTIME = `${PREFIX}runtime-${__FP_BUILD__}`;
const SHELL = "/";
const BYPASS = /^\/(api|p|s)(\/|$)/;
const NAV_TIMEOUT_MS = 3000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(PRECACHE);
      await cache.addAll(__FP_PRECACHE__.map((url) => new Request(url, { cache: "reload" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([PRECACHE, RUNTIME]);
      for (const key of await caches.keys()) {
        if (key.startsWith(PREFIX) && !keep.has(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || BYPASS.test(url.pathname)) return;
  if (url.pathname === "/sw.js") return;

  if (req.mode === "navigate") {
    event.respondWith(navigate(req));
  } else if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(req));
  } else {
    event.respondWith(staleWhileRevalidate(req, event));
  }
});

async function navigate(req: Request): Promise<Response> {
  const network = fetch(req);
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), NAV_TIMEOUT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    if (res && (res.ok || res.status < 500)) return res;
  } catch {
    // offline: fall through to the cached shell
  }
  const cached = (await caches.match(SHELL, { cacheName: PRECACHE })) ?? (await caches.match(SHELL));
  if (cached) return cached;
  return network; // nothing cached yet: wait for the network after all
}

async function cacheFirst(req: Request): Promise<Response> {
  const cached = await caches.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok) {
    const copy = res.clone();
    void caches.open(RUNTIME).then((c) => c.put(req, copy));
  }
  return res;
}

async function staleWhileRevalidate(req: Request, event: FetchEvent): Promise<Response> {
  const cached = await caches.match(req);
  const update = fetch(req)
    .then(async (res) => {
      if (res.ok && res.type === "basic") await (await caches.open(RUNTIME)).put(req, res.clone());
      return res;
    })
    .catch(() => undefined);
  if (cached) {
    event.waitUntil(update);
    return cached;
  }
  return (await update) ?? Response.error();
}

export {};
