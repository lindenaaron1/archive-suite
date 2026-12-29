/**
 * The entry points of the functions in AWS. What they call has tests of its own; here is what only they do: they let
 * nobody but the owner in, open no address of the owner at the door for services, and end with an error where AWS has
 * to try again. The store is the one in memory, so nothing is asked of AWS.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyEventV2WithJWTAuthorizer, Context, SQSEvent } from 'aws-lambda';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../core/api/app.js';
import { addConnection } from '../core/connections.js';
import { Searcher } from '../core/search/search.js';
import { allReaders, allServices } from '../core/services.js';
import { MemoryFiles, MemorySecrets, MemoryTable } from '../core/store/memory.js';
import type { Deps, Work } from '../core/store/types.js';

const OWNER = '0d4f5c2e-made-up';
const world = vi.hoisted(() => ({
  table: undefined as unknown as MemoryTable,
  files: undefined as unknown as Record<string, MemoryFiles>,
  secrets: undefined as unknown as MemorySecrets,
  started: [] as Work[],
  parameters: {} as Record<string, string>,
  /** The stores of files that the functions made, with what they were told about their rights. */
  stores: [] as Array<{ bucket: string; told: unknown }>,
}));

// The stores and AWS itself are replaced; the functions and everything else are the real ones.
vi.mock('../core/store/aws.js', () => {
  /** Hands every call on to what the test put there, so that each test begins with an empty archive. */
  const through = (get: () => object) => new Proxy({}, { get: (_t, name) => { const o = get() as Record<string | symbol, unknown>; const v = o[name]; return typeof v === 'function' ? v.bind(o) : v; } });
  return {
    DynamoTable: function DynamoTable() { return through(() => world.table); },
    S3Files: function S3Files(_client: unknown, bucket: string, told?: unknown) { world.stores.push({ bucket, told }); return through(() => world.files[bucket]); },
    ManagedSecrets: function ManagedSecrets() { return through(() => world.secrets); },
    LambdaStarter: function LambdaStarter() { return { start: async (w: Work) => void world.started.push(w) }; },
    SnsNotifier: function SnsNotifier() { return { tell: async () => undefined }; },
    parameter: (_client: unknown, name: string) => async () => {
      if (world.parameters[name] === undefined) throw Object.assign(new Error(`${name} isn't there`), { name: 'ParameterNotFound' });
      return world.parameters[name];
    },
  };
});

// CloudWatch is asked by its own client, so it is replaced too: nobody looked at the page.
vi.mock('../core/store/aws-traffic.js', () => ({ pageTraffic: () => async () => 0 }));

const lines: string[] = [];
beforeEach(() => {
  Object.assign(world, { table: new MemoryTable(), files: { archive: new MemoryFiles(), intake: new MemoryFiles(), index: new MemoryFiles() }, secrets: new MemorySecrets(), started: [], stores: [], parameters: { '/made-up/owner': OWNER, '/made-up/address': 'https://archive.example.com' } });
  for (const [k, v] of Object.entries({
    ARCHIVE_BUCKET: 'archive', INTAKE_BUCKET: 'intake', INDEX_BUCKET: 'index', TABLE: 'made-up', SECRETS_PREFIX: 'archive-suite/sample/', TOPIC: 'arn:made-up', ADDRESS_PARAM: '/made-up/address', WORK_PREFIX: 'archive-suite-sample-',
    MAIL_DOMAIN: 'archive.example.com', OWNER_PARAM: '/made-up/owner', SITE_PARAM: '/made-up/site', SIGN_IN_ISSUER: 'https://sign-in.example.com/pool', SIGN_IN_CLIENT: 'the-page', AWS_REGION: 'us-east-1',
  })) vi.stubEnv(k, v);
  lines.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => (lines.push(String(text)), true));
  return () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  };
});

const services = allServices();
const deps = () => ({ table: world.table, secrets: world.secrets, now: () => new Date() }) as unknown as Deps;
const folderConnection = () => addConnection(deps(), services.get('file-folder')!, { name: 'A folder', fields: { door: 's3' } });

type Asked = { method?: string; path: string; body?: string; base64?: boolean; headers?: Record<string, string>; claims?: Record<string, unknown> };
const event = ({ method = 'GET', path, body, base64 = false, headers = {}, claims }: Asked) =>
  ({ version: '2.0', rawPath: path, rawQueryString: '', headers, body, isBase64Encoded: base64, requestContext: { http: { method }, ...(claims ? { authorizer: { jwt: { claims, scopes: null } } } : {}) } }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer & APIGatewayProxyEventV2;
const claims = () => ({ sub: OWNER, iss: 'https://sign-in.example.com/pool', client_id: 'the-page', token_use: 'access', exp: String(Math.floor(Date.now() / 1000) + 600) });
const context = { getRemainingTimeInMillis: () => 60_000 } as Context;

describe('the function behind the page', () => {
  it('answers the owner', async () => {
    const { handler } = await import('./api.js');
    const r = await handler(event({ path: '/api/settings', claims: claims() }));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body!)).toMatchObject({ mode: 'aws', address: 'https://archive.example.com' });
  });

  it('lets nobody else in, whatever the gateway lets through, and does nothing for them', async () => {
    const { handler } = await import('./api.js');
    const change = { method: 'PUT', path: '/api/settings', body: '{"everyMinutes":60}' };
    for (const [who, c] of Object.entries({ nobody: undefined, 'somebody else': { ...claims(), sub: 'another-person' }, 'a token of another page': { ...claims(), client_id: 'another-page' }, 'a token that ran out': { ...claims(), exp: '1000' } })) {
      const r = await handler(event({ ...change, claims: c }));
      expect(r.statusCode, who).toBe(401);
      expect(JSON.parse(r.body!), who).toEqual({ error: 'Sign in first.' });
    }
    expect(world.table.rows.size).toBe(0);
    expect((await handler(event({ ...change, claims: claims() }))).statusCode).toBe(200);
    expect(world.table.rows.size).toBe(1);
  });

  it('lets nobody in as long as it can\'t look up whose the archive is', async () => {
    vi.resetModules(); // the owner of a moment ago is remembered for a minute
    const { handler } = await import('./api.js');
    delete world.parameters['/made-up/owner'];
    expect((await handler(event({ path: '/api/settings', claims: claims() }))).statusCode).toBe(503);
    expect(lines.join('')).toContain('owner-unknown');
  });
});

describe('the function for services, phones and the browser button', () => {
  it('opens none of the owner\'s addresses, also not with the owner\'s sign-in', async () => {
    const { handler } = await import('./hook.js');
    const searcher = new Searcher({ index: world.files.index, table: world.table });
    const { owner } = new App({ deps: deps(), services, readers: allReaders, searcher }).addresses();
    searcher.close();
    expect(owner.length).toBeGreaterThan(30);
    for (const name of owner) {
      const [method, path] = name.split(' ');
      expect((await handler(event({ method, path: path.replace(/:\w+/g, 'aaaaaaaaaa'), body: '{}', claims: claims() }))).statusCode, name).toBe(404);
    }
    expect(world.table.rows.size).toBe(0);
    expect((await handler(event({ path: '/api/health' }))).statusCode).toBe(200);
  });
});

describe('what the gateway hands over', () => {
  it('comes through byte for byte, with the names of the headers in small letters', async () => {
    const { requestOf } = await import('./_http.js');
    const bytes = Buffer.from([0, 255, 128, 13, 10, 7]);
    const r = requestOf(event({ method: 'POST', path: '/hook/aaaaaaaaaa', body: bytes.toString('base64'), base64: true, headers: { 'X-Signature': 'AbC' } }));
    expect(Buffer.from(r.body).equals(bytes)).toBe(true);
    expect(r.headers).toEqual({ 'x-signature': 'AbC' });
    // A signature is made over the bytes: a body that comes as text keeps every letter.
    expect(Buffer.from(requestOf(event({ method: 'POST', path: '/x', body: '{"a":"Grüße"}' })).body).toString('utf8')).toBe('{"a":"Grüße"}');
  });
  it('an answer that Lambda can\'t hand back is said in a sentence', async () => {
    const { answerOf } = await import('./_http.js');
    const r = answerOf({ status: 200, headers: {}, body: 'x'.repeat(6_000_000) });
    expect(r.statusCode).toBe(413);
    expect(JSON.parse(r.body!).error).toContain('Download it instead');
  });
});

describe('the function with the browser', () => {
  it('is told that it has no right to list the archive, and the others aren\'t', async () => {
    vi.resetModules();
    await import('./capture-browser.js');
    expect(world.stores.filter((x) => x.bucket === 'archive').map((x) => x.told)).toEqual([{ mayList: false }]);
    world.stores.length = 0;
    await import('./work.js');
    await import('./mail.js');
    const others = world.stores.filter((x) => x.bucket === 'archive').map((x) => (x.told as { mayList?: boolean } | undefined)?.mayList);
    expect(others).toEqual([undefined, undefined]);
  });
});

describe('work that failed ends with an error, so that AWS tries it again or tells the owner', () => {
  const mail = (id: string) => ({ Records: [{ ses: { mail: { messageId: id }, receipt: { recipients: ['nobody@archive.example.com'] } } }] });

  it('a journal mail that can\'t be stored', async () => {
    const { handler } = await import('./mail.js');
    await world.files.intake.put('mail/m1', Buffer.from('Subject: Lunch\r\n\r\nHello'), { type: 'message/rfc822' });
    const down = vi.spyOn(world.files.intake, 'put').mockRejectedValue(new Error('S3 is down'));
    await expect(handler(mail('m1'))).rejects.toThrow('The work stopped. The line before this one says where.');
    expect(lines.join('')).toContain('"event":"mail-error"');
    expect(await world.files.intake.head('mail/m1'), 'the mail stays where it is').toBeDefined();
    down.mockRestore();
    await handler(mail('m1'));
    expect(await world.files.intake.head('mail/m1')).toBeUndefined();
    expect(await world.files.intake.head('mail-unknown/m1.eml')).toBeDefined();
  });

  it('a file that came while its connection was at work is told again, the others are not', async () => {
    const { handler } = await import('./intake.js');
    const free = await folderConnection();
    const busy = await folderConnection();
    await world.table.change('CONNECTIONS', busy.id, { set: { runningUntil: new Date(Date.now() + 60_000).toISOString() } });
    const record = (messageId: string, key: string) => ({ messageId, body: JSON.stringify({ detail: { object: { key } } }) });
    const r = await handler({ Records: [record('one', `intake/${free.id}/a.csv`), record('two', `intake/${busy.id}/b.csv`)] } as unknown as SQSEvent);
    expect(r).toEqual({ batchItemFailures: [{ itemIdentifier: 'two' }] });
    expect(world.started).toEqual([{ do: 'capture', connection: free.id }]);
  });

  it('a minute of the clock in which a part failed; the other parts have had their turn', async () => {
    const { handler } = await import('./dispatch.js');
    const c = await folderConnection();
    await handler();
    expect(world.started).toContainEqual({ do: 'capture', connection: c.id });
    world.started.length = 0;
    const query = world.table.query.bind(world.table);
    vi.spyOn(world.table, 'query').mockImplementation(async (pk, o) => {
      if (pk === 'JOBS') throw new Error('The table is down');
      return query(pk, o);
    });
    await expect(handler()).rejects.toThrow('Parts of the clock failed: jobs.');
    expect(world.started).toContainEqual({ do: 'capture', connection: c.id });
  });

  it('a piece of work, and neither the error nor the log holds what the fault said', async () => {
    const { handler } = await import('./work.js');
    vi.spyOn(world.table, 'get').mockRejectedValue(new TypeError('Dear Kim, the key is made-up-key-1234'));
    await expect(handler({ do: 'capture', connection: 'aaaaaaaaaa' }, context)).rejects.toThrow('The work stopped. The line before this one says where.');
    const said = lines.join('');
    expect(said).toContain('"event":"work-error"');
    expect(said).toContain('TypeError');
    expect(said).not.toMatch(/Kim|made-up-key/);
  });
});

it('work ends in time to write down how far it came', async () => {
  const { budget } = await import('./_aws.js');
  expect(budget({ getRemainingTimeInMillis: () => 900_000 })).toBeLessThanOrEqual(885_000);
  expect(budget({ getRemainingTimeInMillis: () => 900_000 })).toBeGreaterThan(800_000);
  expect(budget({ getRemainingTimeInMillis: () => 5_000 })).toBeGreaterThan(0);
});
