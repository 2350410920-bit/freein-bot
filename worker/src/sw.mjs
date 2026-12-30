// The service worker for the freein bot app. It keeps the shell so the app opens with no
// network and says the bot is offline instead of showing a broken page. API calls are never
// cached: a stale answer would be worse than none.
export default [
  'const CACHE = "freein-bot-v2";',
  'const SHELL = ["/app", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];',
  'self.addEventListener("install", (e) => {',
  '  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => {}));',
  '});',
  'self.addEventListener("activate", (e) => {',
  '  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));',
  '});',
  'self.addEventListener("fetch", (e) => {',
  '  const req = e.request;',
  '  if (req.method !== "GET") return;',
  '  const url = new URL(req.url);',
  '  if (url.origin !== self.location.origin) return;',
  '  if (url.pathname.startsWith("/api/")) return;',
  '  if (req.mode === "navigate") {',
  '    e.respondWith(fetch(req).catch(() => caches.match("/app").then((r) => r || new Response("", { status: 503 }))));',
  '    return;',
  '  }',
  '  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {',
  '    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }',
  '    return res;',
  '  }).catch(() => caches.match("/app"))));',
  '});',
].join("\n");
