/**
 * What each function does with files, keys, notices and other functions, held against the rights its role has in the
 * built template. In AWS a missing right shows only when the line that needs it runs; the local mode and the other
 * tests know no rights at all. Here the main ways through the program are gone once, each step with the rights of the
 * function it runs in, and every call without a right is written down.
 */
import { Template } from 'aws-cdk-lib/assertions';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import example from '../../connectors/_example/index.js';
import { MadeUpService } from '../../connectors/_example/service.js';
import { App } from '../../core/api/app.js';
import type { ApiReply, ApiRequest } from '../../core/api/router.js';
import { mailsOf, takeJournalMail } from '../../core/mail-door.js';
import { Searcher } from '../../core/search/search.js';
import { allReaders, allServices } from '../../core/services.js';
import type { PagePicture } from '../../core/browser-page.js';
import type { Deps, Files, Work } from '../../core/store/types.js';
import { Bench } from '../../core/testkit.js';
import { signDevice } from '../../core/webhook.js';
import { dispatch, filesArrived, runWork } from '../../core/work.js';
import { makeSuite } from '../lib/suite.js';

const folder = mkdtempSync(path.join(tmpdir(), 'archive-rights-'));
const FUNCTIONS = ['api', 'hook', 'dispatch', 'capture', 'capture-browser', 'index', 'read-text', 'work', 'intake', 'mail'] as const;
type Fn = (typeof FUNCTIONS)[number];
for (const f of FUNCTIONS) {
  mkdirSync(path.join(folder, f));
  writeFileSync(path.join(folder, f, 'index.mjs'), '// a stand-in for the test\n');
}
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
type Statement = { Action: string | string[]; Resource: unknown };

/** The statements of each function's role, out of the built templates. */
function roles(): Record<Fn, Statement[]> {
  const suite = makeSuite({ name: 'second', region: 'eu-central-1', email: 'owner@example.com', mailDomain: 'archive.example.com' }, { functions: folder });
  const policies = (['capture', 'intake', 'api'] as const).flatMap((k) => Object.entries(Template.fromStack(suite[k]).toJSON().Resources as Record<string, { Type: string; Properties: any }>).filter(([, r]) => r.Type === 'AWS::IAM::Policy'));
  const id = (f: Fn) => f.replace(/(^|-)(\w)/g, (_m, _h, c: string) => c.toUpperCase());
  return Object.fromEntries(FUNCTIONS.map((f) => [f, policies.filter(([name]) => name.startsWith(`${id(f)}Role`)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Statement[])])) as Record<Fn, Statement[]>;
}

const all = allServices({ demo: true });
const BUCKET = { archive: /ExportsOutput(FnGetAtt|Ref)Archive[0-9A-F]{8}/, intake: /ExportsOutput(FnGetAtt|Ref)Intake[0-9A-F]{8}/, index: /ExportsOutput(FnGetAtt|Ref)Index[0-9A-F]{8}/ } as const;
const FILE_ACTION: Readonly<Record<string, string>> = { put: 's3:PutObject', startParts: 's3:PutObject', uploadLink: 's3:PutObject', partLink: 's3:PutObject', finishParts: 's3:PutObject', dropParts: 's3:AbortMultipartUpload', head: 's3:GetObject', read: 's3:GetObject', stream: 's3:GetObject', link: 's3:GetObject', remove: 's3:DeleteObject', list: 's3:ListBucket' };
const TABLE_ACTION: Readonly<Record<string, string>> = { get: 'dynamodb:GetItem', put: 'dynamodb:PutItem', putAll: 'dynamodb:PutItem', change: 'dynamodb:UpdateItem', remove: 'dynamodb:DeleteItem', query: 'dynamodb:Query' };
/** In which function each kind of work is started, as the starter of AWS does it. */
const WORKER = (w: Work, browser?: boolean): Fn => (w.do === 'capture' ? (browser ? 'capture-browser' : 'capture') : w.do === 'index' ? 'index' : w.do === 'read-text' ? 'read-text' : 'work');

/** Rights the ways below don't come to, and what needs them. */
const NOT_ON_THE_WAY: Readonly<Record<string, string>> = {
  'capture s3:GetObject archive items': 'S3 says that a file is there already: its size and check sum are read',
  'capture secretsmanager:PutSecretValue connection': 'a sign-in that renews itself, the key of an SFTP server',
  'capture sns:Publish notices': 'a connection that fails again and again',
  'capture-browser s3:GetObject archive items': 'S3 says that a file is there already',
  'capture-browser sns:Publish notices': 'a connection that fails again and again',
  'dispatch lambda:InvokeFunction capture-browser': 'a website that is due',
  'dispatch lambda:InvokeFunction index': 'what an index run left behind',
  'dispatch lambda:InvokeFunction read-text': 'what a run left behind that reads words in pictures',
  'dispatch lambda:InvokeFunction work': 'a job that stopped in the middle',
  'dispatch s3:DeleteObject index exports': 'a ZIP file after 14 days',
  'dispatch sns:Publish notices': 'a connection that fell silent',
  'hook lambda:InvokeFunction work': 'an item of a phone with large files',
  'hook s3:GetObject archive items': 'S3 says that a file is there already',
  'hook secretsmanager:PutSecretValue connection': 'the end of a sign-in on the page of a service',
  'hook sns:Publish notices': 'a phone that reports a problem',
  'index lambda:InvokeFunction read-text': 'a picture that has words',
  'index s3:DeleteObject index search': 'parts of the search that were put together',
  'index s3:GetObject index text': 'the words that were read in a picture',
  'mail s3:GetObject archive items': 'S3 says that a file is there already',
  'read-text s3:GetObject archive items': 'the picture',
  'read-text s3:GetObject index text': 'what was read of the pictures of this item before',
  'read-text s3:PutObject index text': 'the words',
  'work s3:DeleteObject intake device': 'an item of a phone with large files',
  'work s3:GetObject intake device': 'an item of a phone with large files',
};

it('every function has the rights for what it does, on the main ways through the program', async () => {
  const statements = roles();
  for (const f of FUNCTIONS) expect(statements[f].length, f).toBeGreaterThan(2);
  const refused: string[] = [];
  const used = new Set<string>();
  const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 6));
  const started: Array<{ work: Work; fn: Fn }> = [];
  /** A public page with a browser that is made up too; what the real one does is for scripts/test-lambda.mjs. */
  const page = {
    fetch: async () => new Response('User-agent: *\n', { status: 200 }),
    browser: {
      open: async (address: string): Promise<PagePicture> => {
        const html = '<title>Garden</title><p>The plums are ripe.</p>';
        const file = (name: string, type: string) => ({ name, type, data: Buffer.from(`${type} of ${address}`) });
        return { address, status: 200, title: 'Garden', text: 'The plums are ripe.', html: Buffer.from(html), rendered: html, picture: file('page.png', 'image/png'), pdf: file('page.pdf', 'application/pdf'), warc: file('page.warc.gz', 'application/warc'), blocked: 0 };
      },
    },
  };

  /** The stores, as the role of one function may use them. A call without a right is written down and then done. */
  const as = (fn: Fn): Deps => {
    const of = (action: string) => statements[fn].filter((s) => list(s.Action).includes(action)).flatMap((s) => list(s.Resource).map((r) => JSON.stringify(r)));
    const check = (ok: boolean, what: string) => {
      used.add(`${fn} ${what.split(' ').slice(0, 2).join(' ')}`);
      if (!ok) refused.push(`${fn}: ${what}`);
    };
    const files = (place: keyof typeof BUCKET): Files =>
      new Proxy(b.deps[place], {
        get(target, name: string) {
          const real = (target as unknown as Record<string, unknown>)[name];
          const action = FILE_ACTION[name];
          if (typeof real !== 'function' || !action) return real;
          return (key: string, ...rest: unknown[]) => {
            const mine = of(action).filter((r) => BUCKET[place].test(r));
            const ok = action === 's3:ListBucket' ? mine.length > 0 : [...mine.join().matchAll(/"\/([^"*]+\/)\*"/g)].some((m) => key.startsWith(m[1]));
            check(ok, `${action} ${place} ${action === 's3:ListBucket' ? '' : key.split('/')[0]}`.trim());
            if (action !== 's3:ListBucket') used.add(`${fn} ${action} ${place} ${key.split('/')[0]}`);
            return (real as (...a: unknown[]) => unknown).call(target, key, ...rest);
          };
        },
      });
    const secret = (action: string, name: string) => check(of(action).some((r) => r.includes(`:secret:archive-suite/second/${name.split('/')[0]}/*`)), `${action} ${name.split('/')[0]}`);
    return {
      ...b.deps,
      ...(fn === 'capture-browser' ? page : {}),
      archive: files('archive'),
      intake: files('intake'),
      index: files('index'),
      secrets: {
        get: (n) => (secret('secretsmanager:GetSecretValue', n), b.secrets.get(n)),
        set: (n, v, only) => {
          secret('secretsmanager:PutSecretValue', n);
          if (!only?.mustExist) secret('secretsmanager:CreateSecret', n);
          return b.secrets.set(n, v, only);
        },
        remove: (n) => (secret('secretsmanager:DeleteSecret', n), b.secrets.remove(n)),
      },
      starter: {
        start: async (work, o) => {
          const to = WORKER(work, o?.browser);
          check(of('lambda:InvokeFunction').some((r) => r.includes(`:function:archive-suite-second-${to}"`)), `lambda:InvokeFunction ${to}`);
          started.push({ work, fn: to });
        },
      },
      notifier: {
        tell: (m) => (check(of('sns:Publish').length > 0, 'sns:Publish notices'), b.deps.notifier.tell(m)),
        state: async () => (check(of('sns:ListSubscriptionsByTopic').length > 0, 'sns:ListSubscriptionsByTopic notices'), 'on'),
      },
      table: new Proxy(b.deps.table, {
        get(target, name: string) {
          const real = (target as unknown as Record<string, unknown>)[name];
          const action = TABLE_ACTION[name];
          if (typeof real !== 'function' || !action) return real;
          return (...a: unknown[]) => {
            check(of(action).length > 0, `${action} table`);
            return (real as (...x: unknown[]) => unknown).apply(target, a);
          };
        },
      }),
    };
  };

  const searchers: Searcher[] = [];
  const tools = (fn: Fn) => {
    const deps = as(fn);
    const searcher = new Searcher({ index: deps.index, table: deps.table });
    searchers.push(searcher);
    return { deps, services: all, readers: allReaders, searcher };
  };
  const api = new App(tools('api'));
  const door = new App(tools('hook'));
  const call = async <T = any>(method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const [pathname, query = ''] = p.split('?');
    const r = await api.forOwner({ method, path: pathname, query: new URLSearchParams(query), headers: {}, body: Buffer.from(body === undefined ? '' : JSON.stringify(body)) });
    return { status: r.status, body: (r.body ? JSON.parse(r.body as string) : undefined) as T };
  };
  const good = async (method: string, p: string, body?: unknown) => {
    const r = await call(method, p, body);
    expect(r.status, `${method} ${p}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
    return r.body;
  };
  const atTheDoor = async (r: ApiRequest): Promise<ApiReply> => {
    const a = (await door.open(r))!;
    expect(a.status, `${r.method} ${r.path}: ${String(a.body)}`).toBeLessThan(300);
    return a;
  };
  /** What was started is done, each piece of work with the rights of the function it was started in. */
  const work = async () => {
    for (let rounds = 0; started.length && rounds < 200; rounds++) {
      const { work: w, fn } = started.shift()!;
      const t = tools(fn);
      if ((await runWork(t.deps, t, w, 10 * 60_000)) === 'more') started.push({ work: w, fn });
    }
    expect(started).toEqual([]);
  };
  const sha = (d: Uint8Array | string) => createHash('sha256').update(d).digest('hex');

  try {
    // The setup has written down where the notices go.
    await b.table.put({ pk: 'SETTINGS', sk: 'META', ownerEmail: 'owner@example.com' });
    // The page: a connection, its test, a look right now.
    const connection = (await good('POST', '/api/connections', { service: 'example', name: 'Try it', fields: { workspace: 'sample', key: 'made-up-key-1234' }, allowed: true })).id as string;
    await good('POST', `/api/connections/${connection}/test`, {});
    await good('POST', `/api/connections/${connection}/run`, {});
    await work();
    expect(b.items().length).toBeGreaterThan(5);

    // The page: looking, opening, checking, a ZIP.
    for (const p of ['/api/connections', `/api/connections/${connection}`, `/api/connections/${connection}/errors`, '/api/devices', '/api/guide', '/api/items', '/api/items/counts', '/api/jobs', '/api/readers', '/api/services', '/api/services/example', '/api/settings']) await good('GET', p);
    const item = b.items()[0];
    await good('GET', `/api/items/${item.id}`);
    await good('GET', `/api/items/${item.id}/file?path=${encodeURIComponent(item.files[0].path)}`);
    await good('GET', `/api/items/${item.id}/file?path=item.json`);
    await good('POST', `/api/items/${item.id}/check`, {});
    const jobs = [(await good('POST', '/api/checks', { filters: {} })).id, (await good('POST', '/api/exports', { filters: {} })).id, (await good('POST', '/api/index/rebuild', {})).id] as string[];
    await work();
    for (const j of jobs) expect((await good('GET', `/api/jobs/${j}`)).state, j).toBe('done');
    await good('PUT', '/api/settings', { timeZone: 'America/New_York' });
    await good('POST', '/api/settings/test-notice', {});

    // A service sends by itself: the door puts the request aside, the copying works it off.
    const { key } = await good('POST', `/api/connections/${connection}/webhook-key`, {});
    const h = b.world.hook(key, b.deps.now(), [b.world.add(b.deps.now(), 'Sent by itself.')]);
    await atTheDoor({ method: 'POST', path: `/hook/${connection}`, query: new URLSearchParams(), headers: h.headers, body: h.body });
    await work();
    await dispatch(as('dispatch'), all);
    await work();
    expect(b.items().some((i) => i.text === 'Sent by itself.')).toBe(true);

    // A phone: its key, items, a file, its report; then the page leaves a number out and takes the key back.
    const added = await good('POST', '/api/devices', { type: 'android', name: 'My phone', allowed: true });
    const device = added.device.id as string;
    const deviceKey = b.secrets.all.get(`device/${device}`)!.key;
    const phone = (method: string, p: string, body?: unknown) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const time = Math.floor(b.deps.now().getTime() / 1000);
      return atTheDoor({ method, path: p, query: new URLSearchParams(), headers: { 'x-archive-device': device, 'x-archive-time': String(time), 'x-archive-signature': signDevice(deviceKey, time, method, p, text) }, body: Buffer.from(text) });
    };
    await phone('GET', '/device/v1/settings');
    const picture = Buffer.from('a made-up picture');
    const mms = { id: 'mms-1', account: '+15555550100', from: { address: '+15555550111' }, to: [{ address: '+15555550100' }], direction: 'in', sentAt: '2026-02-05T10:00:00Z', text: 'With a picture', conversation: { id: 'c1' }, files: [{ name: 'photo.jpg', type: 'image/jpeg', sha256: sha(picture) }] };
    await phone('POST', '/device/v1/items', { items: [{ ...mms, id: 'sms-1', text: 'Only text', files: undefined }, mms] });
    const { files } = JSON.parse((await phone('POST', '/device/v1/files', { files: [{ sha256: sha(picture), size: picture.length, type: 'image/jpeg' }] })).body as string) as { files: Array<{ url: string }> };
    await b.intake.put(files[0].url.replace(/^memory:/, ''), picture, { type: 'image/jpeg' }); // the phone's PUT to the signed address
    await phone('POST', '/device/v1/items', { items: [mms] });
    await phone('POST', '/device/v1/report', { version: '1.0.0', os: 'Android 16', waiting: 0, problems: [], leftOut: [{ number: '+1 555-555-0122', since: '2026-02-06T08:00:00Z', out: true }] });
    await work();
    expect(b.items().filter((i) => i.text === 'With a picture')).toHaveLength(1);
    await good('GET', `/api/devices/${device}`);
    await good('PUT', `/api/devices/${device}/left-out`, { number: '+1 555-555-0133', out: true });
    await good('PATCH', `/api/devices/${device}`, { name: 'The phone' });
    await good('POST', `/api/devices/${device}/new-key`, {});
    await good('DELETE', `/api/devices/${device}`);

    // An upload: the page plans it, the browser sends the file, the page looks at it, the worker keeps it.
    const csv = 'date,from,to,message\n2026-02-01 10:00,Kim,Pat,The violin is ready\n';
    const plan = await good('POST', '/api/uploads', { form: { what: 'letter', who: 'Kim Example', date: '2026-02-03' }, files: [{ name: 'chat.csv', size: Buffer.byteLength(csv), type: '' }] });
    await b.intake.put(plan.files[0].put.url.replace(/^memory:/, ''), Buffer.from(csv), { type: plan.files[0].put.headers['content-type'] ?? '' });
    await good('POST', `/api/uploads/${plan.id}/finish`, { file: 0 });
    await good('GET', `/api/uploads/${plan.id}/look`);
    const kept = await good('POST', `/api/uploads/${plan.id}/keep`, { read: [{ n: 0, reader: 'csv', account: 'Pat', own: ['Pat'] }] });
    await work();
    expect(await good('GET', `/api/jobs/${kept.id}`)).toMatchObject({ state: 'done' });
    const dropped = await good('POST', '/api/uploads', { form: { what: 'letter' }, files: [{ name: 'a.txt', size: 3, type: '' }] });
    await b.intake.put(dropped.files[0].put.url.replace(/^memory:/, ''), Buffer.from('one'), { type: '' });
    await good('DELETE', `/api/uploads/${dropped.id}`);

    // A website: its pictures are taken by the function with the browser.
    const site = (await good('POST', '/api/connections', { service: 'website', name: 'The garden', fields: { pages: 'https://garden.example.com/', follow: 'only', most: '1' }, allowed: true })).id as string;
    await good('POST', `/api/connections/${site}/run`, {});
    // Started twice: when it was added, and by "Look now".
    expect(started.map((s) => s.fn)).toEqual(['capture-browser', 'capture-browser']);
    await work();
    expect(b.items().find((i) => i.connector === 'website')?.files).toHaveLength(4);

    // Files in a folder of the intake bucket, and journal e-mail for a connection and for nobody.
    const folderId = (await good('POST', '/api/connections', { service: 'file-folder', name: 'A folder', fields: { door: 's3' }, allowed: true })).id as string;
    await b.intake.put(`intake/${folderId}/chat.csv`, Buffer.from(csv.replace('violin', 'cello')), { type: 'text/csv' });
    expect(await filesArrived(as('intake'), all, [`intake/${folderId}/chat.csv`])).toMatchObject({ started: 1 });
    await work();
    expect([...b.intake.all.keys()].filter((k) => k.startsWith(`intake/${folderId}/`))).toEqual([]);
    const mailbox = (await good('POST', '/api/connections', { service: 'journal-mail', name: 'Journal', fields: { account: 'pat@example.com' }, allowed: true })).id as string;
    const address = `${(await b.connection(mailbox)).mailbox}@archive.example.com`;
    const eml = 'From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Lunch\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <1@example.com>\r\n\r\nHello Kim\r\n';
    await b.intake.put('mail/m1', Buffer.from(eml), { type: 'message/rfc822' }); // SES puts it there
    await b.intake.put('mail/m2', Buffer.from(eml), { type: 'message/rfc822' });
    const mail = as('mail');
    for (const m of mailsOf({ Records: [{ ses: { mail: { messageId: 'm1' }, receipt: { recipients: [address] } } }, { ses: { mail: { messageId: 'm2' }, receipt: { recipients: ['nobody@archive.example.com'] } } }] }).mails) await takeJournalMail(mail, all, m.id, m.recipients, m.checks);
    await work();
    expect(b.items().some((i) => i.title === 'Lunch')).toBe(true);

    // The clock, and the end of a connection.
    b.pass(20 * 60_000);
    await dispatch(as('dispatch'), all);
    await work();
    await good('POST', `/api/connections/${connection}/pause`, {});
    await good('POST', `/api/connections/${connection}/resume`, {});
    await good('PATCH', `/api/connections/${connection}`, { name: 'Renamed' });
    // Something still waits for two of them: a request of the service, and a file. The person takes them away all the same.
    await good('POST', `/api/connections/${connection}/pause`, {});
    const last = b.world.hook(key, b.deps.now(), [b.world.add(b.deps.now(), 'Too late.')]);
    await atTheDoor({ method: 'POST', path: `/hook/${connection}`, query: new URLSearchParams(), headers: last.headers, body: last.body });
    await b.intake.put(`intake/${folderId}/late.csv`, Buffer.from(csv), { type: 'text/csv' });
    expect((await call('DELETE', `/api/connections/${folderId}`)).status).toBe(409);
    for (const id of [connection, folderId, mailbox]) await good('DELETE', `/api/connections/${id}?lose=waiting`);
    expect([...b.intake.all.keys()].filter((k) => /^(hooks|intake)\//.test(k))).toEqual([]);
  } finally {
    for (const s of searchers) s.close();
  }

  expect([...new Set(refused)].sort()).toEqual([]);

  // And the other way round: a right that none of these ways used is one too many, unless it stands here with its reason.
  const granted = FUNCTIONS.flatMap((fn) =>
    statements[fn].flatMap((s) =>
      list(s.Resource).flatMap((r) => {
        const text = JSON.stringify(r);
        const place = (Object.keys(BUCKET) as Array<keyof typeof BUCKET>).find((k) => BUCKET[k].test(text));
        const start = /"\/([^/"*]+)\/[^"]*\*"/.exec(text)?.[1];
        const secret = /:secret:archive-suite\/second\/(\w+)\//.exec(text)?.[1];
        const worker = /:function:archive-suite-second-([\w-]+)"/.exec(text)?.[1];
        return list(s.Action).flatMap((a) => (place && start && a !== 's3:AbortMultipartUpload' ? [`${fn} ${a} ${place} ${start}`] : secret && a !== 'secretsmanager:TagResource' ? [`${fn} ${a} ${secret}`] : worker && a === 'lambda:InvokeFunction' ? [`${fn} ${a} ${worker}`] : /^sns:/.test(a) ? [`${fn} ${a} notices`] : []));
      }),
    ),
  );
  expect(granted.length).toBeGreaterThan(40);
  expect(granted.filter((g) => !used.has(g)).sort()).toEqual(Object.keys(NOT_ON_THE_WAY).sort());
  // The ways above reached every function, and each kind of right at least once.
  const reached = (fn: Fn) => [...used].filter((u) => u.startsWith(`${fn} `)).map((u) => u.slice(fn.length + 1));
  for (const fn of FUNCTIONS.filter((f) => f !== 'read-text')) expect(reached(fn).length, fn).toBeGreaterThan(0);
  expect(reached('api')).toEqual(expect.arrayContaining(['s3:GetObject archive', 's3:PutObject archive', 's3:PutObject intake', 's3:DeleteObject intake', 'secretsmanager:PutSecretValue connection', 'secretsmanager:PutSecretValue device', 'secretsmanager:DeleteSecret device', 'secretsmanager:DeleteSecret connection', 'lambda:InvokeFunction capture', 'lambda:InvokeFunction work', 'sns:Publish notices']));
  expect(reached('hook')).toEqual(expect.arrayContaining(['s3:PutObject intake', 'secretsmanager:GetSecretValue device', 'secretsmanager:GetSecretValue connection']));
  expect(reached('capture-browser')).toEqual(expect.arrayContaining(['s3:PutObject archive', 'lambda:InvokeFunction index']));
  expect(reached('capture-browser')).not.toContain('s3:ListBucket archive');
  expect(reached('intake').filter((r) => r.startsWith('dynamodb:'))).toEqual(['dynamodb:GetItem table']);
  expect(reached('capture')).toEqual(expect.arrayContaining(['s3:PutObject archive', 's3:GetObject intake', 's3:DeleteObject intake', 'secretsmanager:GetSecretValue connection', 'lambda:InvokeFunction index']));
  expect(reached('work')).toEqual(expect.arrayContaining(['s3:PutObject archive', 's3:GetObject intake', 's3:PutObject index']));
  expect(reached('mail')).toEqual(expect.arrayContaining(['s3:GetObject intake', 's3:PutObject intake', 's3:DeleteObject intake', 's3:PutObject archive', 'sns:Publish notices']));
}, 120_000);
