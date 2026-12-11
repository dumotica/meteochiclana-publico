const CACHE = 'meteo-v3';  // 11-dic-2026: renovar la copia de '/' (tarjetas nuevas, playa, gráficas)
const ASSETS = ['/', '/manifest.json'];

self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
    self.skipWaiting();
});

self.addEventListener('activate', e => {
    e.waitUntil(caches.keys().then(keys =>
        Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ));
    self.clients.claim();
});

self.addEventListener('fetch', e => {
    if (e.request.url.includes('/preguntar') ||
        e.request.url.includes('/tiempo-real') ||
        e.request.url.includes('/pronostico') ||
        e.request.url.includes('/tendencias') ||
        e.request.url.includes('/resumen-matutino') ||
        /\/(hoy-extremos|anio-hidrologico|alertas-data|playa|serie|rosa|aire|datos-curiosos)\b/.test(new URL(e.request.url).pathname)) return;
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
