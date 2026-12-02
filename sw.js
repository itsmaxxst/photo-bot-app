const SHELL_CACHE = 'pe-shell-v1';
const AI_CACHE = 'pe-ai-v1';

const SHELL_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    'https://telegram.org/js/telegram-web-app.js',
    'https://evanw.github.io/glfx.js/glfx.js',
    'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.5.13/cropper.min.css',
    'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.5.13/cropper.min.js'
];

function isAiAsset(urlStr) {
    return /cdn\.jsdelivr\.net\/npm\/(@mediapipe|@huggingface|@xenova|onnxruntime-web)|storage\.googleapis\.com\/mediapipe-models|huggingface\.co\/|hf\.co\//i.test(urlStr);
}

// Убирает флаг response.redirected (важно для Safari/WebKit при 302 редиректах Hugging Face CDN)
async function cleanResponse(res) {
    if (!res || res.type === 'opaque' || !res.redirected) return res;
    const headers = new Headers(res.headers);
    const body = await res.arrayBuffer();
    return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

async function cacheUrlSafe(cache, url) {
    try {
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) { await cache.put(url, await cleanResponse(res)); return; }
    } catch (_) {}
    try {
        const opaque = await fetch(new Request(url, { mode: 'no-cors' }));
        await cache.put(url, opaque);
    } catch (_) {}
}

self.addEventListener('install', event => {
    self.skipWaiting();
    event.waitUntil((async () => {
        const cache = await caches.open(SHELL_CACHE);
        await Promise.all(SHELL_URLS.map(u => cacheUrlSafe(cache, u)));
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => (k !== SHELL_CACHE && k !== AI_CACHE && k !== 'transformers-cache') ? caches.delete(k) : Promise.resolve()));
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);

    // API статуса подписки всегда обрабатывается клиентским кодом напрямую
    if (url.pathname.startsWith('/api/')) return;

    // Виртуальный однодоменный файл для Web Worker нейросетей (нужен для перехвата import() в авиарежиме на iOS)
    if (url.origin === self.location.origin && url.pathname.endsWith('/__vision_worker__.js')) {
        event.respondWith((async () => {
            const shell = await caches.open(SHELL_CACHE);
            const hit = await shell.match(req, { ignoreSearch: true });
            return hit || new Response('// worker not cached yet', { status: 404, headers: { 'Content-Type': 'application/javascript' } });
        })());
        return;
    }

    if (url.origin === self.location.origin && /\/icon-(192|512)\.png$/.test(url.pathname)) {
        event.respondWith((async () => {
            const shell = await caches.open(SHELL_CACHE);
            const hit = await shell.match(req, { ignoreSearch: true });
            if (hit) return hit;
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#121212"/><circle cx="256" cy="256" r="136" fill="none" stroke="#ffffff" stroke-width="28"/><circle cx="256" cy="256" r="56" fill="#ffffff"/></svg>`;
            return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
        })());
        return;
    }

    // Cache-First для всех весов нейросетей, конфигов и WASM-файлов (скачиваются 1 раз и работают вечно офлайн)
    if (isAiAsset(req.url)) {
        event.respondWith((async () => {
            const aiCache = await caches.open(AI_CACHE);
            const cached = await aiCache.match(req.url) || await aiCache.match(req);
            if (cached) return cached;

            const tfCache = await caches.open('transformers-cache');
            const tfHit = await tfCache.match(req.url) || await tfCache.match(req);
            if (tfHit) return tfHit;

            const net = await fetch(req);
            if (net && (net.ok || net.type === 'opaque')) {
                const clean = await cleanResponse(net.clone());
                event.waitUntil(aiCache.put(req.url, clean));
                return clean.clone();
            }
            return net;
        })());
        return;
    }

    // Навигация по странице (запуск иконки с экрана «Домой» в авиарежиме, в том числе с #хешем)
    if (req.mode === 'navigate') {
        event.respondWith((async () => {
            const shell = await caches.open(SHELL_CACHE);
            try {
                const fresh = await fetch(req);
                if (fresh && fresh.ok) shell.put('./index.html', fresh.clone());
                return fresh;
            } catch (_) {
                return (await shell.match('./index.html')) || (await shell.match('./')) || Response.error();
            }
        })());
        return;
    }

    // Stale-While-Revalidate для оболочки редактора и скриптов CDN
    event.respondWith((async () => {
        const shell = await caches.open(SHELL_CACHE);
        const cached = await shell.match(req.url) || await shell.match(req, { ignoreSearch: true });
        const fetchPromise = fetch(req).then(async net => {
            if (net && (net.ok || net.type === 'opaque')) {
                await shell.put(req.url, await cleanResponse(net.clone()));
            }
            return net;
        }).catch(() => null);

        if (cached) return cached;
        const net = await fetchPromise;
        return net || Response.error();
    })());
});
