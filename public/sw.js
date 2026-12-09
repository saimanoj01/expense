// Nidhi service worker.
// The two placeholders below are replaced at build time by the `expenseSwPrecache()`
// Vite plugin (scripts/swPrecache.mjs). Unbuilt, this file stays valid JS and falls back
// to the core shell list.
const PRECACHE = self.__EXPENSE_PRECACHE__ || [];
const BUILD_ID = '__EXPENSE_BUILD_ID__';
const SHELL_PREFIX = 'expense-shell-';
const SHELL_CACHE = SHELL_PREFIX + BUILD_ID;

const scopeUrl = new URL('./', self.registration.scope);
const INDEX_URL = new URL('index.html', scopeUrl).toString();
const ASSETS_PREFIX = new URL('assets/', scopeUrl).toString();
const CORE_SHELL_FILES = [
  'index.html',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
];

// Precache URLs are scope-relative, so one build works under both './' and '/expense/'.
const PRECACHE_URLS = Array.from(
  new Set(
    [scopeUrl.toString()].concat(
      (PRECACHE.length ? PRECACHE : CORE_SHELL_FILES).map(file =>
        new URL(file, scopeUrl).toString()
      )
    )
  )
);

// Tiny inline offline fallback — no external assets.
const OFFLINE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  "<title>You're offline · Nidhi</title><style>" +
  'html,body{margin:0;height:100%;background:#0B0C0F;color:#EDEEF1;' +
  'font-family:Inter,ui-sans-serif,system-ui,sans-serif}' +
  'body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}' +
  'main{background:#131418;border:1px solid rgba(232,193,112,0.22);border-radius:16px;padding:28px;max-width:420px;text-align:center}' +
  'h1{font-size:20px;margin:0 0 12px}p{color:#9DA0A8;line-height:1.5;margin:0 0 20px}' +
  'button{font:inherit;background:#EDEEF1;color:#0B0C0F;border:0;border-radius:12px;' +
  'padding:10px 20px;font-weight:600;cursor:pointer}</style></head><body>' +
  '<main data-testid="sw-offline-page"><h1>You\'re offline</h1>' +
  "<p>Nidhi will open as soon as you're back online. Your ledger is safe in your Google Sheet.</p>" +
  '<button type="button" onclick="location.reload()">Try Again</button></main></body></html>';

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function putInShell(request, response) {
  if (response && response.ok && response.type === 'basic') {
    const copy = response.clone();
    caches
      .open(SHELL_CACHE)
      .then(cache => cache.put(request, copy))
      .catch(() => {});
  }
  return response;
}

function isShellNavigationUrl(url) {
  const href = url.href.split('#')[0].split('?')[0];
  return href === scopeUrl.toString() || href === INDEX_URL;
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      // Bypass the HTTP cache so a fresh worker never precaches a stale index.html
      // (e.g. GitHub Pages max-age=600 right after a deploy).
      .then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => {
        // Activate immediately on first install. On updates, stay waiting until the user
        // clicks Reload (SKIP_WAITING) or closes all tabs so React.lazy chunks for an
        // open tab remain cached until reload.
        if (!self.registration.active) {
          return self.skipWaiting();
        }
      })
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key.startsWith(SHELL_PREFIX) && key !== SHELL_CACHE)
            .map(key => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Hard bypass for all cross-origin requests (Google OAuth, Sheets/Drive APIs, Gemini, Fonts).
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never intercept sw.js itself so update checks always reach the network.
  if (url.pathname.endsWith('/sw.js')) {
    return;
  }

  // Network-first for HTML navigations so fresh builds deploy promptly, then cached shell,
  // then the inline offline page. Never resolves to undefined.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          const type = (response && response.headers && response.headers.get('content-type')) || '';
          if (response && response.ok && isShellNavigationUrl(url) && type.includes('text/html')) {
            const copy = response.clone();
            caches
              .open(SHELL_CACHE)
              .then(cache => cache.put(INDEX_URL, copy))
              .catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(INDEX_URL).then(hit => hit || offlineResponse()))
        .catch(() => offlineResponse())
    );
    return;
  }

  // Only same-origin requests inside the app scope are handled below.
  if (!url.href.startsWith(scopeUrl.toString())) {
    return;
  }

  // Hashed build assets (including React.lazy chunks): cache-first, then network.
  if (url.href.startsWith(ASSETS_PREFIX)) {
    event.respondWith(
      caches
        .match(request)
        .then(hit => hit || fetch(request).then(response => putInShell(request, response)))
        .catch(() => Response.error())
    );
    return;
  }

  // Other static files (manifest, icons): stale-while-revalidate.
  event.respondWith(
    caches
      .match(request)
      .then(cached => {
        const networkFetch = fetch(request)
          .then(response => putInShell(request, response))
          .catch(() => cached || Response.error());
        return cached || networkFetch;
      })
      .catch(() => Response.error())
  );
});
