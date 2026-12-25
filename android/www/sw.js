/* 离线外壳：首次装好后，断网也能打开（v1.1.0） */
const SHELL = "baoxiao-web-v18";
const ASSETS = ["./", "./index.html", "./app.js?v=19", "./style.css?v=19",
                "./export.js?v=19", "./ocr.js?v=19",
                "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(ASSETS)).catch(() => {}));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== SHELL).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(resp => {
      const copy = resp.clone();
      caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {});
      return resp;
    }).catch(() => caches.match("./index.html")))
  );
});
