/**
 * The made-up service as a real small server, for the local mode and the browser tests:
 *   /me, /messages, /files/...   what the connector "Made-up Messages" asks (key: made-up-key-1234)
 *   /page                        a long made-up web page, for the connection "Website"
 *   POST /control/add {text?}    a new message;  /control/edit {id, text};  /control/delete {id};  /control/page {text}
 */
import { createServer } from 'node:http';
import { MadeUpService } from '../../connectors/_example/service.js';
import type { FakeRequest } from '../fake.js';

export async function startMadeUp(port = 4631, key = 'made-up-key-1234'): Promise<{ address: string; service: MadeUpService; close(): Promise<void> }> {
  const service = new MadeUpService(key, 7, new Date());
  let words = 'The garden is open from nine to five.';
  const server = createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const p of req as AsyncIterable<Buffer>) parts.push(p);
      const text = Buffer.concat(parts).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      service.now = new Date();
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/robots.txt') return res.writeHead(404).end();
      if (url.pathname === '/page') {
        const rows = Array.from({ length: 80 }, (_x, i) => `<p style="height:60px">Line ${i + 1} of the made-up page.</p>`).join('');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><html lang="en"><title>A made-up garden</title><h1>A made-up garden</h1><p>${words}</p>${rows}<p>The end of the page.</p></html>`);
      }
      if (url.pathname.startsWith('/control/') && req.method === 'POST') {
        const input = JSON.parse(text || '{}') as { id?: string; text?: string };
        const what = url.pathname.slice(9);
        if (what === 'add') return json(200, service.add(new Date(), input.text));
        if (what === 'edit' && input.id) service.edit(input.id, input.text ?? 'Changed.');
        else if (what === 'delete' && input.id) service.delete(input.id);
        else if (what === 'page') words = (input.text ?? '').replace(/[<>&]/g, '');
        else return json(404, {});
        return json(200, { ok: true });
      }
      const request: FakeRequest = { method: req.method ?? 'GET', url, at: url.host + url.pathname, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers as Record<string, string>, text, json: undefined, form: {} };
      const a = service.answer(request);
      if (!a) return json(404, { error: 'nothing here' });
      res.writeHead(a.status, a.headers);
      return res.end(a.body);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(port, '127.0.0.1', ok);
  });
  return {
    address: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    service,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
