// InkBeam Web (formerly Desk) works offline (lessons made on this computer): the page and its files are kept here. Each is fetched
// fresh when the internet is there (so updates arrive at once) and taken from the copy when it isn't.
// Only Desk's own files: every other page on inkbeam.app goes straight to the network as before.
const CACHE = "inkbeam-desk-v12";
const FILES = ["web", "web.html", "desk", "desk.html", "desk.js", "relay.js", "favicon.svg", "desk.webmanifest",
  "fonts/inter-regular.woff", "fonts/inter-semibold.woff", "fonts/inter-bold.woff", "images/desk-192.png"];
const PDF = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("inkbeam-desk") && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const mine = u.origin === location.origin && FILES.some(f => u.pathname.endsWith("/" + f));
  const pdf = u.href.startsWith(PDF);
  if (!mine && !pdf) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    if (pdf) {   // the PDF reader never changes at this address: kept once fetched
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r;
    }
    try { const r = await fetch(e.request, { cache: "no-cache" }); if (r.ok) c.put(e.request, r.clone()); return r; }
    catch (err) { return (await c.match(e.request, { ignoreSearch: true })) || (u.pathname.endsWith("/web") ? c.match("web.html") : u.pathname.endsWith("/desk") ? c.match("desk.html") : Response.error()); }
  })());
});
