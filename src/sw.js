// Service worker: o app abre no carro sem internet.
//
// Estratégia: responde do cache na hora e atualiza o cache em segundo plano
// (stale-while-revalidate). Sem número de versão pra lembrar de subir a cada
// deploy: a versão nova chega sozinha na abertura seguinte. O preço é uma
// abertura com a versão anterior depois de cada deploy — aceitável aqui, e
// melhor que esperar a rede (que no carro pode nem existir) antes de abrir.
//
// /api/ nunca passa pelo cache (backend de firmware, só em dev por enquanto).
const CACHE = 'efi';

// O mínimo pra abrir offline na primeira vez; o resto entra no cache
// conforme é usado. Só arquivos que existem em produção (a tela de firmware
// não vai pra imagem).
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/style.css',
  'img/favicon.svg',
  'img/icon-192.png',
  'js/app.js',
  'js/alerts.js',
  'js/background.js',
  'js/carApi.js',
  'js/dashboard.js',
  'js/deviceLink.js',
  'js/diag.js',
  'js/elm327.js',
  'js/fuelTrip.js',
  'js/lambdaChart.js',
  'js/logWorker.js',
  'js/mslLogger.js',
  'js/obdPoller.js',
  'js/odometer.js',
  'js/serial.js',
  'js/speeduino.js',
  'js/usbSerial.js',
  'js/version.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      return network;
    }),
  );
});
