/* 外壳走网络优先：这是局域网工具，永远在线，宁可拿不到也不给旧代码。
   缓存只作为断网时的兜底，避免"改了代码浏览器还在跑老版本"。 */
const SHELL = "baoxiao-shell-v3";
const ASSETS = ["/static/style.css", "/static/app.js", "/icon-192.png", "/icon-512.png"];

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

  const cacheable = url.pathname.startsWith("/static/")
    || url.pathname === "/icon-192.png" || url.pathname === "/icon-512.png";
  if (!cacheable) return;                       // 页面与接口一律走网络

  // 网络优先，失败再退回缓存
  e.respondWith(
    fetch(req, { cache: "no-store" }).then(resp => {
      if (resp && resp.ok) {
        const copy = resp.clone();
        caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {});
      }
      return resp;
    }).catch(() => caches.match(req))
  );
});
