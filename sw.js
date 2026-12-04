const C = 'mixtape-v5.4';
const SHELL = ['./', './index.html', './material.css', './shared.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './weather-badge.png'];
const shellUrls = new Set(SHELL.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(C).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key.startsWith('mixtape-') && key !== C).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const canonical = new URL(event.request.url);
  canonical.search = '';
  if (event.request.method !== 'GET' || !shellUrls.has(canonical.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(C);
    try {
      const response = await fetch(event.request, { cache: 'no-store' });
      if (response.ok && !new URL(event.request.url).search) await cache.put(canonical.href, response.clone());
      return response;
    } catch {
      return await cache.match(canonical.href) || Response.error();
    }
  })());
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'Weather', {
    body: data.body || 'Open Weather to check for updates.',
    icon: './icon-192.png',
    badge: './weather-badge.png',
    tag: data.tag,
    data: data.route,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(self.registration.scope);
  const data = event.notification.data || {};
  for (const key of ['view', 'pid', 'message', 'watch']) {
    if (typeof data[key] === 'string') target.searchParams.set(key, data[key]);
  }
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (!client.url.startsWith(self.registration.scope)) continue;
      try {
        const navigated = await client.navigate(target.href);
        if (navigated) return await navigated.focus();
      } catch {}
    }
    return self.clients.openWindow(target.href);
  })());
});
