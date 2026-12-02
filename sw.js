const VERSION = 'edulift-voice-v3';
const ASSETS = [
  './', './index.html', './app.css', './app.js', './config.js', './manifest.webmanifest', './encoder.js', './lame.min.js', './asr-worker.js', './drive-uploader.gs',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'
];
const SHARE_CACHE = 'shared-files';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('edulift-voice-') && k !== VERSION).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // 갤러리 '공유' → 이 앱으로 전달된 동영상 받기 (안드로이드)
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const files = form.getAll('video').filter((f) => f && f.size);
      const cache = await caches.open(SHARE_CACHE);
      const keys = await cache.keys();
      await Promise.all(keys.map((k) => cache.delete(k)));
      await Promise.all(files.map((f, i) => cache.put(
        new Request(`./shared/${i}`),
        new Response(f, { headers: {
          'Content-Type': f.type || 'video/mp4',
          'X-File-Name': encodeURIComponent(f.name || `video-${i + 1}.mp4`)
        } })
      )));
      return Response.redirect('./?shared=' + files.length, 303);
    })());
    return;
  }

  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  // 앱 파일: 캐시 우선, 백그라운드에서 갱신 (음성 인식 엔진 vendor/ 파일은 처음 사용할 때 캐시)
  e.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const cached = await cache.match(e.request, { ignoreSearch: true });
      const network = fetch(e.request).then((res) => {
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
