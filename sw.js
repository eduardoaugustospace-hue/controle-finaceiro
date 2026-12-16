/* Service worker do Controle Financeiro (PWA).
   Estratégia: HTML sempre network-first (nunca serve versão velha travada);
   assets estáticos e CDNs em stale-while-revalidate para abrir rápido/offline;
   API/Supabase NUNCA cacheados, para não mostrar saldo velho como atual. */
const CACHE = 'fin-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/api/icon?size=192',
  '/api/icon?size=512',
  '/api/icon?size=maskable',
  '/api/icon?size=180'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const CDN = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Dados nunca vêm do cache: Supabase e API sempre da rede.
  if (url.hostname.endsWith('.supabase.co') || (url.pathname.startsWith('/api/') && url.pathname !== '/api/icon')) return;

  // Navegação/HTML: rede primeiro, cache só como reserva offline.
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    e.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Assets próprios e CDNs do app shell: cache primeiro, atualiza em segundo plano.
  if (url.origin === self.location.origin || CDN.includes(url.hostname)) {
    e.respondWith(
      caches.match(req).then(hit => {
        const net = fetch(req).then(res => {
          if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CACHE).then(c => c.put(req, copy));
          }
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    );
  }
});
