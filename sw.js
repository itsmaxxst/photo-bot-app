const SHELL_CACHE = 'pe-shell-v4';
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

let bypassAiUntil = 0;

self.addEventListener('message', event => {
    const d = event.data || {};
    if (d.type === 'PE_BYPASS_AI') {
        bypassAiUntil = d.active ? (Date.now() + (d.ms || 180000)) : 0;
    }
});

function isAiAsset(urlStr) {
    return /cdn\.jsdelivr\.net\/npm\/(@mediapipe|@huggingface|@xenova|onnxruntime-web)|storage\.googleapis\.com\/mediapipe-models|huggingface\.co\/|hf\.co\//i.test(urlStr);
}

// Снимает флаг redirected без буферизации всего файла в RAM
function stripRedirectStream(res) {
    if (!res || res.type === 'opaque' || !res.redirected) return res;
    return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers)
    });
}

async function cacheUrlSafe(cache, url) {
    try {
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) {
            const buf = await res.arrayBuffer();
            await cache.put(url, new Response(buf, { status: 200, headers: new Headers(res.headers) }));
            return;
        }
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

    if (url.pathname.startsWith('/api/')) return;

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

    // Веса моделей и WASM: во время ручного скачивания пропускаем напрямую, в остальное время — Cache-First
    if (isAiAsset(req.url)) {
        if (Date.now() < bypassAiUntil) return;

        event.respondWith((async () => {
            const aiCache = await caches.open(AI_CACHE);
            const cached = await aiCache.match(req.url) || await aiCache.match(req, { ignoreSearch: true });
            if (cached) return cached;

            try {
                const tfCache = await caches.open('transformers-cache');
                const tfHit = await tfCache.match(req.url) || await tfCache.match(req, { ignoreSearch: true });
                if (tfHit) return tfHit;
            } catch (_) {}

            const net = await fetch(req);
            if (net && net.status === 200 && net.type !== 'opaque') {
                const clean = stripRedirectStream(net);
                const copyForCache = clean.clone(); // Клонируем ДО вызова put()
                event.waitUntil(aiCache.put(req.url, copyForCache).catch(() => {}));
                return clean;
            }
            return net;
        })());
        return;
    }

    if (req.mode === 'navigate') {
        event.respondWith((async () => {
            const shell = await caches.open(SHELL_CACHE);
            try {
                const fresh = await fetch(req);
                if (fresh && fresh.status === 200) {
                    const copy = fresh.clone();
                    event.waitUntil(shell.put('./index.html', copy).catch(() => {}));
                }
                return fresh;
            } catch (_) {
               return (await shell.match('./index.html', { ignoreSearch: true })) || (await shell.match('./', { ignoreSearch: true })) || Response.error();
            }
        })());
        return;
    }

    event.respondWith((async () => {
        const shell = await caches.open(SHELL_CACHE);
        const cached = await shell.match(req.url) || await shell.match(req, { ignoreSearch: true });
        const fetchPromise = fetch(req).then(net => {
            if (net && net.status === 200 && net.type !== 'opaque') {
                const clean = stripRedirectStream(net);
                const copy = clean.clone();
                shell.put(req.url, copy).catch(() => {});
                return clean;
            }
            return net;
        }).catch(() => null);

        if (cached) return cached;
        const net = await fetchPromise;
        return net || Response.error();
    })());
});
