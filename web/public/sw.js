// Two small tasks of the installed app: it takes what the phone's Share menu sends and hands it to the Upload page, and
// it says so in plain words when there is no connection. It keeps no page and no message.
const SHARED = 'shared-files';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

async function takeShared(request) {
  try {
    const form = await request.formData();
    const cache = await caches.open(SHARED);
    const files = form.getAll('files').filter((f) => f instanceof File && f.size > 0);
    const words = ['title', 'text', 'url'].map((n) => form.get(n)).filter((v) => typeof v === 'string' && v.trim());
    // A shared address or text without a file becomes a small text file, so that it can be kept too.
    if (!files.length && words.length) files.push(new File([words.join('\n')], 'shared text.txt', { type: 'text/plain' }));
    // What waits already stays: another web page can send files here too, and must not take the person's own away.
    for (const [n, f] of files.entries()) {
      await cache.put(`/shared/${self.crypto.randomUUID()}`, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream', 'x-name': encodeURIComponent(f.name || `file ${n + 1}`), 'x-modified': String(f.lastModified || '') } }));
    }
    return Response.redirect('/upload?shared=1', 303);
  } catch {
    return Response.redirect('/upload?shared=failed', 303);
  }
}

// On a person's own computer it isn't the internet that is missing, and nothing goes on without the program.
const [TITLE, WORDS] = /^(localhost|127\.|\[?::1)/.test(self.location.hostname)
  ? ['Archive Suite isn\'t running', 'It was stopped on this computer. Start it again with "npm run local", then open this page again. Nothing is copied until then.']
  : ['There is no connection', 'Your archive can\'t be reached right now. Check your internet and open the page again. Nothing is lost: copying goes on without this page.'];
const NO_CONNECTION = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Archive Suite</title>
<body style="margin:0;font:15px/1.5 system-ui,sans-serif;background:#f3f3f3;color:#181818"><main style="max-width:420px;margin:15vh auto 0;padding:24px;background:#fff;border-radius:20px">
<h1 style="margin:0 0 8px;font-size:20px;font-weight:600;color:#03234d">${TITLE}</h1><p>${WORDS}</p>
<p><a href="" style="color:#0250d9">Try again</a></p></main>`;

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/upload/shared' && e.request.method === 'POST') return e.respondWith(takeShared(e.request));
  if (e.request.mode === 'navigate' && e.request.method === 'GET') {
    e.respondWith(fetch(e.request).catch(() => new Response(NO_CONNECTION, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })));
  }
});
