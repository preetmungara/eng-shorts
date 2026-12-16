self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function isCatalog(url) {
  return url.pathname.endsWith('/articles.json') || /\/shorts\/[^/]+\.json$/.test(url.pathname);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.endsWith('/sw.js')) return;
  const cachePromise = caches.open('eng-shorts');
  if (isCatalog(url)) {
    e.respondWith(cachePromise.then(async (cache) => {
      try {
        const res = await fetch(req);
        if (res.ok) await cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req)) ?? Response.error();
      }
    }));
    return;
  }
  const networkPromise = cachePromise.then(async (cache) => {
    try {
      const res = await fetch(req);
      if (res.ok) await cache.put(req, res.clone());
      return res;
    } catch {
      return null;
    }
  });
  e.waitUntil(networkPromise.then(() => {}));
  e.respondWith(cachePromise.then((cache) => cache.match(req)).then((hit) => hit || networkPromise.then((res) => res ?? Response.error())));
});
