const VERSION = 'edulift-voice-v19';
const ASSETS = [
  './', './index.html', './app.css', './app.js', './config.js', './manifest.webmanifest', './encoder.js', './lame.min.js', './asr-worker.js',
  './icon-192.png', './icons/drive.png', './icons/classroom.png', './icons/docs.png', './icons/share.png', './icons/save.png', './icons/save-white.png', './icons/trace.png', './logo-edulift-black.png', './logo-edulift-white.png', './logo-edulift-tagline-black.png', './logo-edulift-tagline-white.png', './badge-google-cloud-partner.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'
];
const SHARE_CACHE = 'shared-files';

self.addEventListener('install', (e) => {
  // cache: 'reload' — 브라우저의 HTTP 캐시(최대 10분)를 건너뛰고 서버에서 새로 받기
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('edulift-voice-') && k !== VERSION).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

// 브라우저 메모리 캐시가 예전 파일을 다시 쓰지 않도록 표시
function noStore(res) {
  if (!res || res.type === 'opaque') return res;
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'no-cache');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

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

  const cacheFirst = /\/vendor\/|lame\.min\.js$|\.png$/.test(url.pathname);

  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const cached = await cache.match(e.request, { ignoreSearch: true });
    // 큰 엔진 파일·아이콘: 캐시 우선 (처음 쓸 때 저장)
    if (cacheFirst && cached) return cached;
    // 화면·코드: 인터넷이 되면 항상 최신 버전, 안 되면 저장된 버전
    const net = fetch(e.request, { cache: 'no-cache' }).then((res) => {
      if (res.ok) cache.put(e.request, res.clone());
      return noStore(res);
    });
    if (!cached) return net;
    // 4초 안에 응답이 없으면(느린 인터넷) 저장된 버전으로 먼저 보여 주기
    const slow = new Promise((r) => setTimeout(() => r(cached), 4000));
    return Promise.race([net.catch(() => noStore(cached.clone())), slow.then((c) => noStore(c.clone()))]);
  }));
});
