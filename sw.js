// "Service worker": permite que la app funcione sin conexión
// y que reciba fotos/enlaces compartidos desde WhatsApp u otras apps.
const CACHE = 'regalos-v107';
const FILES = ['./', 'index.html', 'amigo.html', 'styles.css', 'app.js', 'db.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('regalos', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      if (!d.objectStoreNames.contains('shared')) d.createObjectStore('shared', { autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function receiveShare(request) {
  try {
    const fd = await request.formData();
    const entry = {
      title: fd.get('title') || '',
      text: fd.get('text') || '',
      url: fd.get('url') || '',
      files: fd.getAll('files').filter(f => typeof f !== 'string'),
    };
    const db = await openDB();
    await new Promise((res, rej) => {
      const t = db.transaction('shared', 'readwrite');
      t.objectStore('shared').add(entry);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  } catch (e) { /* si falla, al menos abrimos la app */ }
  return Response.redirect('./?compartido=1', 303);
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return; // la nube (Supabase) no se guarda en caché
  if (url.pathname.includes('/descargas/')) return; // la guía y el .apk no se guardan en el móvil
  if (e.request.method === 'POST' && url.pathname.endsWith('/compartir')) {
    e.respondWith(receiveShare(e.request));
    return;
  }
  if (e.request.method !== 'GET') return;
  // Primero la red (para tener siempre la última versión). Si no hay conexión, o la web no contesta en
  // unos segundos (p. ej. bloqueos de Cloudflare durante el fútbol), la copia guardada; la red sigue
  // intentándolo por detrás y, si contesta, actualiza la copia para la próxima vez.
  const net = fetch(e.request).then(r => {
    slowUntil = 0;
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  });
  net.catch(() => { });
  e.waitUntil(net.catch(() => { }));
  e.respondWith((async () => {
    const wait = Date.now() < slowUntil ? 0 : 4000;
    const first = await Promise.race([net, new Promise(res => setTimeout(res, wait, 'lenta'))]).catch(() => 'falla');
    if (first !== 'lenta' && first !== 'falla') return first;
    if (first === 'lenta' && wait) slowUntil = Date.now() + 60000;
    const copy = await fromCache(e.request);
    return copy || net;
  })());
});

// Hasta cuándo se da la web por lenta (para no esperar 4 s en cada archivo)
let slowUntil = 0;
// Copia guardada; sin conexión, abrir la app aunque se entre por otra dirección (p. ej. ?compartido=1)
async function fromCache(req) {
  return (await caches.match(req, { ignoreSearch: true }))
    || (req.mode === 'navigate' ? (await caches.match('./', { ignoreSearch: true })) || caches.match('index.html', { ignoreSearch: true }) : undefined);
}
