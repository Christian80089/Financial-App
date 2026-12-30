// Service worker minimale della Financial App: rende l'app installabile
// come PWA (Chrome/Edge/Samsung Internet) e fornisce un fallback offline
// per i file statici.
//
// Strategia: network-first con fallback alla cache, SOLO per richieste GET
// same-origin non-API. Le chiamate /api/* passano sempre dalla rete:
// dati, login e sessioni non finiscono mai in cache.

const CACHE = 'financial-app-v1'

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return

  let url
  try {
    url = new URL(req.url)
  } catch {
    return
  }
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone()
          caches
            .open(CACHE)
            .then((cache) => cache.put(req, clone))
            .catch(() => {})
        }
        return res
      })
      .catch(() =>
        caches.match(req).then(
          (hit) =>
            hit ||
            new Response('Offline', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
        )
      )
  )
})
