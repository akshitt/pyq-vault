// PYQ Vault — Online-Only Service Worker (zero device data cache)
// Replaces legacy offline-caching sw.js, purges all old pyq-vault-* caches on activate,
// and supports clean reload updates.
const SW_VERSION = 'pyq-vault-online-v1';

self.addEventListener('install', () => {
  // First-time installs activate immediately; updates wait for user reload toast.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
