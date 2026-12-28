'use strict';

/**
 * ReferenceStudio iPad v4.6 Service Worker
 * - App shell (HTML / config / manifest): Network-first with offline fallback
 * - Local JS / static assets: Stale-while-revalidate (with ignoreSearch fallback)
 * - Version-pinned CDNs (PDF.js / pdf-lib / CMap / standard_fonts): Cache-first
 * - Google OAuth / Drive API hosts: Always bypass
 */

const SHELL_CACHE = 'refstudio-ipad-v4.6';
const CDN_CACHE = 'refstudio-cdn-3.11.174-1.17.1';

const SHELL_ASSETS = [
  './',
  './index.html',
  './ipad.html',
  './manifest.json',
  './config.js',
  './core.js?v=4.6',
  './drive_sync.js?v=4.6',
  './offline_store.js?v=4.6',
  './ink_engine.js?v=4.6'
];

const PINNED_CDN_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js'
];

const BYPASS_HOSTS = [
  'accounts.google.com',
  'googleapis.com',
  'googleusercontent.com',
  'gstatic.com'
];

const CACHEABLE_CDN_HOSTS = [
  'cdnjs.cloudflare.com',
  'unpkg.com',
  'cdn.jsdelivr.net'
];

function shouldBypass(url) {
  return BYPASS_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h));
}

function isCacheableCdn(url) {
  return CACHEABLE_CDN_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await Promise.allSettled(
      SHELL_ASSETS.map((u) => shell.add(new Request(u, { cache: 'reload' })))
    );

    const cdn = await caches.open(CDN_CACHE);
    await Promise.allSettled(
      PINNED_CDN_ASSETS.map(async (u) => {
        const hit = await cdn.match(u);
        if (hit) return;
        try {
          const res = await fetch(u, { mode: 'cors' });
          if (res && res.ok) {
            await cdn.put(u, res);
            return;
          }
        } catch (_) {
          // Fall through to default fetch (opaque fallback)
        }
        const fb = await fetch(u);
        if (fb && (fb.ok || fb.type === 'opaque')) {
          await cdn.put(u, fb);
        }
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => {
      if ((k.startsWith('refstudio-ipad-') || k.startsWith('refstudio-ipad-offline-')) && k !== SHELL_CACHE) {
        return caches.delete(k);
      }
      if (k.startsWith('refstudio-cdn-') && k !== CDN_CACHE) {
        return caches.delete(k);
      }
      return Promise.resolve();
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (shouldBypass(url)) return;

  // Version-pinned external CDN assets (PDF.js, pdf-lib, CMap, standard_fonts)
  if (isCacheableCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && (res.ok || res.type === 'opaque')) {
        cache.put(req, res.clone());
      }
      return res;
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Navigation, HTML, config.js, manifest.json -> Network-first
  const isNavOrDynamic =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('/config.js') ||
    url.pathname.endsWith('/manifest.json');

  if (isNavOrDynamic) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          cache.put(req, res.clone());
        }
        return res;
      } catch (_) {
        return (
          (await cache.match(req)) ||
          (await cache.match(req, { ignoreSearch: true })) ||
          (req.mode === 'navigate'
            ? (await cache.match('./ipad.html')) || (await cache.match('./index.html'))
            : undefined) ||
          new Response('Offline', { status: 503, statusText: 'Offline' })
        );
      }
    })());
    return;
  }

  // Local static JS / CSS / icons -> Stale-while-revalidate
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }));
    const networkPromise = fetch(req)
      .then((res) => {
        if (res && res.ok) {
          cache.put(req, res.clone());
        }
        return res;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(networkPromise);
      return cached;
    }
    const net = await networkPromise;
    return net || new Response('Offline', { status: 503, statusText: 'Offline' });
  })());
});
