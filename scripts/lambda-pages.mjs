/** Runs inside the image of Lambda, started by scripts/test-lambda.mjs. Opens made-up pages with the page class of the built function. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pages, start } from '/var/task/index.mjs';

const cookies = [];
const parts = Array.from({ length: 12 }, (_x, i) => `<div style="height:1000px;background:rgb(${i * 20},0,200)">Part ${i}</div>`).join('');
const server = createServer((q, s) => {
  if (q.url === '/data') return void s.writeHead(200, { 'content-type': 'application/json' }).end('{"word":"fetched"}');
  cookies.push(q.headers.cookie);
  s.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'seen=yes' }).end(`<!doctype html><title>Page ${q.url}</title><body style="margin:0">${parts}<script>fetch('/data').then((r) => r.json()).then((x) => document.body.append('made by the script and ' + x.word))</script>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const at = `http://127.0.0.1:${server.address().port}`;

// As the function starts it, but for the address: the page lies in this container.
const here = new pages.constructor(async () => ({ ...(await start()), allowLocal: true }));
/** The height of a PNG stands in its first bytes. */
const heightOf = (png) => Buffer.from(png).readUInt32BE(20);

async function look(name) {
  const began = Date.now();
  const p = await here.open(`${at}/${name}`);
  assert.equal(p.status, 200);
  assert.equal(p.title, `Page /${name}`);
  assert.match(p.text, /Part 11/);
  assert.match(p.text, /made by the script and fetched/);
  assert.ok(heightOf(p.picture.data) >= 12_000, `the picture is ${heightOf(p.picture.data)} high`);
  assert.equal(Buffer.from(p.pdf.data.subarray(0, 5)).toString(), '%PDF-');
  assert.deepEqual([...p.warc.data.subarray(0, 2)], [0x1f, 0x8b]);
  console.log(`ok  ${name}: picture ${p.picture.data.length} bytes, PDF ${p.pdf.data.length}, WARC ${p.warc.data.length}, ${Date.now() - began} ms, ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB in this process`);
}

try {
  // One after the other, as a run of a connection does it, and with nothing left of the page before.
  for (const name of ['first', 'second', 'third', 'fourth']) await look(name);
  assert.deepEqual(cookies.filter(Boolean), [], 'a cookie of one page was sent with the next');
  // The function itself never opens a page on this computer.
  await assert.rejects(pages.open(`${at}/first`), (err) => err.kind === 'setup');
  console.log('ok  an address on this computer is refused');
  await pages.close();
  await here.close();
  process.exit(0);
} catch (err) {
  console.error(err);
  process.exit(1);
}
