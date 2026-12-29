/** The smallest part of a web server the program needs: addresses with names in them, JSON in and out, plain errors. */
import { FieldsWrong } from '../connections.js';
import { logError } from '../context.js';
import { Problem, type HookReply } from '../contract.js';
import type { Deps } from '../store/types.js';

export interface ApiRequest {
  readonly method: string;
  /** Without the query, as it came: "/api/items/abc". */
  readonly path: string;
  readonly query: URLSearchParams;
  /** Names in small letters. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}
export type ApiReply = HookReply;

export interface Call {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  /** The body as an object; {} if there is none. */
  readonly input: Record<string, any>;
  readonly request: ApiRequest;
}

/** An answer with a status of its own. */
export class Status {
  constructor(readonly status: number, readonly body?: unknown) {}
}
export type Handler = (c: Call) => Promise<unknown>;
export type Routes = Readonly<Record<string, Handler>>;

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
export const reply = (status: number, body?: unknown, headers: Record<string, string> = {}): ApiReply => (body === undefined ? { status, headers: { 'cache-control': 'no-store', ...headers } } : { status, headers: { ...HEADERS, ...headers }, body: JSON.stringify(body) });

const STATUS: Partial<Record<Problem['kind'], number>> = { gone: 404, signature: 401, limit: 503 };

/** "GET /api/items/:id" to a pattern. */
interface Route {
  readonly method: string;
  readonly name: string;
  readonly parts: readonly string[];
  readonly handler: Handler;
}

export class Router {
  private readonly routes: Route[];
  constructor(private readonly deps: Pick<Deps, 'log' | 'now'>, routes: Routes) {
    // Fixed words come before names, so that "/api/items/counts" isn't taken for an item.
    this.routes = Object.entries(routes)
      .map(([name, handler]) => ({ method: name.split(' ')[0], name, parts: name.split(' ')[1].split('/').slice(1), handler }))
      .sort((a, b) => a.parts.filter((p) => p.startsWith(':')).length - b.parts.filter((p) => p.startsWith(':')).length);
  }

  /** Every address this answers at, as it was written: "GET /api/items/:id". */
  names(): string[] {
    return this.routes.map((r) => r.name);
  }

  async handle(request: ApiRequest): Promise<ApiReply> {
    const started = Date.now();
    const parts = request.path.replace(/\/+$/, '').split('/').slice(1);
    const fits = this.routes.filter((r) => r.parts.length === parts.length && r.parts.every((p, i) => p.startsWith(':') || p === parts[i]));
    const route = fits.find((r) => r.method === request.method);
    if (!route) return reply(fits.length ? 405 : 404, { error: 'There is nothing at this address.' });
    let answer: ApiReply;
    try {
      const params: Record<string, string> = {};
      route.parts.forEach((p, i) => {
        if (p.startsWith(':')) params[p.slice(1)] = decode(parts[i]);
      });
      const out = await route.handler({ params, query: request.query, input: readJson(request), request });
      answer = out instanceof Status ? reply(out.status, out.body) : out === undefined ? reply(204) : reply(200, out);
    } catch (err) {
      answer = this.failed(err);
    }
    this.deps.log({ event: 'request', route: route.name, status: answer.status, ms: Date.now() - started });
    return answer;
  }

  private failed(err: unknown): ApiReply {
    if (err instanceof FieldsWrong) return reply(400, { error: err.message, fields: err.fields });
    if (err instanceof Problem) return reply(STATUS[err.kind] ?? 400, { error: err.message, ...(err.kind === 'signature' ? { now: this.deps.now().toISOString() } : {}) });
    this.deps.log({ event: 'request-error', ...logError(err) });
    return reply(500, { error: 'Something went wrong inside the program. Try it once more.' });
  }
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new Problem('gone', 'There is nothing at this address.');
  }
}

function readJson(r: ApiRequest): Record<string, any> {
  if (!r.body.length || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) return {};
  try {
    const o = JSON.parse(Buffer.from(r.body).toString('utf8')) as unknown;
    if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, any>;
  } catch {
    // told below
  }
  throw new Problem('format', 'The request is not a JSON object.');
}
