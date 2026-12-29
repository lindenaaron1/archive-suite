/**
 * What somebody from outside could try, one test for each try. More such tests stand with the part they belong to:
 * addresses typed by a person in http.test.ts and capture-page.test.ts, files that come through a door in doors.test.ts
 * and parts.test.ts, the rights of the functions in infra/test/templates.test.ts, the local mode in local/local.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import example from '../connectors/_example/index.js';
import { MadeUpService } from '../connectors/_example/service.js';
import { App } from './api/app.js';
import { signInReturn, viewConnection } from './api/connections.js';
import { isOwner } from './api/owner.js';
import type { ApiRequest } from './api/router.js';
import { changeConnection, getConnection, makeServices } from './connections.js';
import { makeCtx, needsNoKeys } from './context.js';
import { answerJson, Bench } from './testkit.js';
import { defineConnector, Problem, type Connector } from './contract.js';
import { addDevice, DEVICE_SERVICES, getDevice, leftOutOf, removeDevice, setLeftOut } from './devices.js';
import { emailItem, parseMail } from './email.js';
import { amazonSays, doubtOf, fromDomain, linesNotSigned, mailsOf, provenSenders, receiveMail, signerOf, takeJournalMail, type MailChecks } from './mail-door.js';
import { addresses, linesTwice, mailHeaders, shownApart } from './readers/mail.js';
import { confirmedIn, isConfirmed, refusedNote } from './reports.js';
import { runConnection } from './run.js';
import { Searcher } from './search/search.js';
import { allReaders, allServices } from './services.js';
import { getSettings } from './settings.js';
import { LocalLinks } from './store/local.js';
import { signDevice } from './webhook.js';

const all = allServices({ demo: true });
/** An address at a real mail provider, which some rules name. It is put together here, so that none stands in this file that may be somebody's. */
const at = (name: string, domain: string): string => `${name}@${domain}`;

type Verdict = 'PASS' | 'FAIL' | 'GRAY';
interface Said {
  /** The sender of the envelope; none, as a mail service may send its reports. */
  readonly envelope?: string;
  /** The name the sending server gave itself. */
  readonly helo?: string;
  readonly spf?: Verdict;
  /** What the domain in "From" says where no signature and no server fits it. */
  readonly dmarc?: Verdict;
  readonly spam?: Verdict;
  readonly virus?: Verdict;
  /** Domains whose signature in the mail isn't right. Every other signature of the mail is. */
  readonly wrong?: readonly string[];
  /** Changes the lines that Amazon writes on top. */
  readonly top?: (lines: Array<{ name: string; value: string }>) => Array<{ name: string; value: string }>;
}
/**
 * The event of Amazon's mail service for one mail, as its pages give it ("Contents of notifications for Amazon SES email
 * receiving" and "Lambda function examples"): the lines it writes on top of the mail, and its verdicts. The verdict on
 * DKIM is PASS only for a right signature of the domain in "From". For one of another domain it is GRAY, "the from domain
 * and DKIM-signature domain do not match", and only the line "Authentication-Results" names that domain. Of the line
 * about SPF only the form for "pass" stands there.
 */
function amazonEvent(raw: Uint8Array | string, o: Said = {}) {
  const head = Buffer.from(raw).toString('latin1').split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
  const from = (/^From:.*@([a-z0-9.-]+)/im.exec(head)?.[1] ?? '').toLowerCase();
  const signers = [...head.matchAll(/^DKIM-Signature:.*?\bd=([^;\s]+)/gim)].map((m) => m[1].toLowerCase());
  const right = signers.filter((d) => !o.wrong?.includes(d));
  const envelope = o.envelope ?? '';
  const helo = o.helo ?? 'mail.example.net';
  const spf = o.spf ?? (envelope ? 'PASS' : 'GRAY');
  const spfOf = envelope ? envelope.split('@')[1] : helo;
  const about = spf === 'PASS' ? `pass (spfCheck: domain of ${spfOf} designates 203.0.113.7 as permitted sender)` : `${spf === 'FAIL' ? 'fail' : 'none'} (spfCheck: 203.0.113.7 is ${spf === 'FAIL' ? 'not' : 'neither permitted nor'} denied by domain of ${spfOf})`;
  const received = `${about} client-ip=203.0.113.7; envelope-from=${envelope}; helo=${helo};`;
  const fits = right.includes(from);
  const dmarc = fits ? 'PASS' : (o.dmarc ?? 'GRAY');
  const results = `amazonses.com;\r\n spf=${received}\r\n${signers.map((d) => ` dkim=${right.includes(d) ? 'pass' : 'fail'} header.i=@${d};\r\n`).join('')} dmarc=${{ PASS: 'pass', FAIL: 'fail', GRAY: 'none' }[dmarc]} header.from=${from};`;
  const top = [
    { name: 'Return-Path', value: `<${envelope}>` },
    { name: 'Received', value: `from ${helo} (${helo} [203.0.113.7]) by inbound-smtp.us-east-1.amazonaws.com with SMTP id made-up for a@archive.example.com; Mon, 02 Mar 2026 14:00:00 +0000 (UTC)` },
    { name: 'X-SES-Spam-Verdict', value: o.spam ?? 'PASS' },
    { name: 'X-SES-Virus-Verdict', value: o.virus ?? 'PASS' },
    { name: 'Received-SPF', value: received },
    { name: 'Authentication-Results', value: results },
    { name: 'X-SES-RECEIPT', value: 'bWFkZS11cA==' },
    { name: 'X-SES-DKIM-SIGNATURE', value: 'a=rsa-sha256; q=dns/txt; b=bWFkZS11cA==; c=relaxed/simple; s=made-up; d=amazonses.com; t=1772460000; v=1; bh=bWFkZS11cA==; h=X-SES-RECEIPT;' },
  ];
  const theirs = head.split('\r\n').map((l) => ({ name: l.slice(0, Math.max(0, l.indexOf(':'))), value: l.slice(l.indexOf(':') + 1).trim() }));
  const status = (v: string) => ({ status: v });
  const dkim: Verdict = fits ? 'PASS' : signers.length && !right.length ? 'FAIL' : 'GRAY';
  return { Records: [{ ses: { mail: { messageId: 'made-up', source: envelope, headersTruncated: false, headers: [...(o.top ? o.top(top) : top), ...theirs] }, receipt: { recipients: ['a@archive.example.com'], spfVerdict: status(spf), dkimVerdict: status(dkim), dmarcVerdict: status(dmarc), spamVerdict: status(o.spam ?? 'PASS'), virusVerdict: status(o.virus ?? 'PASS') } } }] };
}
/** What the program reads out of that event. */
const amazon = (raw: Uint8Array | string, o: Said = {}): MailChecks => mailsOf(amazonEvent(raw, o)).mails[0].checks!;

describe('the token of the sign-in, looked at a second time behind the gateway', () => {
  const signIn = { issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_madeUp123', client: 'made-up-client-1234', owner: '0d4f5c2e-made-up' };
  const now = new Date('2026-03-02T12:00:00Z');
  const good = { sub: '0d4f5c2e-made-up', iss: signIn.issuer, client_id: signIn.client, token_use: 'access', exp: String(now.getTime() / 1000 + 600), username: 'owner@example.com' };

  it('lets the page\'s own token in, whether the gateway hands numbers on as numbers or as text', () => {
    expect(isOwner(good, signIn, now)).toBe(true);
    expect(isOwner({ ...good, exp: now.getTime() / 1000 + 1 }, signIn, now)).toBe(true);
  });
  it('refuses a token of another sign-in: the issuer', () => {
    for (const iss of ['https://cognito-idp.us-east-1.amazonaws.com/us-east-1_another99', `${signIn.issuer}/`, signIn.issuer.toUpperCase(), 'https://example.com', '', undefined, [signIn.issuer]]) expect(isOwner({ ...good, iss }, signIn, now), String(iss)).toBe(false);
  });
  it('refuses a token made for another program: the audience', () => {
    for (const client_id of ['another-client-9999', '', undefined, `${signIn.client} another-client-9999`]) expect(isOwner({ ...good, client_id }, signIn, now), String(client_id)).toBe(false);
    // The token that says who the person is names the page as "aud" and has no client_id: it opens nothing.
    const { client_id: _c, ...rest } = good;
    expect(isOwner({ ...rest, aud: signIn.client }, signIn, now)).toBe(false);
  });
  it('refuses a token that is meant for something else: the use', () => {
    for (const token_use of ['id', 'refresh', 'ACCESS', '', undefined]) expect(isOwner({ ...good, token_use }, signIn, now), String(token_use)).toBe(false);
  });
  it('refuses a token that has run out, or says nothing about its end: the expiry', () => {
    for (const exp of [now.getTime() / 1000, now.getTime() / 1000 - 1, String(now.getTime() / 1000 - 3600), 0, '', 'tomorrow', undefined, null, Number.POSITIVE_INFINITY, true]) expect(isOwner({ ...good, exp }, signIn, now), String(exp)).toBe(false);
  });
  it('refuses everybody else in the list of people: only the one named user is the owner', () => {
    for (const sub of ['7b1a99aa-somebody-else', '0d4f5c2e-made-u', '0D4F5C2E-MADE-UP', undefined, ['0d4f5c2e-made-up']]) expect(isOwner({ ...good, sub }, signIn, now), String(sub)).toBe(false);
    // As long as the setup hasn't written down who that is, nobody gets in.
    expect(isOwner(good, { ...signIn, owner: '' }, now)).toBe(false);
    expect(isOwner({ ...good, sub: '' }, { ...signIn, owner: '' }, now)).toBe(false);
  });
  it('refuses when there is no word of the gateway, no person, or nothing to compare with', () => {
    expect(isOwner(undefined, signIn, now)).toBe(false);
    expect(isOwner({}, signIn, now)).toBe(false);
    expect(isOwner({ ...good, sub: '' }, signIn, now)).toBe(false);
    expect(isOwner({ ...good, iss: '', client_id: '' }, { ...signIn, issuer: '', client: '' }, now)).toBe(false);
    expect(isOwner(good, { ...signIn, client: '' }, now)).toBe(false);
  });
});

describe('a connection that opens pages of strangers in a browser', () => {
  const connector: Connector = defineConnector({ id: 'opens-pages', name: 'Pages', group: 'web', needs: ['browser'], fields: [{ id: 'pages', label: 'Pages', kind: 'text' }], setup: [{ text: 'x' }], test: async () => ({ ok: true, message: 'ok' }) });
  it('works without ever asking the secret store, to which its function has no right', async () => {
    const b = new Bench({ connector, fields: { pages: 'https://www.example.com/' } }, { answer: () => undefined });
    const c = await b.connect();
    const no = async (): Promise<never> => {
      throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    };
    const deps = { ...b.deps, secrets: { get: no, set: no, remove: no } };
    const { ctx } = await makeCtx(deps, { ...b.entry, connector }, c, b.deps.now().getTime() + 60_000);
    expect(ctx.field('pages')).toBe('https://www.example.com/');
    expect(ctx.webhookKey).toBe('');
    expect(await ctx.keep.get('anything')).toBeUndefined();
    await expect(ctx.keep.set('anything', 'secret')).rejects.toThrow('can\'t keep anything secret');
    // One that has a key of its own is asked for it as before.
    expect(needsNoKeys({ ...connector, fields: [{ id: 'key', label: 'Key', kind: 'secret' }] })).toBe(false);
    expect(needsNoKeys({ ...connector, needs: undefined })).toBe(false);
  });
});

async function program() {
  const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 3));
  const c = await b.connect();
  await b.runToEnd(c.id);
  const searcher = new Searcher({ index: b.index, table: b.table });
  const app = new App({ deps: b.deps, services: all, readers: allReaders, searcher });
  const request = (method: string, path: string, body = '', headers: Record<string, string> = {}): ApiRequest => ({ method, path, query: new URLSearchParams(), headers, body: Buffer.from(body) });
  /** A request as a device signs it. */
  const signed = (device: string, key: string, path: string, body: string, time = Math.floor(b.deps.now().getTime() / 1000)) =>
    request('POST', path, body, { 'x-archive-device': device, 'x-archive-time': String(time), 'x-archive-signature': signDevice(key, time, 'POST', path, body) });
  return { b, c, app, searcher, request, signed };
}

describe('the door without a sign-in', () => {
  it('answers at none of the owner\'s addresses', async () => {
    const { app, searcher, request } = await program();
    try {
      const { owner, devices } = app.addresses();
      expect(owner.length).toBeGreaterThan(30);
      expect(owner.every((name) => /^(GET|POST|PUT|PATCH|DELETE) \/api\//.test(name))).toBe(true);
      expect(devices.every((name) => /^(GET|POST) \/device\/v1\//.test(name))).toBe(true);
      for (const name of owner) {
        const [method, path] = name.split(' ');
        const real = path.replace(/:[a-zA-Z]+/g, 'aaaaaaaaaa');
        expect(await app.open(request(method, real, '{}')), name).toBeUndefined();
        // Not by a way around either: a second slash, capital letters, or the address written behind another door.
        for (const twisted of [`/${real}`, real.toUpperCase(), `/hook/..${real}`, `/hook/aaaaaaaaaa/..${real}`, `/device/..${real}`, `/api/health/..${real}`, `/api/health${real}`]) {
          const a = await app.open(request(method, twisted, '{}'));
          expect(a === undefined || a.status === 401 || a.status === 404 || a.status === 405, `${method} ${twisted} gave ${a?.status}`).toBe(true);
        }
      }
    } finally {
      searcher.close();
    }
  });

  it('gives a device\'s address to nobody without that device\'s signature', async () => {
    const { b, app, searcher, request, signed } = await program();
    try {
      const { device } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
      const key = b.secrets.all.get(`device/${device.id}`)!.key;
      for (const name of app.addresses().devices) {
        const [method, path] = name.split(' ');
        expect((await app.open(request(method, path, '{}')))!.status, `${name} without anything`).toBe(401);
        expect((await app.open(request(method, path, '{}', { 'x-archive-device': device.id })))!.status, `${name} with the name of a device only`).toBe(401);
        expect((await app.open(request(method, path, '{}', { ...signed(device.id, 'not-the-key', path, '{}').headers })))!.status, `${name} with another key`).toBe(401);
      }
      expect((await app.open(signed(device.id, key, '/device/v1/items', '{"items":[]}')))!.status).toBe(200);
    } finally {
      searcher.close();
    }
  });
});

describe('the key of a device', () => {
  const items = (text: string) => JSON.stringify({ items: [{ id: 'm1', account: '+15555550100', from: { address: '+15555550101' }, to: [{ address: '+15555550100' }], direction: 'in', sentAt: '2026-02-05T10:00:00Z', text, conversation: { id: 'c1' } }] });

  it('is its own: the key of one device signs nothing for another', async () => {
    const { b, app, searcher, signed } = await program();
    try {
      const one = (await addDevice(b.deps, all, { type: 'android', name: 'One' })).device;
      const two = (await addDevice(b.deps, all, { type: 'android', name: 'Two' })).device;
      const keyOfOne = b.secrets.all.get(`device/${one.id}`)!.key;
      expect(keyOfOne).not.toBe(b.secrets.all.get(`device/${two.id}`)!.key);
      expect((await app.open(signed(two.id, keyOfOne, '/device/v1/items', items('Hello'))))!.status).toBe(401);
      expect((await app.open(signed(one.id, keyOfOne, '/device/v1/items', items('Hello'))))!.status).toBe(200);
      expect(b.items().filter((i) => i.text === 'Hello').map((i) => i.connection.id)).toEqual([one.connection]);
    } finally {
      searcher.close();
    }
  });

  it('stops working at once when it is taken back or made new, also where it was used a moment ago', async () => {
    const { b, app, searcher, signed } = await program();
    try {
      const one = (await addDevice(b.deps, all, { type: 'android', name: 'One' })).device;
      const first = b.secrets.all.get(`device/${one.id}`)!.key;
      const send = (key: string, text: string) => app.open(signed(one.id, key, '/device/v1/items', items(text)));
      expect((await send(first, 'before'))!.status).toBe(200);
      // The owner's page runs in another function than the door for devices: a second copy of the program, which
      // knows nothing of what the first one remembers.
      vi.resetModules();
      const { newKey, removeDevice } = await import('./devices.js');
      await newKey(b.deps, (await getDevice(b.deps, one.id))!);
      const second = b.secrets.all.get(`device/${one.id}`)!.key;
      expect(second).not.toBe(first);
      expect((await send(first, 'with the old key'))!.status).toBe(401);
      expect((await send(second, 'with the new key'))!.status).toBe(200);
      await removeDevice(b.deps, (await getDevice(b.deps, one.id))!);
      expect((await send(second, 'after it was taken back'))!.status).toBe(401);
      expect(b.secrets.all.has(`device/${one.id}`)).toBe(false);
      expect(b.items().map((i) => i.text).filter((t) => /old key|taken back/.test(t ?? ''))).toEqual([]);
    } finally {
      searcher.close();
    }
  });

  it('a request that is sent a second time stores nothing twice, and an old one is refused', async () => {
    const { b, app, searcher, signed } = await program();
    try {
      const one = (await addDevice(b.deps, all, { type: 'android', name: 'One' })).device;
      const key = b.secrets.all.get(`device/${one.id}`)!.key;
      const request = signed(one.id, key, '/device/v1/items', items('Only once'));
      expect((await app.open(request))!.status).toBe(200);
      expect((await app.open(request))!.status).toBe(200);
      expect(b.items().filter((i) => i.text === 'Only once')).toHaveLength(1);
      // The same request, caught and sent again later.
      b.pass(11 * 60_000);
      expect((await app.open(request))!.status).toBe(401);
      // Signed for one address, sent to another.
      expect((await app.open({ ...signed(one.id, key, '/device/v1/items', '{}'), path: '/device/v1/report' }))!.status).toBe(401);
    } finally {
      searcher.close();
    }
  });

  it('of a phone reaches a message of another phone whose number it names, loses nothing of it, and reads no message', async () => {
    const { b, app, searcher, signed } = await program();
    try {
      const one = (await addDevice(b.deps, all, { type: 'android', name: 'One' })).device;
      const two = (await addDevice(b.deps, all, { type: 'android', name: 'Two' })).device;
      const post = async (d: { id: string }, path: string, body: object) => JSON.parse((await app.open(signed(d.id, b.secrets.all.get(`device/${d.id}`)!.key, path, JSON.stringify(body))))!.body ?? '{}') as Record<string, unknown>;
      const send = (d: { id: string }, more: object) => post(d, '/device/v1/items', { items: [{ ...(JSON.parse(items('Hello')) as { items: object[] }).items[0], ...more }] });
      expect(await send(one, {})).toMatchObject({ results: [{ result: 'stored' }] });
      // The second phone names the number of the first, and the number of its message.
      b.pass(60_000);
      expect(await send(two, { text: 'Other words', version: 'v2' })).toMatchObject({ results: [{ result: 'stored' }] });
      b.pass(60_000);
      const answer = await send(two, { kind: 'deletion', sentAt: '2026-02-05T11:00:00Z' });
      expect(answer).toMatchObject({ results: [{ result: 'stored' }] });
      // The first state stays as it was, and each state names the phone it came from.
      expect(b.items().filter((i) => i.connector === 'android-messages').map((i) => [i.kind, i.text, i.connection.name])).toEqual([['message', 'Hello', 'One'], ['edit', 'Other words', 'Two'], ['deletion', 'Hello', 'Two']]);
      // The key opens four addresses. None of them gives out a message: the answer says what became of each item, and the settings of this phone.
      expect(app.addresses().devices).toEqual(['GET /device/v1/settings', 'POST /device/v1/report', 'POST /device/v1/files', 'POST /device/v1/items']);
      expect(Object.keys(answer)).toEqual(['results', 'settings']);
      expect(answer.results).toEqual([{ id: 'm1', result: 'stored' }]);
      expect(Object.keys(answer.settings as object).sort()).toEqual(['archivedAgain', 'leftOut', 'now', 'paused', 'reportHours']);
      // A number it leaves out is left out on its own phone only.
      expect(await post(two, '/device/v1/report', { leftOut: [{ number: '+15555550101' }] })).toMatchObject({ leftOut: [{ number: '+15555550101' }] });
      expect(await post(one, '/device/v1/report', {})).toMatchObject({ leftOut: [] });
      expect(await send(one, { id: 'm2', text: 'Still archived' })).toMatchObject({ results: [{ result: 'stored' }] });
      expect(await send(two, { id: 'm3', account: '+15555550102', to: [{ address: '+15555550102' }], text: 'Left out' })).toMatchObject({ results: [{ result: 'left-out' }] });
    } finally {
      searcher.close();
    }
  });

  it('of a phone leaves numbers out and takes them back without an e-mail, and what it left out goes on to the next phone', async () => {
    const { b, app, searcher, signed } = await program();
    try {
      const one = (await addDevice(b.deps, all, { type: 'android', name: 'One' })).device;
      const post = async (d: { id: string }, path: string, body: object) => JSON.parse((await app.open(signed(d.id, b.secrets.all.get(`device/${d.id}`)!.key, path, JSON.stringify(body))))!.body ?? '{}') as Record<string, unknown>;
      /** A message of this moment. */
      const message = (id: string, from: string) => ({ items: [{ ...(JSON.parse(items('Hello')) as { items: object[] }).items[0], id, from: { address: from }, sentAt: b.deps.now().toISOString() }] });
      // The phone has been at work for a while, and the owner left one number out on the page.
      await post(one, '/device/v1/report', {});
      b.pass(60_000);
      await setLeftOut(b.deps, all.get(DEVICE_SERVICES.android.service)!, (await getDevice(b.deps, one.id))!, { number: '+15555550104', out: true, at: b.deps.now().toISOString() });
      b.pass(60_000);
      const mails = b.mails.length;
      // Somebody with the key leaves another one out, and takes the owner's back.
      await post(one, '/device/v1/report', { leftOut: [{ number: '+15555550103' }, { number: '+15555550104', out: false }] });
      expect((await leftOutOf(b.deps, one.id)).map((l) => l.number)).toEqual(['+15555550103']);
      b.pass(60_000);
      expect(await post(one, '/device/v1/items', message('m5', '+15555550103'))).toMatchObject({ results: [{ result: 'left-out' }] });
      expect(await post(one, '/device/v1/items', message('m6', '+15555550104'))).toMatchObject({ results: [{ result: 'stored' }] });
      // Nothing tells the owner by e-mail. Each change is an item of the archive.
      expect(b.mails).toHaveLength(mails);
      expect(b.items().map((i) => i.title)).toEqual(expect.arrayContaining(['Messages with +15555550103 are left out from now on', 'Messages with +15555550104 are archived again from now on']));
      // The phone is removed, and the key with it. A phone that is connected after that starts with the number that was left out.
      await removeDevice(b.deps, (await getDevice(b.deps, one.id))!);
      const next = (await addDevice(b.deps, all, { type: 'android', name: 'Next' })).device;
      expect((await leftOutOf(b.deps, next.id)).map((l) => l.number)).toEqual(['+15555550103']);
    } finally {
      searcher.close();
    }
  });
});

describe('journal e-mail that nothing vouches for', () => {
  const eml = 'From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Lunch\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <1@example.com>\r\n\r\nHello Kim\r\n';
  const event = (id: string, to: string, verdicts: Record<string, string>, source?: string) => ({ Records: [{ ses: { mail: { messageId: id, ...(source ? { source } : {}) }, receipt: { recipients: [to], ...Object.fromEntries(Object.entries(verdicts).map(([k, status]) => [`${k}Verdict`, { status }])) } } }] });
  const journal = () => {
    const entry = all.get('journal-mail')!;
    return new Bench({ connector: entry.connector!, fields: { account: 'pat@example.com' } }, { answer: () => undefined }, entry.about);
  };

  it('reads what the receiving service found out, also when the mail comes back from the queue of left mail', () => {
    const e = event('m1', 'a@archive.example.com', { spf: 'PASS', dkim: 'FAIL', dmarc: 'GRAY', spam: 'PROCESSING_FAILED', virus: 'DISABLED' });
    const checks = { spf: 'pass', dkim: 'fail', dmarc: 'unknown', spam: 'unknown' };
    expect(mailsOf(e).mails).toEqual([{ id: 'm1', recipients: ['a@archive.example.com'], checks }]);
    expect(mailsOf({ Records: [{ body: JSON.stringify({ requestPayload: e }) }] }).mails).toEqual([{ id: 'm1', recipients: ['a@archive.example.com'], checks }]);
    expect(mailsOf(event('m2', 'a@archive.example.com', {})).mails).toEqual([{ id: 'm2', recipients: ['a@archive.example.com'] }]);
    // The sender of the envelope is kept as its domain: that is what SPF speaks for.
    expect(mailsOf(event('m3', 'a@archive.example.com', { spf: 'PASS' }, 'Bounce+1@Mailer.Example.NET')).mails[0].checks).toEqual({ spf: 'pass', envelope: 'mailer.example.net' });
    expect(mailsOf(event('m4', 'a@archive.example.com', { spf: 'PASS' }, '<>')).mails[0].checks).toEqual({ spf: 'pass' });
  });

  describe('what Amazon wrote on top of it', () => {
    const spf = 'pass (spfCheck: domain of example.com designates 203.0.113.0 as permitted sender) client-ip=203.0.113.0; envelope-from=janedoe@example.com; helo=smtp.example.com;';
    const top = (results: string, spfLine = spf) => [
      { name: 'Return-Path', value: '<janedoe@example.com>' },
      { name: 'Received', value: 'from smtp.example.com (smtp.example.com [203.0.113.0]) by inbound-smtp.us-east-1.amazonaws.com with SMTP id made-up; Mon, 02 Mar 2026 14:00:00 +0000 (UTC)' },
      { name: 'X-SES-Spam-Verdict', value: 'PASS' },
      { name: 'X-SES-Virus-Verdict', value: 'PASS' },
      { name: 'Received-SPF', value: spfLine },
      { name: 'Authentication-Results', value: results },
      { name: 'X-SES-RECEIPT', value: 'bWFkZS11cA==' },
    ];
    const firm = 'dkim=pass header.i=@firm.onmicrosoft.com;';
    const own = (signatures: string, spfLine = spf) => `amazonses.com; spf=${spfLine} ${signatures} dmarc=none header.from=example.com;`;

    it('reads nothing where a name of Amazon\'s own lines stands twice above its results: the second one is a sender\'s', () => {
      // Say Amazon left out its lines about spam and virus. Then a sender's own lines follow its "Received" at once.
      const short = top(own(firm)).filter((l) => !l.name.startsWith('X-SES-'));
      expect(short.map((l) => l.name)).toEqual(['Return-Path', 'Received', 'Received-SPF', 'Authentication-Results']);
      expect(amazonSays(short).signed).toEqual(['firm.onmicrosoft.com']);
      for (const twice of ['Return-Path', 'Received']) expect(amazonSays([...short.slice(0, 2), short.find((l) => l.name === twice)!, ...short.slice(2)]), twice).toEqual({});
    });

    it('names the domains whose signature is right: the two examples of Amazon\'s pages, folded lines, several signatures', () => {
      expect(amazonSays(top(own('dkim=pass header.i=@example.com;')))).toEqual({ spfFor: 'example.com', signed: ['example.com'], from: 'example.com' });
      // "From" names example.com and Amazon's own domain signed: the verdict is GRAY, and only this line names the signer.
      expect(amazonSays(top(own('dkim=pass header.i=@amazonses.com;')))).toEqual({ spfFor: 'example.com', signed: ['amazonses.com'], from: 'example.com' });
      // As the line stands in the mail itself, with capital letters, and with the domain behind "header.d".
      const folded = `amazonses.com;\r\n spf=${spf}\r\n dkim=pass header.i=@Firm.OnMicrosoft.com;\r\n dkim=fail header.i=@example.net;\r\n dkim=pass header.d=example.org header.s=one;\r\n dkim=pass header.i=@mail.example.com header.d=example.com;\r\n dmarc=fail header.from=example.net;`;
      expect(amazonSays(top(folded))).toEqual({ spfFor: 'example.com', signed: ['firm.onmicrosoft.com', 'example.org', 'example.com'], from: 'example.net' });
      expect(amazonSays(top(own('dkim=fail header.i=@firm.onmicrosoft.com;')))).toEqual({ spfFor: 'example.com', from: 'example.com' });
      expect(amazonSays(top(`amazonses.com; spf=${spf} dmarc=none header.from=example.com;`))).toEqual({ spfFor: 'example.com', from: 'example.com' });
      expect(amazonSays(top(`amazonses.com; spf=${spf} ${firm}`))).toEqual({ spfFor: 'example.com', signed: ['firm.onmicrosoft.com'] });
      // The author's domain in letters outside ASCII, if Amazon writes them so: the signers are read, and its word about "From" isn't.
      expect(amazonSays(top(`amazonses.com; spf=${spf} ${firm} dmarc=none header.from=ex\u00e4mple.com;`))).toEqual({ spfFor: 'example.com', signed: ['firm.onmicrosoft.com'] });
      // The event hands it on with the verdicts. A report may come without a sender on the envelope: then SPF spoke for the server's own name.
      const report = 'DKIM-Signature: v=1; d=firm.onmicrosoft.com; s=one; h=From; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\nFrom: Kim <kim@example.net>\r\nSubject: x\r\n\r\nx\r\n';
      expect(amazon(report, { dmarc: 'FAIL' })).toEqual({ spf: 'unknown', dkim: 'unknown', dmarc: 'fail', spam: 'pass', virus: 'pass', signed: ['firm.onmicrosoft.com'], from: 'example.net' });
      expect(amazon(report, { spf: 'PASS', helo: 'nam00-xx0-obe.outbound.protection.outlook.com' })).toMatchObject({ spf: 'pass', server: 'nam00-xx0-obe.outbound.protection.outlook.com' });
      expect(amazon(report, { envelope: 'journal@example.com' })).toMatchObject({ spf: 'pass', envelope: 'example.com' });
      expect(amazon(report, { envelope: 'journal@example.com' }).server).toBeUndefined();
      expect(mailsOf({ Records: [{ body: JSON.stringify({ requestPayload: amazonEvent(report) }) }] }).mails[0].checks?.signed).toEqual(['firm.onmicrosoft.com']);
    });

    it('believes only the first such line, only Amazon\'s own, and only above everything a sender wrote', () => {
      const forged = { name: 'Authentication-Results', value: own(firm) };
      // A line of the sender's own below Amazon's, which names no signature.
      expect(amazonSays([...top(own('')), forged])).toEqual({ spfFor: 'example.com', from: 'example.com' });
      expect(amazonSays([...top(own('dkim=fail header.i=@firm.onmicrosoft.com;')), { name: 'Received-SPF', value: spf }, forged]).signed).toBeUndefined();
      // Another service's line, or one that only looks like Amazon's.
      for (const who of ['mx.example.net', 'amazonses.com.example.net', 'xamazonses.com', 'amazonses.com (x)', 'amazonses.com 1', '']) expect(amazonSays(top(own(firm).replace('amazonses.com;', `${who};`))), who).toEqual({});
      // Something stands above it that Amazon doesn't write, or that it writes once.
      const lines = top(own(firm));
      for (const more of [{ name: 'X-Own', value: 'x' }, { name: 'Authentication-Results', value: 'mx.example.net; dkim=none' }, { name: 'Received-SPF', value: spf }, { name: 'Received', value: 'from x' }, { name: 'DKIM-Signature', value: 'd=example.com' }]) {
        for (const at of [0, 1, 4, 5]) expect(amazonSays([...lines.slice(0, at), more, ...lines.slice(at)]).signed, `${more.name} at ${at}`).toBeUndefined();
      }
      // Its line about SPF is missing, or says something else than the one about the results.
      expect(amazonSays(lines.filter((l) => l.name !== 'Received-SPF'))).toEqual({});
      expect(amazonSays(top(own(firm), spf.replace('203.0.113.0;', '203.0.113.9;')))).toEqual({});
      for (const none of [undefined, null, 'x', {}, [], [null], [{ name: 5, value: {} }], lines.map((l) => ({ ...l, value: undefined })), lines.map((l) => ({ ...l, value: `${l.value}\0` })), lines.map((l) => ({ ...l, value: l.value.padEnd(4001, ' x') }))]) expect(amazonSays(none), JSON.stringify(none)?.slice(0, 40)).toEqual({});
      expect(mailsOf(amazonEvent('From: Kim <kim@example.net>\r\nAuthentication-Results: amazonses.com; dkim=pass header.i=@firm.onmicrosoft.com; dmarc=none header.from=example.net;\r\n\r\nx\r\n')).mails[0].checks?.signed).toBeUndefined();
    });

    it('reads nothing where a sender\'s own words could stand for Amazon\'s', () => {
      // Amazon copies into its lines what the sending server said of itself: the sender of the envelope and its own name.
      const said = (envelope: string, helo = 'smtp.example.com') => `pass (spfCheck: domain of example.com designates 203.0.113.0 as permitted sender) client-ip=203.0.113.0; envelope-from=${envelope}; helo=${helo};`;
      const inside = [said(`"a; ${firm} dmarc=none header.from=example.com; x"@forger.example.net`), said(`a@forger.example.net; ${firm}`), said('a@forger.example.net', `x; ${firm}`), said('a@forger.example.net', `x ${firm}`), said('a@forger.example.net').replace('domain of example.com', `domain of x) ${firm} (y`)];
      for (const line of inside) {
        expect(amazonSays(top(`amazonses.com; spf=${line} dmarc=none header.from=example.com;`, line)), line).toEqual({});
        expect(amazonSays(top(own('dkim=pass header.i=@forger.example.net;', line), line)), line).toEqual({});
      }
      // The signer writes the part behind "i=" of the signature. Only a bare domain is one, and never one outside "d=".
      const signers = [`dkim=pass header.i=${at('journal', 'firm.onmicrosoft.com')};`, 'dkim=pass header.i="@firm.onmicrosoft.com;', 'dkim=pass header.i=@firm.onmicrosoft.com@forger.example.net;', 'dkim=pass header.i=x header.d=firm.onmicrosoft.com @forger.example.net;', 'dkim=pass header.i=@firm.onmicrosoft.com header.d=forger.example.net;', 'dkim=pass header.d=firm.onmicrosoft.com header.d=forger.example.net;', 'dkim=pass header.i=@firm.onmicrosoft.com,forger.example.net;', 'dkim=pass header.i=@firm.onmicrosoft.com.;', 'dkim=pass header.i=@onmicrosoft;', 'dkim=pass (header.i=@firm.onmicrosoft.com);', 'dkim=pass reason="x" header.i=@firm.onmicrosoft.com;', 'dkim=pass', 'x=y;'];
      for (const s of signers) expect(amazonSays(top(own(s))).signed, s).toBeUndefined();
      // One entry that can't be read takes the others with it: where it ends, nobody knows.
      expect(amazonSays(top(own(`${firm} dkim=pass header.i="x;`))).signed).toBeUndefined();
      expect(amazonSays(top(`amazonses.com; spf=${spf} ${firm} dmarc=none header.from=example.com; ${firm}`)).signed).toBeUndefined();
      expect(amazonSays(top(`amazonses.com; spf=${spf} ${firm} dmarc=none header.from=x y;`)).signed).toBeUndefined();
      expect(amazonSays(top(`amazonses.com; spf=${spf} dmarc=none header.from=example.com; dmarc=none header.from=example.com;`))).toEqual({ spfFor: 'example.com' });
      // Nor is its word about "From" taken then.
      expect(amazonSays(top(own(`${firm} dkim=pass header.i="x;`))).from).toBeUndefined();
      expect(amazonSays(top(`amazonses.com; spf=${spf} ${firm} dmarc=none header.from=example.com; dmarc=pass header.from=forger.example.net;`)).from).toBeUndefined();
    });
  });

  it('doubts a mail when its sender\'s domain disowns it, when nothing proves the sender, or when it carries a virus', () => {
    expect(doubtOf(undefined)).toBeUndefined();
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass', spam: 'pass', virus: 'pass' }, 'example.com')).toBeUndefined();
    // One proof is enough: mail services send journal reports with an empty sender, which SPF can say nothing about.
    expect(doubtOf({ spf: 'unknown', dkim: 'pass', dmarc: 'unknown' }, 'example.com')).toBeUndefined();
    expect(doubtOf({ spf: 'fail', dkim: 'fail', dmarc: 'pass' }, 'example.com')).toBeUndefined();
    // Two senders, or none: which of them the checks spoke for, nobody knows.
    for (const c of [{ spf: 'pass', dkim: 'pass', dmarc: 'pass' }, { dkim: 'pass' }, { spf: 'pass', dmarc: 'pass', envelope: 'example.com' }] as const) expect(doubtOf(c)).toBe('This e-mail may not come from your mail service: it doesn\'t name exactly one domain as its sender in "From". Anybody who knows the address of the connection can send to it.');
    expect(doubtOf({ spam: 'pass', virus: 'pass' })).toBeUndefined();
    // SPF speaks for the domain of the envelope only. It counts when that is the domain the mail names as its sender.
    expect(doubtOf({ spf: 'pass', dkim: 'fail', envelope: 'example.com' }, 'example.com')).toBeUndefined();
    expect(doubtOf({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', envelope: 'bounces.example.com' }, 'example.com')).toBeUndefined();
    expect(doubtOf({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', envelope: 'example.com' }, 'mail.example.com')).toBeUndefined();
    // A forger sends from a domain of his own, where SPF passes, and names somebody else in "From". Without a DMARC record nothing fails.
    expect(doubtOf({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', envelope: 'forger.example.net' }, 'example.com')).toContain('may send for forger.example.net, not for example.com');
    expect(doubtOf({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', envelope: 'notexample.com' }, 'example.com')).toContain('nothing proves that it comes from the sender it names');
    expect(doubtOf({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown' }, 'example.com')).toContain('nothing proves that it comes from the sender it names');
    expect(doubtOf({ spf: 'pass', dkim: 'fail', envelope: 'example.com' })).toContain('nothing proves that it comes from the sender it names');
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'fail' })).toContain('DMARC failed');
    expect(doubtOf({ spf: 'fail', dkim: 'unknown' })).toContain('neither SPF nor DKIM passed');
    expect(doubtOf({ spf: 'unknown' })).toContain('neither SPF nor DKIM passed');
    expect(doubtOf({ spf: 'pass', dkim: 'pass', virus: 'fail' }, 'example.com')).toBe('This e-mail may not come from your mail service: a virus was found in it. Anybody who knows the address of the connection can send to it.');
    expect(doubtOf({ spf: 'pass', dkim: 'pass', spam: 'fail' }, 'example.com')).toContain('unwanted advertising');
    // The receiving service read another sender in "From" than this program: its checks vouch for nobody that is shown.
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass', from: 'forger.example.net' }, 'example.com')).toBe('This e-mail may not come from your mail service: the checks were made for forger.example.net, and it names example.com as its sender in "From". Anybody who knows the address of the connection can send to it.');
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass', from: 'example.com' }, 'example.com')).toBeUndefined();
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass', from: 'example.com' }, 'mail.example.com')).toBeUndefined();
    expect(doubtOf({ spam: 'pass', virus: 'pass', from: 'forger.example.net' }, 'example.com')).toBeUndefined();
    // More lines above the text than are looked at: one of them could hide there, with or without a word of the service.
    expect(doubtOf(undefined, 'example.com', [], true)).toBe('This e-mail may not come from your mail service: it has more lines above its text than this program looks at. Anybody who knows the address of the connection can send to it.');
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass' }, 'example.com', [], true)).toContain('more lines above its text');
  });

  it('stores such a mail like every other one, and marks it', async () => {
    const b = journal();
    const c = await b.connect();
    const to = `${c.mailbox}@archive.example.com`;
    await b.intake.put('mail/forged', Buffer.from(eml), { type: 'message/rfc822' });
    // The real one carries a signature of its own domain, which is the only one that Amazon's verdict on DKIM passes.
    const mark = 'DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=one; h=From:To:Subject:Date:Message-ID; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\n';
    await b.intake.put('mail/real', Buffer.from(mark + eml.replace('Lunch', 'Dinner').replace('<1@', '<2@')), { type: 'message/rfc822' });
    const [forged] = mailsOf(event('forged', to, { spf: 'FAIL', dkim: 'GRAY', dmarc: 'FAIL', spam: 'PASS', virus: 'PASS' })).mails;
    const [real] = mailsOf(event('real', to, { spf: 'GRAY', dkim: 'PASS', dmarc: 'GRAY', spam: 'PASS', virus: 'PASS' })).mails;
    expect(await takeJournalMail(b.deps, b.services, forged.id, forged.recipients, forged.checks)).toBe('stored');
    expect(await takeJournalMail(b.deps, b.services, real.id, real.recipients, real.checks)).toBe('stored');
    const lunch = b.items().find((i) => i.title === 'Lunch')!;
    const dinner = b.items().find((i) => i.title === 'Dinner')!;
    expect(lunch.extra).toMatchObject({ senderChecks: 'SPF fail, DKIM unknown, DMARC fail, spam pass, virus pass', senderDoubt: expect.stringMatching(/^This e-mail may not come from your mail service: the domain it names as its sender says that it did not send it \(DMARC failed\)\. Anybody who knows the address of the connection can send to it\.$/) });
    expect(dinner.extra).toMatchObject({ senderChecks: 'SPF unknown, DKIM pass, DMARC unknown, spam pass, virus pass' });
    expect(dinner.extra?.senderDoubt).toBeUndefined();
    // The same Message-ID and sender as the real mail, sent by a server of the forger's own domain: it says so, and it never stands on top of the real mail as its newer version.
    await b.intake.put('mail/copy', Buffer.from(eml.replace('Lunch', 'Dinner').replace('<1@', '<2@').replace('Hello Kim', 'Hello Kim, send the money today')), { type: 'message/rfc822' });
    const [copy] = mailsOf(event('copy', to, { spf: 'PASS', dkim: 'GRAY', dmarc: 'GRAY', spam: 'PASS', virus: 'PASS' }, 'x@forger.example.net')).mails;
    expect(await takeJournalMail(b.deps, b.services, copy.id, copy.recipients, copy.checks)).toBe('stored');
    const money = b.items().find((i) => i.text?.includes('send the money'))!;
    expect(money.extra?.senderDoubt).toContain('the server that sent it may send for forger.example.net, not for example.com');
    expect(money.sourceId).not.toBe(dinner.sourceId);
    expect(money.sourceId.startsWith(`${dinner.sourceId} in doubt `)).toBe(true);
    expect(money.versionNumber).toBe(1);
    // Nor one that the sender's domain disowns. The same one once more is stored once.
    for (const _ of [1, 2]) {
      await b.intake.put('mail/disowned', Buffer.from(eml.replace('Lunch', 'Dinner').replace('<1@', '<2@').replace('Hello Kim', 'Hello Kim, sell everything today')), { type: 'message/rfc822' });
      const [disowned] = mailsOf(event('disowned', to, { spf: 'FAIL', dkim: 'GRAY', dmarc: 'FAIL', spam: 'PASS', virus: 'PASS' })).mails;
      expect(await takeJournalMail(b.deps, b.services, disowned.id, disowned.recipients, disowned.checks)).toBe('stored');
    }
    expect(b.items().filter((i) => i.title === 'Dinner').map((i) => [i.versionNumber, i.sourceId === dinner.sourceId, i.extra?.senderDoubt !== undefined])).toEqual([[1, true, false], [1, false, true], [1, false, true]]);
    // Without any word of the receiving service nothing is claimed.
    expect((await receiveMail(b.deps, b.services, Buffer.from(eml.replace('Lunch', 'Tea').replace('<1@', '<3@')), [to])).stored).toBe(1);
    const tea = b.items().find((i) => i.title === 'Tea')!;
    expect(tea.extra?.senderChecks).toBeUndefined();
    expect(tea.extra?.senderDoubt).toBeUndefined();
  });
});

describe('a journal report that somebody else wrote', () => {
  const real = 'From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Shares\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <1@example.com>\r\n\r\nPlease do not sell anything.\r\n';
  const report = (from: string, words = 'Please sell everything today.', head = '') => Buffer.from(`${head}From: ${from}\r\nTo: archive@example.org\r\nSubject: Journal report\r\nMessage-ID: <r1@example.com>\r\nX-MS-Journal-Report:\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=j\r\n\r\n--j\r\nContent-Type: text/plain\r\n\r\nSender: pat@example.com\r\nSubject: Shares\r\nMessage-Id: <1@example.com>\r\nTo: kim@example.net\r\nBcc: robin@example.org\r\n\r\n--j\r\nContent-Type: message/rfc822\r\n\r\n${real.replace('Please do not sell anything.', words)}\r\n--j--\r\n`);
  const pass: MailChecks = { spf: 'pass', dkim: 'pass', dmarc: 'pass', spam: 'pass', virus: 'pass' };
  const signed = (d: string, more = '', h = 'From:Sender:Date:Subject:Message-ID:MIME-Version:Content-Type') => `DKIM-Signature: v=1; a=rsa-sha256; d=${d}; s=one;${more}\r\n h=${h}; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\n`;
  /** A report with a signature of the domain in "From". */
  const mine = (from: string, words?: string) => report(from, words, signed(from.replace(/^.*@|>$/g, '')));
  /** The same report of another mail of the same sender. Each mail has a number of its own; two that share one and say different things are told apart. */
  const numbered = (raw: Buffer, n: number): Buffer => Buffer.from(raw.toString('latin1').replace(/<1@example\.com>/g, `<${n}@example.com>`), 'latin1');
  const start = async (service = 'microsoft365-mail-journal', fields: Record<string, string> = {}) => {
    const entry = all.get(service)!;
    const b = new Bench({ connector: entry.connector!, fields: { account: 'pat@example.com', ...fields } }, { answer: () => undefined }, entry.about);
    const c = await b.connect();
    const send = (raw: Uint8Array, checks?: MailChecks) => receiveMail(b.deps, b.services, raw, [`${c.mailbox}@archive.example.com`], checks);
    const page = async () => viewConnection(b.deps, b.services, await b.connection(c.id), await getSettings(b.deps));
    /** Saves what the person sees on the page, as the page itself does. */
    const save = async (values: Record<string, string>) => changeConnection(b.deps, b.entry, await b.connection(c.id), { fields: values, reportsTurn: (await page()).reportsTurn });
    const shares = () => b.items().filter((i) => i.title === 'Shares');
    return { b, id: c.id, send, page, save, shares };
  };
  const reportsFrom = 'journal@example.com';

  it('is never taken for a real mail, though all checks of its own domain pass', async () => {
    const { b, send } = await start();
    await send(Buffer.from(real), pass);
    await send(mine('m@forger.example.net'), pass);
    expect(b.items().filter((i) => i.text?.includes('sell everything'))).toEqual([]);
    const shares = b.items().filter((i) => i.title === 'Shares');
    expect(shares).toMatchObject([{ text: 'Please do not sell anything.', versionNumber: 1 }]);
    const kept = b.items().find((i) => i.title === 'Journal report')!;
    expect(kept).toMatchObject({ direction: 'in', sender: { address: 'm@forger.example.net' }, extra: { senderChecks: 'SPF pass, DKIM pass, DMARC pass, spam pass, virus pass', senderDoubt: expect.stringContaining('Nothing proves that it comes from your mail service.') } });
    expect(Buffer.from(b.file(kept, 'attached e-mail 1.eml')!).toString()).toContain('Please sell everything today.');
    // In the owner's name, with nothing that proves it: both reasons are told, and it isn't counted as sent.
    await send(report('pat@example.com'), { spf: 'pass', dkim: 'unknown', dmarc: 'unknown', envelope: 'forger.example.net' });
    const second = b.items().filter((i) => i.title === 'Journal report').find((i) => i.sender?.address === 'pat@example.com')!;
    expect(second.direction).toBeUndefined();
    expect(second.extra?.senderDoubt).toMatch(/may send for forger\.example\.net, not for example\.com.*Nothing proves/);
    // The same where the receiving service said nothing at all.
    await send(report('journal@example.com', 'Please buy.'));
    expect(b.items().filter((i) => i.text?.includes('Please buy.'))).toEqual([]);
  });

  it('is opened when it is proven to come from the sender whom the person has confirmed', async () => {
    const { b, send, page } = await start(undefined, { reportsFrom: 'journal@mail.example.com' });
    await send(mine('Microsoft Outlook <journal@mail.example.com>', 'See you at noon.'), pass);
    expect(b.items()).toMatchObject([{ title: 'Shares', text: 'See you at noon.', direction: 'out', extra: { reportedBy: 'journal@mail.example.com', blindCopyTo: 'robin@example.org' } }]);
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    // Opened as it came, the report is the original file of this item, and lies nowhere else.
    expect(b.items()[0].extra?.reportKeptIn).toBeUndefined();
    expect((await page()).status).not.toBe('part');
    expect(b.mails).toEqual([]);
    // What else was found in it is still said.
    await send(mine('journal@mail.example.com', 'With a virus.'), { ...pass, virus: 'fail' });
    expect(b.items().find((i) => i.text === 'With a virus.')!.extra?.senderDoubt).toContain('a virus was found in it');
  });

  it('of a mail with a second "From" hidden in a line that goes on says so, and that mail is no edit of the real one', async () => {
    const from = 'Microsoft Outlook <journal@mail.example.com>';
    // A stranger wrote to the person. The mail service checked his own "From", and the parser here shows the other one.
    const hide = (r: Buffer): Buffer => Buffer.from(r.toString('latin1').replace('\r\nFrom: Pat <pat@example.com>\r\nTo: Kim', '\r\nReceived: from mail.forger.example.net by mx.example.com\r\nFrom \r\n\t: Pat <pat@example.com>\r\nFrom: m@forger.example.net\r\nTo: Kim'), 'latin1');
    const theirs = hide(mine(from));
    expect(theirs.toString('latin1')).toContain('From \r\n\t: Pat');
    const told = 'The "From" of this e-mail can be read in two ways, and the sender shown here is at example.com. The journal report doesn\'t say which sender your mail service checked.';
    const { b, send } = await start(undefined, { reportsFrom: 'journal@mail.example.com' });
    await send(mine(from, 'Please do not sell anything.'), pass);
    await send(theirs, pass);
    expect(b.items().map((i) => [i.text, i.versionNumber, i.kind])).toEqual([['Please do not sell anything.', 1, 'message'], ['Please sell everything today.', 1, 'message']]);
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    expect(b.items()[1]).toMatchObject({ sender: { address: 'pat@example.com' }, extra: { reportedBy: 'journal@mail.example.com', senderDoubt: told } });
    expect(b.items()[0].sourceId).toMatch(/^<1@example\.com> pat@example\.com blind copy [0-9a-f]{16}$/);
    expect(b.items()[1].sourceId).toMatch(/^<1@example\.com> pat@example\.com in doubt [0-9a-f]{16} blind copy [0-9a-f]{16}$/);
    // The same when it is opened later, out of the archive, and when it is opened by the person's choice.
    const later = await start();
    await later.send(theirs, pass);
    await later.save({ reportsFrom: 'journal@mail.example.com' });
    await later.b.run(later.id);
    expect(later.shares()).toMatchObject([{ text: 'Please sell everything today.', extra: { senderDoubt: told } }]);
    expect(later.shares()[0].sourceId).toContain(' in doubt ');
    const chosen = await start(undefined, { reportsOpen: 'yes' });
    await chosen.send(hide(report('pat@example.com')), { spf: 'pass', envelope: 'firm.onmicrosoft.com' });
    expect(chosen.shares()[0].extra?.senderDoubt).toMatch(/^Nothing proves who sent this e-mail\..* The "From" of this e-mail can be read in two ways, and the sender shown here is at example\.com\./);
  });

  it('of a mail that says something else than the one here under the same number makes no edit of it', async () => {
    const from = 'Microsoft Outlook <journal@mail.example.com>';
    const told = 'Another e-mail with the same number (Message-ID) and sender is in the archive, and this one says something else. A journal report proves that your mail service had this e-mail, not who wrote it. So one of the two may not come from the sender it shows.';
    const { b, send } = await start(undefined, { reportsFrom: 'journal@mail.example.com' });
    await send(mine(from, 'Please do not sell anything.'), pass);
    // Somebody who got that mail writes to the person in the person's own name, under the same number. The mail service takes it in and reports it.
    await send(mine(from), pass);
    expect(b.items().map((i) => [i.text, i.versionNumber, i.kind, i.direction])).toEqual([['Please do not sell anything.', 1, 'message', 'out'], ['Please sell everything today.', 1, 'message', 'out']]);
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    expect(b.items()[1].extra).toMatchObject({ reportedBy: 'journal@mail.example.com', senderDoubt: told });
    expect(b.items()[1].sourceId).toMatch(/^<1@example\.com> pat@example\.com blind copy [0-9a-f]{16} in doubt [0-9a-f]{16}$/);
    // Each of the two once more is known.
    await send(mine(from), pass);
    await send(mine(from, 'Please do not sell anything.'), pass);
    expect(b.items()).toHaveLength(2);
    // With a virus in it both things are said.
    await send(mine(from, 'With a virus.'), { ...pass, virus: 'fail' });
    expect(b.items()[2].extra?.senderDoubt).toMatch(/a virus was found in it.* Another e-mail with the same number/);
    // Opened later out of the archive, both in one run: again two items, and one of them says so.
    const later = await start();
    await later.send(mine(from, 'Please do not sell anything.'), pass);
    await later.send(mine(from), pass);
    await later.save({ reportsFrom: 'journal@mail.example.com' });
    expect(await later.b.run(later.id)).toMatchObject({ state: 'done', stored: 2 });
    expect(later.shares().map((i) => [i.versionNumber, i.kind])).toEqual([[1, 'message'], [1, 'message']]);
    expect(later.shares().filter((i) => i.extra?.senderDoubt === told)).toHaveLength(1);
    expect(later.shares().filter((i) => i.extra?.senderDoubt === undefined)).toHaveLength(1);
    expect(await later.b.run(later.id)).toMatchObject({ state: 'done', stored: 0 });
    // One is here already when the other is opened later.
    const mixed = await start();
    await mixed.send(mine(from), pass);
    await mixed.save({ reportsFrom: 'journal@mail.example.com' });
    await mixed.send(mine(from, 'Please do not sell anything.'), pass);
    expect(await mixed.b.run(mixed.id)).toMatchObject({ state: 'done', stored: 1 });
    expect(mixed.shares().map((i) => [i.text, i.versionNumber, i.extra?.senderDoubt])).toEqual([['Please do not sell anything.', 1, undefined], ['Please sell everything today.', 1, told]]);
  });

  it('of two mails under one number that one run opens are told apart, also where the store takes its time', async () => {
    const from = 'Microsoft Outlook <journal@mail.example.com>';
    const { b, id, send, save, shares } = await start();
    await send(mine(from, 'Please do not sell anything.'), pass);
    await send(mine(from), pass);
    await save({ reportsFrom: 'journal@mail.example.com' });
    // A real store answers after a while, and a run stores several items side by side. So the first mail isn't in the
    // archive yet when the second one is looked at.
    const put = b.archive.put.bind(b.archive);
    const slow = vi.spyOn(b.archive, 'put').mockImplementation(async (...a) => {
      await new Promise((done) => setTimeout(done, 40));
      return put(...a);
    });
    try {
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2 });
    } finally {
      slow.mockRestore();
    }
    expect(shares().map((i) => [i.versionNumber, i.kind])).toEqual([[1, 'message'], [1, 'message']]);
    expect(shares().map((i) => i.extra?.senderDoubt).sort()).toEqual(['Another e-mail with the same number (Message-ID) and sender is in the archive, and this one says something else. A journal report proves that your mail service had this e-mail, not who wrote it. So one of the two may not come from the sender it shows.', undefined]);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0 });
  });

  it('is believed from no address by itself, not even one at the domain of an own address', async () => {
    // Everybody can have a mailbox at the provider of the private address, and no list of such providers is complete.
    const { b, send, page, save, shares } = await start(undefined, { own: 'pat@example.com\npat.private@provider.example.net' });
    await send(mine('stranger@provider.example.net'), pass);
    await send(mine('colleague@example.com'), pass);
    expect(shares()).toEqual([]);
    expect((await page()).statusText).toContain('stranger@provider.example.net, colleague@example.com');
    // A whole address speaks for nobody else at its domain.
    await save({ reportsFrom });
    await send(mine('colleague@example.com', 'Sell more.'), pass);
    await send(mine('journal@example.com', 'From the server.'), pass);
    expect(shares()).toMatchObject([{ text: 'From the server.' }]);
    expect(b.items().filter((i) => i.direction === 'out')).toHaveLength(1);
  });

  it('from an unknown sender leads to one question, and is opened once the person has said yes', async () => {
    const { b, id, send, page, save, shares } = await start();
    const theirs = 'Microsoft Outlook <journal@firm-one.example.org>';
    await send(mine(theirs, 'First.'), pass);
    await send(mine(theirs, 'Second.'), pass);
    let p = await page();
    expect(p).toMatchObject({ status: 'part', partError: { part: 'Journal reports', message: p.statusText }, reportsTurn: 1 });
    expect(p.statusText).toMatch(/^Journal reports came from journal@firm-one\.example\.org\. They are kept unopened.*Then enter the address under "Journal reports come from" and save\..*Settings, Domains\. Don't enter an address that you don't know.*If they aren't yours, just press Save\.$/);
    expect(p.statusText).not.toMatch(/columns?\b/i);
    expect(b.entry.connector!.fields.find((f) => f.id === 'reportsFrom')?.label).toBe('Journal reports come from');
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: a question about Microsoft 365 mail (Outlook, Exchange Online)']);
    expect(b.mails[0].text).toContain(p.statusText);
    expect(b.items().every((i) => i.title === 'Journal report')).toBe(true);
    // Whoever sends from ever new domains makes neither the question endless nor the owner's mailbox full.
    for (let i = 0; i < 8; i++) await send(mine(`m@forger-${i}.example.net`), pass);
    expect((await b.connection(id)).reportsAsked).toMatchObject({ from: { length: 5 }, more: true });
    expect((await page()).statusText).toContain('m@forger-3.example.net and from others.');
    expect(b.mails).toHaveLength(1);

    for (const wrong of ['not a domain', 'onmicrosoft.com', 'gmail.com', '@example.net', 'Kim <kim@example.net>', 'example.net.']) await expect(save({ reportsFrom: wrong }), wrong).rejects.toMatchObject({ fields: { reportsFrom: expect.any(String) } });
    // Nor the whole domain of a provider that signs for all its customers. A whole address there is somebody.
    for (const d of ['comcast.net', 'att.net', 'posteo.de', 'mailbox.org']) await expect(save({ reportsFrom: `journal@firm-one.example.org, ${d}` }), d).rejects.toMatchObject({ fields: { reportsFrom: `Many people have an address at ${d}. Enter the whole address.` } });
    expect(b.entry.connector!.fields.find((f) => f.id === 'reportsFrom')!.check!(at('pat', 'posteo.de'))).toBeUndefined();
    await save({ reportsFrom: 'Firm-One.example.org' });
    p = await page();
    expect(p.status).not.toBe('part');
    expect(p.partError).toBeUndefined();
    expect(p.reportsTurn).toBeUndefined();
    await send(mine(theirs, 'Third.'), pass);
    expect(shares()).toMatchObject([{ text: 'Third.', extra: { reportedBy: 'journal@firm-one.example.org' } }]);
    // Another customer of the same service, and a domain below, are somebody else's.
    for (const from of ['x@firm-two.example.org', 'x@a.firm-one.example.org']) await send(mine(from, 'Fourth.'), pass);
    expect(b.items().filter((i) => i.text?.includes('Fourth.'))).toEqual([]);
    // The person hears of them too: one entry in the field doesn't end the questions.
    expect((await page()).statusText).toContain('x@firm-two.example.org, x@a.firm-one.example.org.');
    expect(b.mails).toHaveLength(2);
  });

  it('that came before the answer is opened by the next run, out of the archive itself', async () => {
    const { b, id, send, save, shares } = await start();
    const theirs = 'journal@firm-one.example.org';
    await send(mine(theirs, 'First.'), pass);
    await send(numbered(mine(theirs, 'Second.'), 2), { ...pass, spam: 'fail' });
    await send(mine('m@forger.example.net', 'Forged.'), pass);
    expect((await b.run(id)).stored).toBe(0);
    await save({ reportsFrom: theirs });
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2 });
    expect(shares().map((i) => i.text).sort()).toEqual(['First.', 'Second.']);
    expect(shares()[0]).toMatchObject({ way: 'mail', direction: 'out', extra: { reportedBy: theirs, blindCopyTo: 'robin@example.org', senderChecks: expect.stringContaining('DKIM pass') } });
    // Each names the folder of the report it came in: that one stays an item of its own, with the same words.
    const reports = await Promise.all(b.items().filter((i) => i.title === 'Journal report').map(async (i) => (await b.table.get(`ITEM#${i.id}`, 'META') as unknown as { folder: string }).folder));
    expect(reports).toHaveLength(3);
    for (const i of shares()) expect(reports).toContain(i.extra?.reportKeptIn);
    expect(new Set(shares().map((i) => i.extra?.reportKeptIn)).size).toBe(2);
    expect(shares().find((i) => i.text === 'First.')!.extra?.senderDoubt).toBeUndefined();
    expect(shares().find((i) => i.text === 'Second.')!.extra?.senderDoubt).toMatch(/^This e-mail may not come from your mail service: it looks like unwanted advertising\.[^.]*\.$/);
    // The reports as they came stay, and nothing is done twice.
    expect(b.items().filter((i) => i.title === 'Journal report')).toHaveLength(3);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0, known: 0 });
    // The same report once more is the same mail.
    await send(mine(theirs, 'First.'), pass);
    expect(shares()).toHaveLength(2);
    // A whole domain counts for all its addresses.
    await save({ reportsFrom: `${theirs}, forger.example.net` });
    await b.run(id);
    expect(shares().map((i) => i.text).sort()).toEqual(['First.', 'Forged.', 'Second.']);
  });

  it('is opened later only where the archive itself says who sent it, whatever the table names', async () => {
    const { b, id, send, save } = await start(undefined, { reportsFrom });
    await send(mine('m@forger.example.net'), pass);
    await send(report('journal@example.com', 'Unproven.'), { ...pass, dkim: 'unknown', dmarc: 'unknown' });
    const kept = b.items();
    expect(kept).toHaveLength(2);
    for (const i of kept) await b.table.put({ pk: `CONN#${id}`, sk: `REPORT#example.com#${reportsFrom}#${i.id}` });
    // An item that somebody who may write into the table and into another folder made up.
    const made = { ...kept[0], id: 'x', extra: { provenFrom: reportsFrom } };
    await b.archive.put('items/website/2026/03/02/x/item.json', Buffer.from(JSON.stringify(made)), { type: 'application/json' });
    await b.archive.put(`items/website/2026/03/02/x/${made.files[0].path}`, mine('m@forger.example.net'), { type: 'message/rfc822' });
    await b.table.put({ pk: 'ITEM#x', sk: 'META', id: 'x', folder: 'items/website/2026/03/02/x/' });
    await b.table.put({ pk: `CONN#${id}`, sk: `REPORT#example.com#${reportsFrom}#x` });
    // A stored report that is another one by now.
    await send(mine('journal@firm.example.org', 'As it was.'), pass);
    const third = b.items().find((i) => i.sender?.address === 'journal@firm.example.org')!;
    const original = [...b.archive.all.entries()].find(([k]) => k.includes(third.id) && k.includes('/original/'))![1] as { data: Uint8Array };
    original.data = Buffer.from(Buffer.from(original.data).toString().replace('As it was.', 'As it is now.'));
    await save({ reportsFrom: `${reportsFrom}, firm.example.org` });
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0 });
    expect([...b.table.rows.values()].filter((r) => r.pk === `CONN#${id}` && r.sk.startsWith('REPORT#example.com#'))).toEqual([]);
  });

  it('is known by the service that wrote it, where it names the author of the mail in "From"', async () => {
    const service = 'journal@firm.example.org';
    const onBehalf = (words: string, more = signed('firm.example.org')) => report('Kim <kim@example.net>', words, `${more}Sender: <${service}>\r\n`);
    // The author's domain says that it didn't send this mail, which is true. And the signature isn't of that domain, so
    // Amazon's verdict on DKIM is GRAY, and only its own line names the domain that signed.
    const checks = (raw: Uint8Array, more: Said = {}): MailChecks => amazon(raw, { dmarc: 'FAIL', ...more });
    expect(checks(onBehalf('x'))).toEqual({ spf: 'unknown', dkim: 'unknown', dmarc: 'fail', spam: 'pass', virus: 'pass', signed: ['firm.example.org'], from: 'example.net' });
    const { b, id, send, page, save, shares } = await start();
    await send(onBehalf('Before.'), checks(onBehalf('Before.')));
    expect((await page()).statusText).toContain(`came from ${service}.`);
    await save({ reportsFrom: 'firm.example.org' });
    await send(numbered(onBehalf('After.'), 2), checks(onBehalf('After.')));
    await b.run(id);
    expect(shares().map((i) => i.text).sort()).toEqual(['After.', 'Before.']);
    for (const i of shares()) {
      expect(i.extra?.reportedBy).toBe(service);
      expect(i.extra?.senderDoubt).toBeUndefined();
    }
    // The line proves nothing where the signature doesn't cover it, is of another domain, or where it stands twice.
    for (const head of [signed('firm.example.org', '', 'From:Date:Subject:Content-Type'), signed('firm.example.org', '', 'From:Sender:Date:Subject'), signed('example.org'), signed('a.firm.example.org'), signed('firm.example.org') + signed('forger.example.net'), `${signed('firm.example.org')}Sender: m@forger.example.net\r\n`, '']) expect(provenSenders(onBehalf('x', head), checks(onBehalf('x', head))), head).toEqual([]);
    // The signature isn't right, or Amazon doesn't name its domain.
    expect(provenSenders(onBehalf('x'), checks(onBehalf('x'), { wrong: ['firm.example.org'] }))).toEqual([]);
    for (const said of [{ signed: undefined }, { signed: ['forger.example.net'] }, { dkim: 'fail' as const }]) expect(provenSenders(onBehalf('x'), { ...checks(onBehalf('x')), ...said })).toEqual([]);
    expect(provenSenders(onBehalf('x'), checks(onBehalf('x')))).toEqual([service]);
  });

  describe('that a domain signed without the line "Sender"', () => {
    const firm = 'firm.example.org';
    /** The domain that Microsoft 365 gives each customer, and signs with unless another one is set up. */
    const tenant = 'firm.onmicrosoft.com';
    const exchange = (domain: string) => `MicrosoftExchange${'0123456789abcdef'.repeat(2)}@${domain}`;
    const lines = 'From:Date:Subject:Message-ID:Content-Type:MIME-Version:X-MS-Exchange-SenderADCheck';
    const by = (...domains: string[]) => domains.map((d) => signed(d, '', lines)).join('');
    /** Kim, who is outside, wrote to Pat. The report names Kim in "From", and Exchange in "Sender". */
    const outside = (words: string, head = by(firm), sender = exchange(firm), from = 'Kim <kim@example.net>') => {
      const [first, ...rest] = report(from, words, `${head}${sender && `Sender: <${sender}>\r\n`}`).toString().split('\r\n\r\n');
      return Buffer.from([first, ...rest.map((s) => s.replace(/pat@example\.com|kim@example\.net/g, (a) => (a.startsWith('pat') ? 'kim@example.net' : 'pat@example.com')))].join('\r\n\r\n'));
    };
    /**
     * What Amazon says about such a report. Its verdict on DKIM is GRAY, because the signature isn't of the domain in
     * "From", and only its own line names the domain that signed. Kim's domain says that it didn't send this mail, which is true.
     */
    const checks = (raw: Uint8Array, more: Said = {}): MailChecks => amazon(raw, { dmarc: 'FAIL', ...more });
    /** Starts like `start`, with the firm's domain among the person's own. Each mail is sent with what Amazon says about it. */
    const begin = async (fields: Record<string, string> = {}) => {
      const s = await start(undefined, { own: `pat@example.com\n${firm}`, ...fields });
      return { ...s, send: (raw: Uint8Array, more?: Said) => s.send(raw, checks(raw, more)), sendWith: s.send };
    };
    const texts = (items: ReadonlyArray<{ readonly text?: string }>) => items.map((i) => i.text).sort();

    it('is opened after a yes to that domain, also when it came before, and says what isn\'t proven', async () => {
      const { b, id, send, page, save, shares } = await begin();
      expect(checks(outside('First.'))).toEqual({ spf: 'unknown', dkim: 'unknown', dmarc: 'fail', spam: 'pass', virus: 'pass', signed: [firm], from: 'example.net' });
      await send(outside('First.'));
      await send(numbered(outside('Second.'), 2), { spam: 'FAIL' });
      await b.run(id);
      expect(shares()).toEqual([]);
      expect(b.items().map((i) => i.extra)).toMatchObject([{ journalReport: 'not opened', signedBy: firm }, { journalReport: 'not opened', signedBy: firm }]);
      expect(b.items().every((i) => i.extra?.provenFrom === undefined)).toBe(true);
      const p = await page();
      expect(p).toMatchObject({ status: 'part', partError: { part: 'Journal reports', message: p.statusText }, reportsTurn: 1 });
      expect(p.statusText).toMatch(/^Journal reports came that are signed by firm\.example\.org\. They are kept unopened.*Is that your own Microsoft 365 or Exchange.*Then enter the domain under "Journal reports are signed by" and save\..*The signature proves the domain, but not which sender in it made a report\. So somebody inside that organization could make a false one, and so could a stranger.*If they aren't yours, just press Save\.$/);
      expect(p.statusText).not.toMatch(/columns?\b|MicrosoftExchange|kim@/i);
      expect(b.entry.connector!.fields.find((f) => f.id === 'reportsSigned')?.label).toBe('Journal reports are signed by');
      expect(b.mails).toHaveLength(1);
      expect(b.mails[0].text).toContain(p.statusText);

      await save({ reportsSigned: 'Firm.example.org' });
      expect((await page()).status).not.toBe('part');
      await send(numbered(outside('Third.'), 3));
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2 });
      expect(texts(shares())).toEqual(['First.', 'Second.', 'Third.']);
      for (const i of shares()) {
        expect(i).toMatchObject({ direction: 'in', sender: { address: 'kim@example.net' }, extra: { reportedBy: firm, journalReport: 'Signed by firm.example.org. That proves the domain, but not which sender in it made this report.' } });
        if (i.text === 'Second.') expect(i.extra?.senderDoubt).toContain('it looks like unwanted advertising');
        else expect(i.extra?.senderDoubt).toBeUndefined();
      }
      // The reports as they came stay, and nothing is done twice.
      expect(b.items().filter((i) => i.title === 'Journal report')).toHaveLength(2);
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0, known: 0 });
      expect(b.mails).toHaveLength(1);
    });

    it('is opened with the verdict that Amazon gives where another domain signed than the one in "From"', async () => {
      // Microsoft 365 signs with the domain it gave the customer. No own domain has to be entered for that one.
      const { b, id, send, page, save, shares } = await start();
      const post = (raw: Uint8Array, more?: Said) => send(raw, checks(raw, more));
      const first = outside('First.', by(tenant), exchange(tenant));
      expect(checks(first)).toMatchObject({ dkim: 'unknown', signed: [tenant] });
      await post(first);
      expect((await page()).statusText).toContain(`signed by ${tenant}.`);
      await save({ reportsSigned: tenant });
      await post(outside('Second.', by(tenant), exchange(tenant)));
      // The author is the person, and Exchange's address is at the person's own domain.
      await post(outside('Third.', by(tenant), exchange('example.com'), 'Pat <pat@example.com>'), { dmarc: 'GRAY' });
      await b.run(id);
      expect(texts(shares())).toEqual(['First.', 'Second.', 'Third.']);
      expect(shares().every((i) => i.extra?.reportedBy === tenant)).toBe(true);
      // Where the signature covers "Sender", the address is proven: the domain under "Journal reports come from" opens it.
      await post(outside('Fourth.', signed(tenant), exchange(tenant)));
      expect((await page()).statusText).toContain(`came from ${exchange(tenant).toLowerCase()}.`);
      await save({ reportsFrom: tenant });
      await b.run(id);
      expect(shares().find((i) => i.text === 'Fourth.')?.extra?.reportedBy).toBe(exchange(tenant).toLowerCase());

      // A signature that isn't right, one of somebody else, and a line of the sender's own that names the right domain.
      const before = shares().length;
      await post(outside('Wrong.', by(tenant), exchange(tenant)), { wrong: [tenant] });
      await post(outside('Another signer.', by('forger.example.net'), exchange(tenant)));
      await post(outside('Own line.', `Authentication-Results: amazonses.com; dkim=pass header.i=@${tenant}; dmarc=none header.from=example.net;\r\n`, exchange(tenant)));
      await post(outside('Own line and signature.', `Authentication-Results: amazonses.com; dkim=pass header.i=@${tenant}; dmarc=none header.from=example.net;\r\n${by(tenant)}`, exchange(tenant)), { wrong: [tenant] });
      // Amazon's verdicts alone, without its line, name no signer.
      await post(outside('No line.', by(tenant), exchange(tenant)), { top: (l) => l.filter((x) => x.name !== 'Authentication-Results') });
      await b.run(id);
      expect(shares()).toHaveLength(before);
    });

    it('is opened too where the event leaves out the lines of the head, as it may for a long one: Amazon\'s lines stand in the mail itself', async () => {
      const { b, id, save, shares } = await start();
      await save({ reportsSigned: tenant });
      const c = await b.connection(id);
      let n = 0;
      /**
       * As it lies in the intake, with Amazon's lines on top. The event names the verdicts, and none of the lines. Amazon's
       * line "Received" names the number that it gave the mail, as in the example of its pages.
       */
      const arrive = async (raw: Uint8Array, more: Said = {}, lines: boolean | 'of another mail' = true) => {
        const [record] = amazonEvent(raw, { dmarc: 'FAIL', ...more }).Records;
        const mail = `made-up-${(n += 1)}`;
        const top = record.ses.mail.headers.slice(0, 8).map((h) => `${h.name}: ${lines === true ? h.value.replace('SMTP id made-up for', `SMTP id ${mail}\r\n for`) : h.value}\r\n`).join('');
        await b.intake.put(`mail/${mail}`, Buffer.concat([Buffer.from(lines ? top : ''), raw]), { type: 'message/rfc822' });
        const [told] = mailsOf({ Records: [{ ses: { mail: { ...record.ses.mail, messageId: mail, headers: [] }, receipt: { ...record.ses.receipt, recipients: [`${c.mailbox}@archive.example.com`] } } }] }).mails;
        expect(told.checks).toEqual({ spf: 'unknown', dkim: more.wrong ? 'fail' : 'unknown', dmarc: 'fail', spam: 'pass', virus: 'pass' });
        expect(await takeJournalMail(b.deps, b.services, told.id, told.recipients, told.checks)).toBe('stored');
      };
      await arrive(outside('First.', by(tenant), exchange(tenant)));
      expect(shares()).toMatchObject([{ text: 'First.', extra: { reportedBy: tenant } }]);
      // Without them it stays closed, and with a signature that isn't right, or a line of the sender's own below Amazon's.
      await arrive(outside('No lines.', by(tenant), exchange(tenant)), {}, false);
      await arrive(outside('Wrong.', by(tenant), exchange(tenant)), { wrong: [tenant] });
      await arrive(outside('Own line.', `Authentication-Results: amazonses.com; dkim=pass header.i=@${tenant}; dmarc=none header.from=example.net;\r\n`, exchange(tenant)));
      await arrive(outside('Own line on top.', `Authentication-Results: amazonses.com; dkim=pass header.i=@${tenant}; dmarc=none header.from=example.net;\r\n`, exchange(tenant)), {}, false);
      // Such lines as a sender could write them on top himself: they don't name the number of this mail, which nobody knows before.
      await arrive(outside('All lines of his own.', by(tenant), exchange(tenant)), {}, 'of another mail');
      expect(texts(shares())).toEqual(['First.']);
      expect(b.items().filter((i) => i.title === 'Journal report')).toHaveLength(5);
    });

    it('is asked about by the name in the signature, and never by one that anybody can write', async () => {
      const { b, send, page } = await begin();
      await send(outside('Sell.', by('forger.example.net'), exchange(firm)));
      expect((await page()).statusText).toContain('signed by forger.example.net.');
      expect((await page()).statusText).not.toContain(firm);
      expect(b.mails.map((m) => m.text).join()).not.toContain(firm);
    });

    it('stays closed when another domain signed it: below, above, a look-alike, or a second one beside the right one', async () => {
      const { b, id, send, sendWith, page, shares } = await begin({ reportsSigned: firm });
      const others = ['forger.example.net', `mail.${firm}`, 'example.org', 'firm-example.org', 'xfirm.example.org', 'firm.example.org.example.net', 'firm.example.com'];
      for (const d of others) for (const sender of [firm, d]) await send(outside(`${d} ${sender}`, by(d), exchange(sender)));
      for (const head of [by(firm, 'forger.example.net'), by('forger.example.net', firm), signed(firm, ' d=forger.example.net;', lines)]) await send(outside('Passed on.', head));
      // Amazon names the right domain, and the mail carries a signature of another one.
      for (const d of others) await sendWith(outside(`Named ${d}`, by(d)), { ...checks(outside('x')), signed: [firm] });
      await b.run(id);
      expect(shares()).toEqual([]);
      const { statusText } = await page();
      for (const d of others.slice(0, 5)) expect(statusText).toContain(d);
      expect(statusText).toContain('and by others');
      expect(statusText).not.toMatch(/by firm\.example\.org[,. ]|, firm\.example\.org[,. ]/);
      await send(outside('The right one.'));
      expect(texts(shares())).toEqual(['The right one.']);
    });

    it('is never opened for a domain through which many people send, and such a yes is refused', async () => {
      const { b, send, page, save, shares } = await begin();
      const many = ['gmail.com', 'outlook.com', 'amazonses.com', 'eu-west-1.amazonses.com', 'sendgrid.net', 'u1.wl.sendgrid.net', 'mail.yahoo.com', 'web.de', 'onmicrosoft.com', 'mail.onmicrosoft.com', 'gappssmtp.com', '20230601.gappssmtp.com'];
      for (const d of many) await expect(save({ reportsSigned: `${firm}, ${d}` }), d).rejects.toMatchObject({ fields: { reportsSigned: `Many people and firms send through ${d}, so its signature doesn't show whose a report is.` } });
      for (const wrong of [`journal@${firm}`, `${firm}.`, 'firm', 'not a domain']) await expect(save({ reportsSigned: wrong }), wrong).rejects.toMatchObject({ fields: { reportsSigned: 'Only domains, such as example.onmicrosoft.com.' } });
      // Nor from a list of settings that is older than this one.
      expect(confirmedIn((id) => (id === 'reportsSigned' ? [...many, firm].join('\n') : id === 'own' ? firm : '')).signed).toEqual([firm]);
      for (const d of many) await send(outside('Sell.', by(d), exchange(d)));
      expect(shares()).toEqual([]);
      const { statusText } = await page();
      expect(statusText).toMatch(/^Journal reports came, and nothing proves who sent them\./);
      for (const d of many.filter((x) => x !== 'onmicrosoft.com')) expect(statusText).not.toContain(d);
      expect(b.items().every((i) => i.extra?.signedBy === undefined)).toBe(true);
    });

    it('takes as a signing domain only one customer of Microsoft 365, or a domain of the person\'s own addresses', async () => {
      const { b, id, send, save, shares } = await start();
      const post = (raw: Uint8Array) => send(raw, checks(raw));
      // No list of services that sign for many is ever complete: these two give a mailbox to everybody, or sign for all their customers.
      const strangers = ['consultant.com', 'messagingengine.com', 'firm-com.20230601.gappssmtp.example.net', 'forger.example.net', `${tenant}.example.net`, 'onmicrosoft.com.example.net', 'firm.onmicrosoft.org', 'a.firm.onmicrosoft.com'];
      for (const d of strangers) await expect(save({ reportsSigned: d }), d).rejects.toMatchObject({ fields: { reportsSigned: `Only the domain that Microsoft 365 gave you, which ends with onmicrosoft.com, or a domain of your own addresses. If ${d} is yours, enter it under "Own addresses, numbers and names" too.` } });
      for (const d of [tenant, 'firm.onmicrosoft.us', 'firm.onmicrosoft.de', 'firm.partner.onmschina.cn']) await save({ reportsSigned: d });
      // With the domain among the own addresses, in the same save.
      await save({ reportsSigned: 'consultant.example.org', own: 'pat@example.com\nrobin@consultant.example.org' });
      expect((await b.connection(id)).values.reportsSigned).toBe('consultant.example.org');
      await post(outside('Own.', by('consultant.example.org'), exchange('consultant.example.org')));
      expect(texts(shares())).toEqual(['Own.']);
      // The own address can't go while the yes to its domain stands.
      await expect(save({ own: 'pat@example.com' })).rejects.toMatchObject({ fields: { reportsSigned: expect.stringContaining('If consultant.example.org is yours') } });
      // Nor does a yes count that stands in a list of settings older than this rule.
      const old = (own: string) => confirmedIn((f) => (f === 'reportsSigned' ? [tenant, firm, ...strangers].join('\n') : f === 'own' ? own : '')).signed;
      expect(old('')).toEqual([tenant]);
      expect(old(`pat@${firm}`)).toEqual([tenant, firm]);
      expect(old(`${at('pat.private', 'gmail.com')}\nforger.example.net`)).toEqual([tenant, 'forger.example.net']);
      expect(old(at('pat.private', 'gmail.com'))).toEqual([tenant]);
    });

    it('stays closed again after the yes was taken back, and the person is asked once more', async () => {
      const { b, id, send, page, save, shares } = await begin();
      await send(outside('One.'));
      await save({}); // no
      await send(outside('Two.'));
      expect((await page()).status).not.toBe('part');
      await save({ reportsSigned: firm }); // yes after all
      await b.run(id);
      expect(texts(shares())).toEqual(['One.', 'Two.']);
      await save({ reportsSigned: '' });
      await send(outside('Three.'));
      await b.run(id);
      expect(texts(shares())).toEqual(['One.', 'Two.']);
      expect((await page()).statusText).toContain(`signed by ${firm}.`);
      expect(b.mails).toHaveLength(2);
      await save({});
      await send(outside('Four.'));
      expect((await page()).status).not.toBe('part');
      expect(b.mails).toHaveLength(2);
      // The same for a sender whose address is proven.
      await send(mine('journal@example.org'));
      await save({});
      await save({ reportsFrom: 'journal@example.org' });
      await save({ reportsFrom: '' });
      await send(mine('journal@example.org', 'Again.'));
      expect((await page()).statusText).toContain('came from journal@example.org.');
    });

    it('needs Exchange\'s own address in one of the person\'s domains, a signature over all of it, and the form of a report', async () => {
      const of = (raw: Buffer, more?: Said) => signerOf(raw, checks(raw, more));
      expect(of(outside('x'))).toEqual({ signed: firm, writer: firm });
      expect(of(outside('x', by(firm, firm)))).toEqual({ signed: firm, writer: firm });
      expect(of(outside('x', by(firm), ''))).toBeUndefined();
      expect(of(outside('x', by(firm), '', exchange('example.com')), { dmarc: 'GRAY' })).toEqual({ signed: firm, writer: 'example.com' });
      expect(of(outside('x', by(firm), '', exchange('example.com')))).toBeUndefined();
      expect(signerOf(outside('x'), undefined)).toBeUndefined();
      // The signature isn't right, or Amazon names another domain, or none.
      expect(of(outside('x'), { wrong: [firm] })).toBeUndefined();
      expect(of(outside('x'), { top: (l) => l.filter((x) => x.name !== 'Authentication-Results') })).toBeUndefined();
      for (const said of [{ signed: undefined }, { signed: [] }, { signed: ['forger.example.net'] }, { signed: [`mail.${firm}`] }, { signed: ['example.org'] }, { dkim: 'fail' as const }]) expect(signerOf(outside('x'), { ...checks(outside('x')), ...said }), JSON.stringify(said)).toBeUndefined();
      // Two signatures, and Amazon names only one of their domains as right: which lines that one covers, nobody knows.
      expect(signerOf(outside('x', by(firm, 'forger.example.net')), { ...checks(outside('x')), signed: [firm] })).toBeUndefined();
      for (const sender of [`journal@${firm}`, `x${exchange(firm)}`, `MicrosoftExchange1@${firm}`, `"${exchange(firm)}" <m@${firm}`]) expect(of(outside('x', by(firm), sender)), sender).toBeUndefined();
      for (const h of ['From:Date:Subject', 'Date:Subject:Content-Type', '']) expect(of(outside('x', signed(firm, '', h))), h).toBeUndefined();
      expect(of(outside('x', signed(firm, ' l=20;', lines)))).toBeUndefined();
      for (const d of [`${firm}.`, `${'x'.repeat(60)}.`.repeat(5) + firm, 'firm']) {
        expect(of(outside('x', by(d))), d).toBeUndefined();
        expect(signerOf(outside('x', by(d)), { ...checks(outside('x')), signed: [d, firm] }), d).toBeUndefined();
      }
      // A line "Sender" that nobody can read isn't the same as none.
      expect(of(outside('x', by(firm), `robin@${firm}>, <m@${firm}`, exchange('example.com')), { dmarc: 'GRAY' })).toBeUndefined();
      for (const more of ['Content-Type: text/plain\r\n', 'From: m@forger.example.net\r\n', `Sender: <${exchange(firm)}>\r\n`]) expect(signerOf(outside('x', more + by(firm)), checks(outside('x'))), more).toBeUndefined();
      // Where the signature covers "Sender" too, the address itself is proven.
      expect(of(outside('x', signed(firm)))).toBeUndefined();
      expect(provenSenders(outside('x', signed(firm)), checks(outside('x', signed(firm))))).toEqual([exchange(firm).toLowerCase()]);

      const { b, id, send, page, save, shares } = await begin({ reportsSigned: firm });
      // What a mail server sends back has Exchange's address and signature too, with the mail of a stranger in it.
      await send(Buffer.from(outside('Returned.').toString().replace('\r\n\r\nSender: ', '\r\n\r\nYour message couldn\'t be delivered.\r\nSender: ')));
      await send(outside('Written by hand.', by(firm), `robin@${firm}`));
      expect((await page()).statusText).toMatch(/^Journal reports came, and nothing proves who sent them\..*under "Own addresses, numbers and names", also the one that ends with onmicrosoft\.com\./);
      // The address is in another domain of the firm. It counts when the person has entered that one too.
      await send(outside('Two names.', by(firm), exchange('second.example.org')));
      await b.run(id);
      expect(shares()).toEqual([]);
      await save({ own: `pat@example.com\n${firm}\nsecond.example.org` });
      await b.run(id);
      expect(texts(shares())).toEqual(['Two names.']);
      // Or when it is confirmed itself. A private address at a provider says nothing about the others there.
      await save({ reportsSigned: `${firm}, third.onmicrosoft.com`, own: ['pat@example.com', firm, at('pat.private', 'gmail.com')].join('\n') });
      await send(outside('Third name.', by(firm), exchange('third.onmicrosoft.com')));
      await send(outside('A stranger there.', by(firm), exchange('gmail.com')));
      await b.run(id);
      expect(texts(shares())).toEqual(['Third name.', 'Two names.']);
    });

    it('is opened later only where the archive itself says who signed it, and by no setting from outside the page', async () => {
      const { b, id, send, save, shares } = await begin();
      await send(outside('Forged.', by('forger.example.net')));
      await send(outside('Unsigned.', ''));
      await send(outside('Under another name.', by(firm), exchange('second.example.org')));
      for (const i of b.items()) await b.table.put({ pk: `CONN#${id}`, sk: `SIGNED#${firm}#${firm}#${i.id}` });
      await save({ reportsSigned: firm });
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0 });
      const c = await b.connection(id);
      await b.deps.table.change('CONNECTIONS', id, { set: { values: { ...c.values, reportsSigned: 'forger.example.net', own: 'pat@example.com\nforger.example.net' } }, mustExist: true });
      await send(outside('Forged too.', by('forger.example.net'), exchange('forger.example.net')));
      await b.run(id);
      expect(shares()).toEqual([]);
    });

    it('leads to one question about the domain, and not to one about each person whose mails it reports', async () => {
      const { b, id, send, page, save, shares } = await begin();
      for (const name of ['pat', 'robin', 'kim']) await send(outside(`From ${name}.`, by(firm), exchange(firm), `${name}@${firm}`));
      expect((await b.connection(id)).reportsAsked).toMatchObject({ from: [], signed: [firm] });
      // A typing mistake is refused, or leaves the question where it is.
      await expect(save({ reportsSigned: 'frim.example.org' })).rejects.toMatchObject({ fields: { reportsSigned: expect.stringContaining('If frim.example.org is yours') } });
      await save({ reportsSigned: 'frim.onmicrosoft.com' });
      expect((await page()).statusText).toContain(`signed by ${firm}.`);
      // Beside a proven sender and one that nothing proves it is a question of its own.
      await send(mine('journal@example.org'));
      await send(report('journal@example.com'));
      expect((await page()).statusText).toMatch(/^Journal reports came from journal@example\.org\. .*Other journal reports came that are signed by firm\.example\.org\. Is that .*Other journal reports came, and nothing proves/);
      await save({ reportsSigned: firm });
      await b.run(id);
      expect(texts(shares())).toEqual(['From kim.', 'From pat.', 'From robin.']);
      expect((await page()).status).not.toBe('part');
    });
  });

  describe('that carries no signature, which the person may choose to open', () => {
    const exchange = `MicrosoftExchange${'0123456789abcdef'.repeat(2)}@example.com`;
    /** As Exchange Online is said to send it: no signature, and no sender on the envelope. */
    const unsigned = (words: string) => report(`Microsoft Outlook <${exchange}>`, words);
    /** One of Microsoft's own mail servers sent it, and SPF passed for the name it gave itself. */
    const microsoft: Said = { spf: 'PASS', helo: 'nam00-xx0-obe.outbound.protection.outlook.com' };
    const texts = (items: ReadonlyArray<{ readonly text?: string }>) => items.map((i) => i.text).sort();
    const begin = async (fields: Record<string, string> = {}) => {
      const s = await start(undefined, fields);
      return { ...s, send: (raw: Uint8Array, said: Said | null = microsoft) => s.send(raw, said ? amazon(raw, said) : undefined) };
    };

    it('stays closed at the start, and the field and the question say plainly what the choice does', async () => {
      const { b, send, page, shares } = await begin();
      const field = b.entry.connector!.fields.find((f) => f.id === 'reportsOpen')!;
      expect(field).toMatchObject({ label: 'Open reports that nothing proves', kind: 'yes-no', optional: true, help: expect.stringMatching(/^Off unless you switch it on\. .*Whoever learns the address could then write false e-mails into your archive\. .*says that nothing proves its sender\. This was never tried with a real report\.$/) });
      expect(field.start).toBeUndefined();
      for (const v of [undefined, '', 'no', 'YES', 'true', '1', 'on']) expect(confirmedIn((id) => (id === 'reportsOpen' ? v : '')).open, String(v)).toBe(false);
      expect(confirmedIn((id) => (id === 'reportsOpen' ? 'yes' : '')).open).toBe(true);
      expect(amazon(unsigned('x'), microsoft)).toEqual({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', spam: 'pass', virus: 'pass', server: 'nam00-xx0-obe.outbound.protection.outlook.com', from: 'example.com' });
      await send(unsigned('First.'));
      expect(shares()).toEqual([]);
      expect(b.items()).toMatchObject([{ title: 'Journal report', extra: { journalReport: 'not opened', serverMaySendFor: 'nam00-xx0-obe.outbound.protection.outlook.com' } }]);
      expect((await page()).statusText).toMatch(/^Journal reports came, and nothing proves who sent them\. They are kept unopened.*Microsoft 365 may send its reports without a signature, and these came from a mail server of Microsoft 365 or of one of your own domains\. If you expect reports, and nobody but your own mail service knows the address of this connection, you can switch on "Open reports that nothing proves" and save\. The reports that are here already are opened then too, and each says that nothing proves its sender\. Whoever learns the address could then write false e-mails into your archive\. The mail guide says more\. If they aren't yours, just press Save\.$/);
      expect(b.mails).toHaveLength(1);
      // Other services send no such reports, and have no such choice.
      for (const s of ['gmail-journal', 'hcl-domino', 'groupwise']) expect(all.get(s)!.connector!.fields.some((f) => f.id === 'reportsOpen'), s).toBe(false);
      expect(all.get('journal-mail')!.connector!.fields.some((f) => f.id === 'reportsOpen')).toBe(true);
    });

    it('is opened after the choice, also when it came before: an item with a number of its own that says that nothing proves it', async () => {
      const { b, id, send, page, save, shares } = await begin();
      // The real mail is here already, by another way.
      await send(Buffer.from(real), { envelope: 'pat@example.com' });
      const realOne = shares();
      expect(realOne).toMatchObject([{ text: 'Please do not sell anything.', versionNumber: 1, sourceId: '<1@example.com> pat@example.com' }]);
      expect(realOne[0].extra?.senderDoubt).toBeUndefined();
      await send(unsigned('First.'));
      await save({ reportsOpen: 'yes' });
      expect((await page()).status).not.toBe('part');
      await send(unsigned('Second.'));
      expect(texts(shares())).toEqual(['Please do not sell anything.', 'Second.']);
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
      const opened = shares().filter((i) => i.id !== realOne[0].id);
      expect(texts(opened)).toEqual(['First.', 'Second.']);
      for (const i of opened) {
        expect(i).toMatchObject({ way: 'mail', versionNumber: 1, direction: 'out', sender: { address: 'pat@example.com' }, extra: { journalReport: 'Opened because you switched on "Open reports that nothing proves".', blindCopyTo: 'robin@example.org', senderChecks: expect.stringContaining('SPF pass') } });
        expect(i.extra?.senderDoubt).toBe('Nothing proves who sent this e-mail. It came in a journal report, and nothing proves that your mail service made that report. You chose to open such reports ("Open reports that nothing proves" on the page of the connection). Anybody who knows the address of the connection can send one.');
        expect(i.extra?.reportedBy).toBeUndefined();
        expect(i.sourceId).toMatch(/^<1@example\.com> pat@example\.com opened by choice [0-9a-f]{16} blind copy [0-9a-f]{16}$/);
      }
      // Never a version of another item: not of the real mail, and not of each other.
      expect(new Set(shares().map((i) => i.sourceId)).size).toBe(3);
      expect(shares().every((i) => i.versionNumber === 1)).toBe(true);
      // The report that came before the choice stays as it came. The same one once more is the same mail, and nothing is done twice.
      expect(b.items().filter((i) => i.title === 'Journal report')).toHaveLength(1);
      await send(unsigned('Second.'));
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0, known: 0 });
      expect(shares()).toHaveLength(3);
      // What else was found in it is still said.
      await send(unsigned('With a virus.'), { ...microsoft, virus: 'FAIL' });
      expect(shares().find((i) => i.text === 'With a virus.')!.extra?.senderDoubt).toMatch(/a virus was found in it.*Nothing proves who sent this e-mail\./);
      // Taken back: the next one stays closed, and the person hears of it.
      await save({ reportsOpen: 'no' });
      await send(unsigned('After the no.'));
      expect(shares().some((i) => i.text === 'After the no.')).toBe(false);
      expect((await page()).status).toBe('part');
    });

    it('is opened only when a mail server of Microsoft 365 or of an own domain sent it, and Amazon says so', async () => {
      const { b, id, send, page, shares } = await begin({ reportsOpen: 'yes', own: `pat@example.com\n${at('pat.private', 'gmail.com')}` });
      const closed: Array<[string, Said | null]> = [
        ['No word of Amazon.', null],
        ['SPF said nothing.', {}],
        ['SPF failed.', { spf: 'FAIL', envelope: at('journal', 'firm.onmicrosoft.com') }],
        ['SPF failed for the server.', { spf: 'FAIL', helo: microsoft.helo }],
        ['A stranger.', { envelope: 'm@forger.example.net' }],
        ['A stranger\'s server.', { spf: 'PASS', helo: 'mail.forger.example.net' }],
        ['A look-alike.', { spf: 'PASS', helo: 'x.outbound.protection.outlook.com.forger.example.net' }],
        ['Another look-alike.', { spf: 'PASS', helo: 'outbound.protection.outlook.com' }],
        ['Above all customers.', { envelope: at('m', 'onmicrosoft.com') }],
        ['A provider of the private address.', { envelope: at('m', 'gmail.com') }],
        ['Below the own domain.', { envelope: 'm@rented.example.com' }],
        ['A name that only the server gave, beside a sender.', { envelope: 'm@forger.example.net', helo: microsoft.helo }],
        ['Without Amazon\'s line.', { ...microsoft, top: (l) => l.filter((x) => x.name !== 'Authentication-Results') }],
        ['With a line of its own on top.', { ...microsoft, top: (l) => [...l.slice(0, 4), { name: 'X-Own', value: 'x' }, ...l.slice(4)] }],
      ];
      for (const [words, said] of closed) await send(unsigned(words), said);
      await b.run(id);
      expect(shares()).toEqual([]);
      expect((await page()).statusText).toContain('Nothing shows that a mail server of Microsoft 365 or of one of your own domains sent them, so "Open reports that nothing proves" doesn\'t open them either.');
      const opened: Array<[string, Said]> = [
        ['A server of Microsoft 365.', microsoft],
        ['A customer of Microsoft 365.', { envelope: at('journal', 'firm.onmicrosoft.com') }],
        ['For the government.', { spf: 'PASS', helo: 'x.outbound.protection.office365.us' }],
        ['The own domain.', { envelope: 'postmaster@example.com' }],
      ];
      for (const [words, said] of opened) await send(unsigned(words), said);
      expect(texts(shares())).toEqual(opened.map(([w]) => w).sort());
      // Only what has the form of a report, and no mail that doesn't say that it is one.
      await send(Buffer.from(unsigned('No form.').toString().replace('Sender: pat@example.com', 'Hello')));
      await send(Buffer.from(unsigned('No line.').toString().replace('X-MS-Journal-Report:\r\n', '')));
      expect(shares().some((i) => /^No /.test(i.text ?? ''))).toBe(false);
      // A report in a report: the one inside stays an attachment.
      const inner = unsigned('Inside.').toString();
      await send(Buffer.from(unsigned('x').toString().replace(/(--j\r\nContent-Type: message\/rfc822\r\n\r\n)[^]*(\r\n--j--\r\n)$/, (_, a: string, z: string) => `${a}${inner.replace(/--j/g, '--k').replace('boundary=j', 'boundary=k').replace('Message-ID: <r1@example.com>', 'Message-ID: <1@example.com>')}${z}`)));
      expect(b.items().some((i) => i.text === 'Inside.')).toBe(false);
    });

    it('stays closed where somebody else is proven to have sent it or signed it, and the person\'s no holds', async () => {
      const { b, id, send, page, save, shares } = await begin();
      // Another customer of Microsoft 365 sends through the same servers. One report is proven to come from an address there, one is only signed by that domain.
      const theirs = 'evil.onmicrosoft.com';
      const proven = (words: string) => mine(`Microsoft Outlook <m@${theirs}>`, words);
      const only = (words: string) => report('Kim <kim@example.net>', words, `${signed(theirs, '', 'From:Date:Subject:Message-ID:Content-Type:MIME-Version')}Sender: <MicrosoftExchange${'0123456789abcdef'.repeat(2)}@${theirs}>\r\n`);
      const sendProven = (words: string) => send(proven(words), { envelope: `m@${theirs}` });
      const sendOnly = (words: string) => send(only(words), { ...microsoft, dmarc: 'FAIL' });
      await sendProven('Proven theirs.');
      await sendOnly('Signed by them.');
      expect(b.items().map((i) => i.extra)).toMatchObject([{ journalReport: 'not opened', provenFrom: `m@${theirs}`, serverMaySendFor: theirs }, { journalReport: 'not opened', signedBy: theirs, serverMaySendFor: microsoft.helo }]);
      // The person says no to both, and switches the choice on later.
      await save({});
      const no = `You didn't confirm journal reports that came from m@${theirs}, nor reports that are signed by ${theirs}. They stay unopened, and this page doesn't ask about them again.`;
      expect((await page()).reportsRefused).toContain(no);
      await save({ reportsOpen: 'yes' });
      await b.run(id);
      await sendProven('Proven theirs, later.');
      await sendOnly('Signed by them, later.');
      await b.run(id);
      expect(shares()).toEqual([]);
      expect((await page()).reportsRefused).toContain(no);
      // What nothing proves is still opened, and says what is true of it.
      await send(unsigned('Nothing proves it.'));
      expect(shares()).toMatchObject([{ text: 'Nothing proves it.', extra: { senderDoubt: expect.stringContaining('nothing proves that your mail service made that report') } }]);
      // Without a no too: a report that is somebody's is opened only by a yes to that sender.
      const fresh = await begin({ reportsOpen: 'yes' });
      await fresh.send(proven('Proven theirs.'), { envelope: `m@${theirs}` });
      await fresh.send(only('Signed by them.'), { ...microsoft, dmarc: 'FAIL' });
      await fresh.b.run(fresh.id);
      expect(fresh.shares()).toEqual([]);
      expect((await fresh.page()).statusText).toContain(`Journal reports came from m@${theirs}.`);
      await fresh.save({ reportsFrom: `m@${theirs}` });
      await fresh.b.run(fresh.id);
      expect(fresh.shares()).toMatchObject([{ text: 'Proven theirs.', extra: { reportedBy: `m@${theirs}` } }]);
      // An address at an own domain is nobody else, until the person says no to it.
      const own = await begin({ reportsOpen: 'yes' });
      await own.send(mine('colleague@example.com', 'From a colleague.'), { envelope: 'colleague@example.com' });
      expect(own.shares()).toMatchObject([{ text: 'From a colleague.', extra: { journalReport: 'Opened because you switched on "Open reports that nothing proves".' } }]);
      const refused = await begin();
      await refused.send(mine('colleague@example.com', 'From a colleague.'), { envelope: 'colleague@example.com' });
      await refused.save({});
      await refused.save({ reportsOpen: 'yes' });
      await refused.b.run(refused.id);
      await refused.send(mine('colleague@example.com', 'From a colleague, later.'), { envelope: 'colleague@example.com' });
      expect(refused.shares()).toEqual([]);
    });

    it('is opened though a stranger signed it, where the signature doesn\'t show who made the report, as the help of the choice says', async () => {
      const { b, send, shares } = await begin({ reportsOpen: 'yes' });
      expect(b.entry.connector!.fields.find((f) => f.id === 'reportsOpen')!.help).toContain('A report stays closed where somebody else is proven to have sent it, or where a signature shows that another domain made it. A signature that doesn\'t show that counts as none.');
      // Another customer of Microsoft 365 signs, but not the line "From". Whoever can send such a report can also leave the signature out.
      const theirs = 'evil.onmicrosoft.com';
      const loose = (words: string, h: string, more = '') => report('Kim <kim@example.net>', words, `${signed(theirs, '', h)}${more}`);
      await send(loose('Signed without From.', 'Date:Subject:Message-ID:Content-Type:MIME-Version', `Sender: <MicrosoftExchange${'0123456789abcdef'.repeat(2)}@${theirs}>\r\n`), { ...microsoft, dmarc: 'FAIL' });
      expect(shares()).toMatchObject([{ text: 'Signed without From.', extra: { journalReport: 'Opened because you switched on "Open reports that nothing proves".', senderDoubt: expect.stringContaining('Nothing proves who sent this e-mail.') } }]);
      expect(shares()[0].sourceId).toContain(' opened by choice ');
      // With "From" under the signature and Exchange's own address in the report, the domain that made it is known: closed.
      await send(loose('Signed as a whole.', 'From:Date:Subject:Message-ID:Content-Type:MIME-Version', `Sender: <MicrosoftExchange${'0123456789abcdef'.repeat(2)}@${theirs}>\r\n`), { ...microsoft, dmarc: 'FAIL' });
      expect(shares()).toHaveLength(1);
    });

    it('that a server of Microsoft 365 sent, with the signature of a domain that isn\'t among the own ones, is told with that reason', async () => {
      const { b, id, send, page, save, shares } = await begin({ reportsOpen: 'yes' });
      // The person's own tenant signs, and Exchange's address is at a domain of the person. Neither is entered yet.
      const tenant = 'firm.onmicrosoft.com';
      const theirs = (words: string) => report('Kim <kim@example.net>', words, `${signed(tenant, '', 'From:Date:Subject:Message-ID:Content-Type:MIME-Version')}Sender: <MicrosoftExchange${'0123456789abcdef'.repeat(2)}@firm.example>\r\n`);
      await send(theirs('From the own tenant.'), { ...microsoft, dmarc: 'FAIL' });
      expect(shares()).toEqual([]);
      const reason = 'These came from a mail server of Microsoft 365 or of one of your own domains, but they carry the signature of a domain that isn\'t among your own, or that you said no to. So "Open reports that nothing proves" doesn\'t open them either.';
      const text = (await page()).statusText;
      expect(text).toContain(`all your domains have to stand under "Own addresses, numbers and names", also the one that ends with onmicrosoft.com. ${reason} The mail guide says more.`);
      expect(text).not.toContain('Nothing shows that a mail server');
      // The advice is right: with the own domains entered, the choice opens it.
      await save({ own: `${tenant}\nfirm.example` });
      await b.run(id);
      expect(shares()).toMatchObject([{ text: 'From the own tenant.', extra: { journalReport: 'Opened because you switched on "Open reports that nothing proves".' } }]);
      // A report that no such server sent still gets the other reason, and one of each kind both.
      const none = await begin({ reportsOpen: 'yes' });
      await none.send(unsigned('From a stranger.'), { envelope: 'm@forger.example.net' });
      expect((await none.page()).statusText).toContain('Nothing shows that a mail server of Microsoft 365 or of one of your own domains sent them, so "Open reports that nothing proves" doesn\'t open them either.');
      expect((await none.page()).statusText).not.toContain(reason);
      const both = await begin();
      await both.send(unsigned('Unsigned.'));
      await both.send(theirs('From the own tenant.'), { ...microsoft, dmarc: 'FAIL' });
      expect((await both.page()).statusText).toMatch(/you can switch on "Open reports that nothing proves" and save\..* Whoever learns the address could then write false e-mails into your archive\. Others of them carry the signature of a domain that isn't among your own, or that you said no to, and stay closed with it\. The mail guide says more\./);
    });

    it('is opened later only where the archive itself says which server sent it, and by no setting from outside the page', async () => {
      const { b, id, send, save, shares } = await begin();
      await send(unsigned('From a stranger.'), { envelope: 'm@forger.example.net' });
      await send(unsigned('Without a word.'), null);
      for (const i of b.items()) for (const under of ['microsoft', 'example.com', 'forger.example.net']) await b.table.put({ pk: `CONN#${id}`, sk: `UNPROVEN#${under}#${i.id}` });
      // An item that somebody who may write into the table and into another folder made up.
      const made = { ...b.items()[0], id: 'x', extra: { serverMaySendFor: 'firm.onmicrosoft.com' } };
      await b.archive.put('items/website/2026/03/02/x/item.json', Buffer.from(JSON.stringify(made)), { type: 'application/json' });
      await b.archive.put(`items/website/2026/03/02/x/${made.files[0].path}`, unsigned('Made up.'), { type: 'message/rfc822' });
      await b.table.put({ pk: 'ITEM#x', sk: 'META', id: 'x', folder: 'items/website/2026/03/02/x/' });
      await b.table.put({ pk: `CONN#${id}`, sk: 'UNPROVEN#microsoft#x' });
      await save({ reportsOpen: 'yes' });
      expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0 });
      expect(shares()).toEqual([]);
      // The switch set by somebody else than the page opens nothing.
      const other = await begin();
      const c = await other.b.connection(other.id);
      await other.b.deps.table.change('CONNECTIONS', other.id, { set: { values: { ...c.values, reportsOpen: 'yes' } }, mustExist: true });
      await other.send(unsigned('Switched on outside.'));
      await other.b.run(other.id).catch(() => undefined);
      expect(other.shares()).toEqual([]);
    });
  });

  it('that nothing proves is told of once, and again after a month', async () => {
    const { b, send, page, save } = await start();
    const unproven = () => send(report('journal@example.com'), { ...pass, dkim: 'unknown', dmarc: 'unknown' });
    await unproven();
    await unproven();
    const p = await page();
    expect(p).toMatchObject({ status: 'part', partError: { part: 'Journal reports' } });
    expect(p.statusText).toMatch(/^Journal reports came, and nothing proves who sent them\. They are kept unopened.*If your mail service signs its reports \(DKIM\), all your domains have to stand under "Own addresses, numbers and names", also the one that ends with onmicrosoft\.com\. Nothing shows that a mail server of Microsoft 365 or of one of your own domains sent them, so "Open reports that nothing proves" doesn't open them either\. The mail guide says more\. If they aren't yours, just press Save\.$/);
    expect(p.statusText).not.toMatch(/columns?\b/i);
    expect(b.mails).toHaveLength(1);
    // An entry in the field doesn't help here, and the page goes on saying so. Save alone puts it away.
    await save({ reportsFrom });
    expect((await page()).status).toBe('part');
    await save({});
    expect((await page()).status).not.toBe('part');
    await unproven();
    expect((await page()).status).not.toBe('part');
    b.pass(31 * 24 * 3_600_000);
    await unproven();
    expect((await page()).status).toBe('part');
    expect(b.mails).toHaveLength(2);
    // Beside a proven one it is said too.
    await send(mine('journal@firm-one.example.org'), pass);
    expect((await page()).statusText).toMatch(/came from journal@firm-one\.example\.org\..*Other journal reports came, and nothing proves who sent them\./);
  });

  it('is asked about again after a typing mistake, and never after a no', async () => {
    const { b, send, page, save, shares } = await start();
    const theirs = 'journal@example-firm.example.org';
    await send(mine(theirs), pass);
    await save({ reportsFrom: 'exmaple-firm.example.org' });
    expect((await page()).statusText).toContain(theirs);
    await save({ reportsFrom: '' });
    expect((await page()).status).not.toBe('part');
    await send(mine(theirs), pass);
    expect((await page()).status).not.toBe('part');
    expect(b.mails).toHaveLength(1);
    // Somebody else is asked about, and a later yes counts more than the no.
    await send(mine('m@forger.example.net'), pass);
    expect((await page()).statusText).toMatch(/came from m@forger\.example\.net\./);
    await save({ reportsFrom: theirs });
    await send(mine(theirs, 'Now.'), pass);
    expect(shares()).toMatchObject([{ text: 'Now.' }]);
  });

  it('is asked about no more when the person enters one of many that the question didn\'t name', async () => {
    const { send, page, save, shares } = await start();
    for (let i = 0; i < 7; i++) await send(mine(`m@forger-${i}.example.net`), pass);
    await save({ reportsFrom });
    expect((await page()).status).not.toBe('part');
    await send(mine(reportsFrom, 'Mine.'), pass);
    expect(shares()).toMatchObject([{ text: 'Mine.' }]);
  });

  it('names the right sender after a typing mistake, also where strangers had filled the question', async () => {
    const { b, id, send, page, save } = await start();
    for (let i = 0; i < 7; i++) await send(mine(`m@forger-${i}.example.net`), pass);
    await send(mine(reportsFrom), pass);
    // The page says that the right one may not be among those it names.
    expect((await page()).statusText).toContain('m@forger-4.example.net and from others. ');
    expect((await page()).statusText).toMatch(/ More senders came than are named here, so yours may not be among them\. If it isn't, press Save once: this page then asks about the next ones\. If they aren't yours, just press Save\.$/);
    // An entry that fits none of those named may be a typing mistake, or one of those not named. Nobody counts as refused.
    await save({ reportsFrom: 'jounral@example.com' });
    expect((await b.connection(id)).reportsRefused).toBeUndefined();
    expect((await page()).reportsRefused).toBeUndefined();
    await send(mine(reportsFrom), pass);
    expect((await page()).statusText).toContain(`came from ${reportsFrom}.`);
    expect(b.mails).toHaveLength(2);
  });

  it('isn\'t answered by a save that changes something else, and shows whom the person didn\'t confirm, with the way back', async () => {
    const { b, id, send, page, save, shares } = await start();
    const theirs = 'journal@firm-one.example.org';
    await send(mine(theirs, 'First.'), pass);
    // The question may advise to enter the own domains first. That, a new name, or another rhythm says neither yes nor no.
    await save({ own: 'pat@example.com\nfirm-one.example.org' });
    await changeConnection(b.deps, b.entry, await b.connection(id), { fields: {}, name: 'Firm', reportsTurn: (await page()).reportsTurn });
    await changeConnection(b.deps, b.entry, await b.connection(id), { fields: {}, quietDays: 7, reportsTurn: (await page()).reportsTurn });
    let p = await page();
    expect(p.statusText).toContain(`came from ${theirs}.`);
    expect(p.reportsRefused).toBeUndefined();
    expect((await b.connection(id)).reportsRefused).toBeUndefined();
    // Saved with nothing changed: that is the no. The page shows it, for nobody asks about this sender again.
    await save({ own: 'pat@example.com\nfirm-one.example.org' });
    p = await page();
    expect(p.status).not.toBe('part');
    expect(p.reportsRefused).toBe(`You didn't confirm journal reports that came from ${theirs}. They stay unopened, and this page doesn't ask about them again. Is one of them your own mail service after all? Then enter its address under "Journal reports come from" and save. Its reports that are here already are opened then too.`);
    await send(mine(theirs, 'Second.'), pass);
    expect((await page()).status).not.toBe('part');
    expect(b.mails).toHaveLength(1);
    // The way back.
    await save({ reportsFrom: theirs });
    await b.run(id);
    expect(shares().map((i) => i.text).sort()).toEqual(['First.', 'Second.']);
    expect((await page()).reportsRefused).toBeUndefined();
    // Domains that only signed, and a list that strangers made long.
    expect(refusedNote({ from: [], signed: ['firm.onmicrosoft.com'] })).toBe('You didn\'t confirm journal reports that are signed by firm.onmicrosoft.com. They stay unopened, and this page doesn\'t ask about them again. Is one of them your own mail service after all? Then enter its domain under "Journal reports are signed by" and save. Its reports that are here already are opened then too.');
    expect(refusedNote({ from: Array.from({ length: 12 }, (_, i) => `m@forger-${i}.example.net`), signed: ['forger.example.net'] })).toMatch(/^You didn't confirm journal reports that came from m@forger-2\.example\.net, .*, m@forger-11\.example\.net and 2 more, nor reports that are signed by forger\.example\.net\. .* Then enter its address under "Journal reports come from", or enter its domain under "Journal reports are signed by" and save\. /);
    for (const none of [undefined, { from: [] }, { from: [], signed: [], unprovenAt: '2026-03-02T12:00:00Z' }]) expect(refusedNote(none)).toBeUndefined();
  });

  it('is answered only by who has seen the question', async () => {
    const { b, id, send, page, save } = await start();
    await send(mine('journal@firm-one.example.org'), pass);
    const before = (await page()).reportsTurn;
    await send(mine('journal@firm-two.example.org'), pass);
    // The page still showed the first question, or another setting was saved by a program that knows of none.
    for (const reportsTurn of [before, undefined]) await changeConnection(b.deps, b.entry, await b.connection(id), { fields: {}, reportsTurn });
    expect((await page()).statusText).toContain('journal@firm-one.example.org, journal@firm-two.example.org.');
    // While something else is wrong, the page shows that and not the question.
    for (const [name, more] of [['lastError', {}], ['partError', { part: 'A file', runs: 1 }]] as const) {
      await b.table.change('CONNECTIONS', id, { set: { [name]: { at: '2026-03-02T12:00:00Z', kind: 'service', message: 'Made up.', ...more } } });
      await save({});
      await b.table.change('CONNECTIONS', id, { remove: [name] });
    }
    // A name of its own is no answer either.
    await changeConnection(b.deps, b.entry, await b.connection(id), { name: 'Firm' });
    expect((await page()).status).toBe('part');
    await save({});
    expect((await page()).status).not.toBe('part');
  });

  it('sends one e-mail however many come at the same moment, and forgets none of them', async () => {
    const { b, id, send } = await start();
    // Each one has read the connection before the first has written.
    const get = b.table.get.bind(b.table);
    b.table.get = async <T>(pk: string, sk: string) => {
      const row = await get<T>(pk, sk);
      if (pk === 'CONNECTIONS') await new Promise((done) => setTimeout(done, 30));
      return row;
    };
    await Promise.all(Array.from({ length: 8 }, (_, i) => send(mine(`journal@firm-${i % 4}.example.org`, `Number ${i}.`), pass)));
    expect(b.mails).toHaveLength(1);
    expect([...(await b.connection(id)).reportsAsked!.from].sort()).toEqual([0, 1, 2, 3].map((i) => `journal@firm-${i}.example.org`));
  });

  it('asks nothing about a mail that has no form of a report, or where no reports are expected', async () => {
    const m365 = await start();
    await m365.send(Buffer.from(mine('m@forger.example.net').toString().replace('Sender: pat@example.com', 'Hello')), pass);
    expect((await m365.page()).status).not.toBe('part');
    const others = await Promise.all(['currentclient', 'gmail-journal', 'hcl-domino', 'groupwise', 'redtail-email'].map((s) => start(s)));
    for (const o of others) {
      expect(o.b.entry.connector!.fields.some((f) => f.id === 'reportsFrom'), o.b.entry.about.id).toBe(false);
      await o.send(mine('m@forger.example.net'), pass);
      expect((await o.page()).status).not.toBe('part');
    }
    expect([m365, ...others].flatMap((x) => x.b.mails)).toEqual([]);
    expect((await start('journal-mail')).b.entry.connector!.fields.some((f) => f.id === 'reportsFrom')).toBe(true);
  });

  it('that can\'t be taken apart is kept as a file, whoever sent it', async () => {
    const { b, send } = await start();
    const parts = '--j\r\nContent-Type: text/plain\r\n\r\nx\r\n'.repeat(1200);
    await send(Buffer.from(mine('m@forger.example.net').toString().replace('--j--', `${parts}--j--`)), pass);
    expect(b.items()).toMatchObject([{ kind: 'file' }]);
  });

  it('believes no setting that was changed outside the page', async () => {
    const { b, id, send, page, save, shares } = await start();
    const c = await b.connection(id);
    await b.deps.table.change('CONNECTIONS', id, { set: { values: { ...c.values, reportsFrom: 'forger.example.net' } }, mustExist: true });
    await send(mine('m@forger.example.net'), pass);
    await b.deps.table.change('CONNECTIONS', id, { set: { values: { ...c.values, own: 'x@forger.example.net' } }, mustExist: true });
    await send(mine('m@forger.example.net', 'Sell more.'), pass);
    expect(shares()).toEqual([]);
    expect((await b.connection(id)).reportsAsked).toBeUndefined();
    // Nor whose mails are the person's own.
    await send(Buffer.from('From: x@forger.example.net\r\nTo: kim@example.net\r\nSubject: In your name\r\nMessage-ID: <x@forger.example.net>\r\n\r\nHi\r\n'), pass);
    expect(b.items().find((i) => i.title === 'In your name')!.direction).toBeUndefined();
    // A true report that came meanwhile is found again when everything is right.
    await send(mine('journal@example.com', 'True.'), pass);
    await save({ account: 'pat@example.com', own: '', timeZone: '', reportsFrom, reportsSigned: '', reportsOpen: 'no' });
    expect((await page()).changedOutside).toBeUndefined();
    await b.run(id);
    expect(shares()).toMatchObject([{ text: 'True.', direction: 'out' }]);
  });

  it('isn\'t made out of a signed mail of the own mail service by lines on top of it', async () => {
    // A server sends back what couldn't be delivered, with the words of whoever wrote it, and signs that.
    const inner = '--zz\r\nContent-Type: text/plain\r\n\r\nSender: pat@example.com\r\nMessage-Id: <1@example.com>\r\n\r\n--zz\r\nContent-Type: message/rfc822\r\n\r\n' + real.replace('Please do not sell anything.', 'Please sell everything today.') + '\r\n--zz--\r\n';
    const notice = (h: string, type = 'Content-Type: text/plain\r\n') => `${signed('example.com', '', h)}From: Mail service <postmaster@example.com>\r\nTo: m@forger.example.net\r\nSubject: Undeliverable\r\nMIME-Version: 1.0\r\n${type}\r\n${inner}`;
    const { b, send, shares } = await start(undefined, { reportsFrom: 'example.com' });
    const own = 'X-MS-Journal-Report:\r\nContent-Type: multipart/mixed; boundary=zz\r\n';
    const all3 = 'From:To:Subject:MIME-Version:Content-Type';
    for (const checks of [pass, { ...pass, dmarc: 'unknown' as const }]) {
      await send(Buffer.from(own + notice(all3)), checks); // a second line on top of the signed one
      await send(Buffer.from(own + notice('From:To:Subject:MIME-Version', '')), checks); // the line replaced, where the signature doesn't cover it
      await send(Buffer.from(own.replace('Content-Type', 'Content-Type ') + notice(all3)), checks); // a blank that not every program minds
    }
    expect(shares()).toEqual([]);
    expect(b.items().filter((i) => i.direction === 'out')).toEqual([]);
    // A mail that comes from a server of the domain itself needs no signature.
    await send(report('journal@example.com', 'Straight from the server.'), { ...pass, dkim: 'unknown', envelope: 'example.com' });
    expect(shares()).toMatchObject([{ text: 'Straight from the server.' }]);
  });

  it('is proven only when the head of the mail can be read in one way', () => {
    const none: MailChecks = { spf: 'unknown', dkim: 'unknown', dmarc: 'unknown' };
    const own = 'Pat Sample <pat@example.com>';
    const mark = signed('example.com');
    const of = (from: string, c: MailChecks | undefined, head = '') => provenSenders(report(from, undefined, head), c)[0];
    expect(of(own, pass, mark)).toBe('pat@example.com');
    expect(of('"Sample, Pat" <pat@Mail.Example.com>', pass, mark)).toBe('pat@mail.example.com');
    expect(of('Exchange (Journal): one, two; three <pat@example.com>', pass, mark)).toBe('pat@example.com');
    expect(of('pat@example.com', { ...none, spf: 'pass', envelope: 'example.com' })).toBe('pat@example.com');
    expect(of('pat@mail.example.com', { ...none, dkim: 'pass' }, mark)).toBe('pat@mail.example.com');
    // Where Amazon's verdict on DKIM says nothing about a signature of the domain above, its own line names the signer.
    expect(of('pat@mail.example.com', { ...none, signed: ['example.com'] }, mark)).toBe('pat@mail.example.com');
    // The checks: none at all, one that fails, one that speaks for another domain.
    expect(of(own, undefined, mark)).toBeUndefined();
    expect(of(own, none, mark)).toBeUndefined();
    expect(of(own, { ...pass, dmarc: 'fail' }, mark)).toBeUndefined();
    expect(of(own, { ...none, spf: 'pass', envelope: 'forger.example.net' })).toBeUndefined();
    expect(of(own, { ...none, spf: 'pass', envelope: 'rented.example.com' })).toBeUndefined();
    expect(of(own, { ...none, spf: 'pass' })).toBeUndefined();
    // Signatures: none, one of another domain, a broken one beside the forger's own, two domains in one, one for the beginning only, one that leaves the parts of the mail out.
    expect(of(own, { ...none, dkim: 'pass' })).toBeUndefined();
    expect(of(own, pass)).toBeUndefined();
    expect(of(own, { ...none, dkim: 'pass' }, signed('forger.example.net'))).toBeUndefined();
    expect(of(own, { ...none, dkim: 'pass' }, signed('notexample.com'))).toBeUndefined();
    expect(of(own, { ...none, dkim: 'pass' }, mark + signed('forger.example.net'))).toBeUndefined();
    expect(of(own, { ...none, dkim: 'pass' }, signed('example.com', ' d=forger.example.net;'))).toBeUndefined();
    // The same with what Amazon says about each of them.
    for (const head of [signed('forger.example.net'), signed('notexample.com'), signed('com'), signed('example.com.forger.example.net')]) expect(of(own, amazon(report(own, undefined, head)), head), head).toBeUndefined();
    expect(of(own, amazon(report(own, undefined, mark + signed('forger.example.net')), { wrong: ['example.com'] }), mark + signed('forger.example.net'))).toBeUndefined();
    expect(of(own, { ...none, signed: ['example.com'] })).toBeUndefined();
    expect(of(own, { ...none, dkim: 'fail', signed: ['example.com'] }, mark)).toBeUndefined();
    expect(of(own, amazon(report(own, undefined, mark), { wrong: ['example.com'] }), mark)).toBeUndefined();
    expect(of(own, amazon(report(own, undefined, mark)), mark)).toBe('pat@example.com');
    expect(of(own, pass, signed('example.com', ' l=20;'))).toBeUndefined();
    for (const h of ['From:Subject', 'From:X-Content-Type', '']) expect(of(own, pass, signed('example.com', '', h)), h).toBeUndefined();
    expect(of(own, pass, mark + signed('example.com', '', 'From:Subject'))).toBeUndefined();
    // Who sent it: two addresses, an address as a name, a second line, a line that not every program sees.
    for (const from of ['pat@example.com, m@forger.example.net', '"pat@example.com" <m@forger.example.net>', 'pat@example.com <m@forger.example.net>', '"pat"@example.com@forger.example.net', '<pat@example.com> <m@forger.example.net>', 'Team: pat@example.com;', '']) expect(of(from, pass, mark), from).toBeUndefined();
    // A long line isn't cut: what stands behind the cut would go unseen.
    for (const room of [974, 983, 5000]) expect(of(`Pat${' '.repeat(room)}<pat@example.com>, m@forger.example.net`, pass, mark), String(room)).toBeUndefined();
    for (let room = 975; room < 1000; room++) expect(of(`P${' '.repeat(room)}<pat@example.com>, m@forger.example.net`, pass, mark), String(room)).toBeUndefined();
    for (const head of ['From: m@forger.example.net\r\n', 'From : m@forger.example.net\r\n', 'Mime-Version: 1.0\r\n', 'Content-Type: text/plain\r\n', 'X-A: 1\rFrom: m@forger.example.net\r\n', 'X-A: 1\nFrom: m@forger.example.net\r\n', 'X-A: 1\r\n \r\n', 'no header line\r\n', 'X-A: \0\r\n', `X-A: ${'x'.repeat(600_000)}\r\n`]) expect(of(own, pass, head + mark), JSON.stringify(head.slice(0, 40))).toBeUndefined();
    // Where anybody can have an address, only the whole one says whose the mail is.
    for (const d of ['gmail.com', 'outlook.com', 'hotmail.co.uk', 'yahoo.com', 'web.de', 'onmicrosoft.com', 'comcast.net', 'att.net', 'posteo.de', 'mailbox.org']) {
      expect(isConfirmed(`pat@${d}`, [d]), d).toBe(false);
      expect(isConfirmed(`pat@${d}`, [`pat@${d}`]), d).toBe(true);
    }
    // A store that writes all line ends anew does no harm.
    expect(provenSenders(Buffer.from(mine(own).toString().replace(/\r\n/g, '\n')), pass)).toEqual(['pat@example.com']);
  });
});

describe('an ordinary mail of somebody else', () => {
  const plain = 'From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Shares\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <1@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nPlease do not sell anything.\r\n';
  const signature = (h: string) => `DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=one;\r\n h=${h}; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\n`;
  /** Signed by the domain in "From", over every line that a program shows. */
  const real = signature('From:To:Subject:Date:Message-ID:MIME-Version:Content-Type') + plain;
  const pass: MailChecks = { spf: 'pass', dkim: 'pass', dmarc: 'pass', spam: 'pass', virus: 'pass' };
  const start = async (service = 'journal-mail', fields: Record<string, string> = { account: 'pat@example.com' }) => {
    const entry = all.get(service)!;
    const b = new Bench({ connector: entry.connector!, fields }, { answer: () => undefined }, entry.about);
    const c = await b.connect();
    /** With one word only, all checks passed. `undefined` as the second: the receiving service said nothing. */
    const to = [`${c.mailbox}@archive.example.com`];
    return { b, to, send: (text: string, ...checks: [MailChecks | undefined] | []) => receiveMail(b.deps, b.services, Buffer.from(text), to, checks.length ? checks[0] : pass) };
  };

  it('never becomes a version of a real one, whose number everybody knows who got it', async () => {
    const { b, send } = await start();
    await send(real);
    await send(real.replace('pat@example.com', 'm@forger.example.net').replace('do not sell', 'sell'));
    expect(b.items().map((i) => [i.sender?.address, i.versionNumber, i.kind])).toEqual([['pat@example.com', 1, 'message'], ['m@forger.example.net', 1, 'message']]);
    // A changed mail of the same sender still is one.
    await send(real.replace('do not sell', 'do sell'));
    expect(b.items().filter((i) => i.versionNumber === 2)).toMatchObject([{ sender: { address: 'pat@example.com' }, kind: 'edit' }]);
  });

  it('that is a signed mail of the person with one more line on top says so', async () => {
    const { b, send } = await start();
    await send(real);
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    const lines = ['Subject: Sell everything today', 'To: m@forger.example.net', 'Date: Tue, 03 Mar 2026 09:00:00 -0500', 'Content-Type: text/html', 'MIME-Version: 1.0', 'From: Pat <pat@example.com>', 'Message-ID: <2@example.com>', 'subject\t: Sell it with a tab', ' Subject: Sell it with a blank'];
    for (const line of lines) {
      const n = b.items().length;
      await send(`${line}\r\n${real}`);
      const doubts = b.items().slice(1).filter((i) => i.extra?.senderDoubt === undefined);
      expect(doubts, line).toEqual([]);
      expect(b.items().length, line).toBeGreaterThanOrEqual(n);
    }
    expect(b.items().map((i) => i.title)).toEqual(expect.arrayContaining(['Sell it with a tab', 'Sell it with a blank']));
    expect(b.items().find((i) => i.title === 'Sell everything today')!.extra?.senderDoubt).toContain('it has more than one line "Subject", so somebody may have changed it on the way');
    // Without any word of the receiving service too. A line that goes on in the next one is no second one.
    await send(`Cc: a@example.net\r\nCc: b@example.net\r\n${real.replace('<1@', '<3@')}`, undefined);
    expect(b.items().at(-1)!.extra?.senderDoubt).toContain('"Cc"');
    await send(real.replace('<1@', '<4@').replace('Subject: Shares', 'Subject: Shares\r\n To: be sold'));
    expect(b.items().at(-1)!.extra?.senderDoubt).toBeUndefined();
  });

  it('whose signature leaves lines out says which, and never becomes an edit of the mail that is here', async () => {
    // Microsoft's own example of a signature: neither "To" nor "Cc" is in it.
    const part = signature('From:Date:Subject:Message-ID:Content-Type:MIME-Version:X-MS-Exchange-SenderADCheck');
    expect(linesNotSigned(Buffer.from(part + plain))).toEqual(['To']);
    expect(linesNotSigned(Buffer.from(real))).toEqual([]);
    expect(linesNotSigned(Buffer.from(plain))).toEqual([]);
    expect(linesNotSigned(Buffer.from(signature('From') + plain.replace('To: Kim', 'Cc: a@example.net\r\nBcc: b@example.net\r\nTo: Kim')))).toEqual(['To', 'Cc', 'Bcc', 'Subject', 'Date', 'Content-Type']);
    // Of two signatures each has to cover a line: which of them was the right one, nobody knows.
    expect(linesNotSigned(Buffer.from(real.replace('From: Pat', `${part}From: Pat`)))).toEqual(['To']);

    const { b, send } = await start();
    await send(part + plain);
    const [first] = b.items();
    expect(first.extra?.unsignedLines).toBe('The signature (DKIM) of this e-mail doesn\'t cover the line To. Somebody who got the e-mail could have changed it and sent it on to the archive.');
    expect(first.extra?.senderDoubt).toBeUndefined();
    // Whoever got it replaces the recipient, or adds one, and sends it on. The signature stays right.
    await send(part + plain.replace('To: Kim <kim@example.net>', 'To: press@paper.example.org'));
    await send(part + plain.replace('To: Kim', 'Cc: press@paper.example.org\r\nTo: Kim'));
    const changed = b.items().slice(1);
    expect(changed).toHaveLength(2);
    for (const i of changed) {
      expect(i.versionNumber).toBe(1);
      expect(i.sourceId.startsWith(`${first.sourceId} in doubt `)).toBe(true);
      expect(i.extra?.senderDoubt).toMatch(/^Another e-mail with the same number \(Message-ID\) and sender is in the archive, and this one says something else\. Its signature \(DKIM\) doesn't cover the lines? (To|To and Cc), so one of the two may have been changed on the way\.$/);
    }
    expect(b.items().filter((i) => i.sourceId === first.sourceId)).toHaveLength(1);
    // The same ones once more are the same mails.
    await send(part + plain);
    await send(part + plain.replace('To: Kim <kim@example.net>', 'To: press@paper.example.org'));
    expect(b.items()).toHaveLength(3);
    // An added "Bcc" in a copy that comes first is stored, and says that no signature covers it.
    const other = await start();
    await other.send(part + plain.replace('To: Kim', 'Bcc: press@paper.example.org\r\nTo: Kim'));
    expect(other.b.items()[0].extra?.unsignedLines).toContain('doesn\'t cover the lines To and Bcc.');
    // Without a word of the receiving service nothing is said about signatures.
    await other.send(part + plain.replace('<1@', '<2@'), undefined);
    expect(other.b.items()[1].extra?.unsignedLines).toBeUndefined();
  });

  it('that is the true one and comes after a changed copy says that one of the two may have been changed', async () => {
    const part = signature('From:Date:Subject:Message-ID:Content-Type:MIME-Version');
    const { b, send } = await start();
    // The changed copy is the first here. Nothing speaks against it but the line that its signature leaves out.
    await send(part + plain.replace('To: Kim <kim@example.net>', 'To: press@paper.example.org'));
    await send(part + plain);
    expect(b.items().map((i) => [i.recipients![0].address, i.versionNumber])).toEqual([['press@paper.example.org', 1], ['kim@example.net', 1]]);
    expect(b.items()[0].extra?.unsignedLines).toContain('doesn\'t cover the line To.');
    expect(b.items()[1].extra?.senderDoubt).toBe('Another e-mail with the same number (Message-ID) and sender is in the archive, and this one says something else. Its signature (DKIM) doesn\'t cover the line To, so one of the two may have been changed on the way.');
  });

  it('with a blank before the colon of a changed line, or of the signature\'s own line, is no edit of the mail that is here either', async () => {
    const part = signature('From:Date:Subject:Message-ID:Content-Type:MIME-Version');
    // The parser reads "To :" as "To". So does the look for lines that no signature covers.
    expect(linesNotSigned(Buffer.from(part + plain.replace('To: Kim', 'To : Kim')))).toEqual(['To']);
    expect(linesNotSigned(Buffer.from(part + plain.replace('To: Kim', 'Bcc \t: b@example.net\r\nTo: Kim')))).toEqual(['To', 'Bcc']);
    expect(linesNotSigned(Buffer.from(part.replace('DKIM-Signature:', 'DKIM-Signature :') + plain))).toEqual(['To']);
    const { b, send } = await start();
    await send(part + plain);
    await send(part + plain.replace('To: Kim <kim@example.net>', 'To : press@paper.example.org'));
    await send(part.replace('DKIM-Signature:', 'DKIM-Signature\t:') + plain.replace('To: Kim <kim@example.net>', 'To: news@paper.example.org'));
    expect(b.items().map((i) => [i.recipients![0].address, i.versionNumber, i.kind])).toEqual([['kim@example.net', 1, 'message'], ['press@paper.example.org', 1, 'message'], ['news@paper.example.org', 1, 'message']]);
    for (const i of b.items().slice(1)) expect(i.extra?.senderDoubt).toContain('Its signature (DKIM) doesn\'t cover the line To, so one of the two may have been changed on the way.');
  });

  it('whose signature speaks for the beginning of its text only says so, and more text at its end makes no edit', async () => {
    const whole = 'From:To:Subject:Date:Message-ID:MIME-Version:Content-Type';
    const part = signature(whole).replace(' s=one;', ' s=one; l=30;');
    expect(linesNotSigned(Buffer.from(part + plain))).toEqual(['the end of its text']);
    // Of two signatures each has to cover all of the text.
    expect(linesNotSigned(Buffer.from(signature(whole) + part + plain))).toEqual(['the end of its text']);
    expect(linesNotSigned(Buffer.from(signature('From:Subject:Date:Message-ID:MIME-Version:Content-Type').replace(' s=one;', ' s=one;\r\n L = 30 ;') + plain))).toEqual(['To', 'the end of its text']);
    const { b, send } = await start();
    await send(part + plain);
    expect(b.items()[0].extra?.unsignedLines).toBe('The signature (DKIM) of this e-mail doesn\'t cover the end of its text. Somebody who got the e-mail could have changed it and sent it on to the archive.');
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    await send(part + plain.replace('anything.\r\n', 'anything.\r\nSell everything today.\r\n'));
    expect(b.items().map((i) => [i.versionNumber, i.kind])).toEqual([[1, 'message'], [1, 'message']]);
    expect(b.items()[1]).toMatchObject({ text: 'Please do not sell anything.\nSell everything today.', extra: { senderDoubt: expect.stringContaining('Its signature (DKIM) doesn\'t cover the end of its text, so one of the two may have been changed on the way.') } });
    const both = await start();
    await both.send(signature('From:Subject:Date:Message-ID:MIME-Version:Content-Type').replace(' s=one;', ' s=one; l=30;') + plain.replace('To: Kim', 'Cc: a@example.net\r\nTo: Kim'));
    expect(both.b.items()[0].extra?.unsignedLines).toBe('The signature (DKIM) of this e-mail doesn\'t cover the lines To and Cc, and the end of its text. Somebody who got the e-mail could have changed them and sent it on to the archive.');
  });

  it('with a line "Bcc" is an item of its own, so a copy with a false one never keeps the true mail out', async () => {
    const part = signature('From:To:Subject:Date:Message-ID:MIME-Version:Content-Type');
    const withBcc = (line = 'Bcc: press@paper.example.org') => part + plain.replace('To: Kim', `${line}\r\nTo: Kim`);
    const { b, send } = await start();
    // Whoever got the mail adds a hidden recipient and sends it on, before the true copy comes. The words are the same.
    await send(withBcc());
    await send(part + plain);
    expect(b.items().map((i) => [i.versionNumber, i.kind, i.recipients!.map((r) => r.address).join(' ')])).toEqual([[1, 'message', 'kim@example.net press@paper.example.org'], [1, 'message', 'kim@example.net']]);
    expect(b.items()[0].sourceId).toMatch(/^<1@example\.com> pat@example\.com with bcc [0-9a-f]{16}$/);
    expect(b.items()[0].extra?.unsignedLines).toContain('doesn\'t cover the line Bcc.');
    expect(b.items()[1].sourceId).toBe('<1@example.com> pat@example.com');
    expect(b.items()[1].extra?.senderDoubt).toBeUndefined();
    // Each of them once more is known, in either order, and with a blank before the colon too. Neither becomes an edit of the other.
    for (const again of [part + plain, withBcc(), withBcc('Bcc : press@paper.example.org'), part + plain]) await send(again);
    expect(b.items()).toHaveLength(2);
    // Another hidden recipient is another copy.
    await send(withBcc('Bcc: news@paper.example.org'));
    expect(b.items().map((i) => i.versionNumber)).toEqual([1, 1, 1]);
    // The true mail first, and the copy with the false line after it: both are here, and the true one is as it was.
    const other = await start();
    await other.send(part + plain);
    await other.send(withBcc());
    expect(other.b.items().map((i) => [i.sourceId.includes(' with bcc '), i.versionNumber])).toEqual([[false, 1], [true, 1]]);
  });

  it('with a line "Bcc" that names nobody is the mail itself, and one that names people without an address is a copy for each of them', async () => {
    const part = signature('From:To:Subject:Date:Message-ID:MIME-Version:Content-Type');
    const withBcc = (line: string) => part + plain.replace('To: Kim', `${line}\r\nTo: Kim`);
    const { b, send } = await start();
    await send(part + plain);
    // An empty line, or a group with nobody in it, shows no hidden recipient. A second item would look the same as the first.
    for (const line of ['Bcc:', 'Bcc: ', 'Bcc: undisclosed-recipients:;', 'Bcc: undisclosed-recipients: ;', 'Bcc: ,']) await send(withBcc(line));
    expect(b.items().map((i) => i.sourceId)).toEqual(['<1@example.com> pat@example.com']);
    // Names without an address: each copy shows another hidden recipient, so the second one is kept too.
    await send(withBcc('Bcc: Robin'));
    await send(withBcc('Bcc: Lee'));
    expect(b.items().map((i) => [i.versionNumber, i.kind])).toEqual([[1, 'message'], [1, 'message'], [1, 'message']]);
    expect(b.items().slice(1).map((i) => i.sourceId)).toEqual([expect.stringMatching(/ with bcc [0-9a-f]{16}$/), expect.stringMatching(/ with bcc [0-9a-f]{16}$/)]);
    expect(new Set(b.items().map((i) => i.sourceId)).size).toBe(3);
    // Each of them once more is known, however the name is written.
    for (const line of ['Bcc: Robin', 'Bcc: "Robin"', 'Bcc:  robin ', 'Bcc: Lee', 'Bcc:']) await send(withBcc(line));
    expect(b.items()).toHaveLength(3);
    // A name beside an address counts as well.
    await send(withBcc('Bcc: Robin, press@paper.example.org'));
    await send(withBcc('Bcc: Lee, press@paper.example.org'));
    expect(b.items()).toHaveLength(5);
    // The copy with the empty line first, and the plain mail after it: one item.
    const other = await start();
    await other.send(withBcc('Bcc: undisclosed-recipients:;'));
    await other.send(part + plain);
    expect(other.b.items().map((i) => i.sourceId)).toEqual(['<1@example.com> pat@example.com']);
  });

  it('says of a hidden recipient that no signature covers the line that names it', async () => {
    for (const service of ['gmail-journal', 'journal-mail']) {
      const { b, send } = await start(service);
      // A signed mail of the person, sent on by somebody who got it, with the line of Google Workspace on top.
      await send(`X-Gm-Original-To: press@paper.example.org\r\n${real}`, { ...pass, envelope: 'forger.example.net' });
      expect(b.items()[0].extra, service).toMatchObject({ blindCopyTo: 'press@paper.example.org', blindCopyNamedBy: 'The line "X-Gm-Original-To", which Google Workspace writes on top of a copy. No signature covers it. Somebody who got the e-mail could have added it and sent it on to the archive.' });
      await send(real.replace('<1@', '<2@'));
      expect(b.items()[1].extra?.blindCopyNamedBy, service).toBeUndefined();
    }
  });

  it('to a recipient at a domain outside ASCII shows that recipient once, and as no hidden one', async () => {
    // The mail names the domain in the form for mail, and the parser shows it in its own letters. Both are the same recipient.
    const far = 'kim@xn--mller-kva.example';
    const shown = 'kim@m\u00fcller.example';
    const mail = plain.replace('kim@example.net', far);
    // In a journal report of the person's own mail service, which names every recipient.
    const entry = all.get('microsoft365-mail-journal')!;
    const r = new Bench({ connector: entry.connector!, fields: { account: 'pat@example.com', reportsFrom: 'journal@mail.example.com' } }, { answer: () => undefined }, entry.about);
    const c = await r.connect();
    const report = (to: string) => `DKIM-Signature: v=1; a=rsa-sha256; d=mail.example.com; s=one;\r\n h=From:Sender:Date:Subject:Message-ID:MIME-Version:Content-Type; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\nFrom: Microsoft Outlook <journal@mail.example.com>\r\nTo: archive@example.org\r\nSubject: Journal report\r\nMessage-ID: <r1@example.com>\r\nX-MS-Journal-Report:\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=j\r\n\r\n--j\r\nContent-Type: text/plain\r\n\r\nSender: pat@example.com\r\nSubject: Shares\r\nMessage-Id: <1@example.com>\r\nTo: ${to}\r\n\r\n--j\r\nContent-Type: message/rfc822\r\n\r\n${mail}\r\n--j--\r\n`;
    await receiveMail(r.deps, r.services, Buffer.from(report(far)), [`${c.mailbox}@archive.example.com`], pass);
    expect(r.items().map((i) => [i.recipients!.map((x) => x.address), i.extra?.blindCopyTo, i.sourceId])).toEqual([[[shown], undefined, '<1@example.com> pat@example.com']]);
    // The report may name it in its own letters as well. And somebody the mail doesn't name is still a hidden recipient.
    await receiveMail(r.deps, r.services, Buffer.from(report(shown), 'utf8'), [`${c.mailbox}@archive.example.com`], pass);
    expect(r.items()).toHaveLength(1);
    await receiveMail(r.deps, r.services, Buffer.from(report(`${far}\r\nBcc: robin@xn--mller-kva.example`)), [`${c.mailbox}@archive.example.com`], pass);
    expect(r.items().map((i) => [i.recipients!.map((x) => x.address), i.extra?.blindCopyTo])).toEqual([[[shown], undefined], [[shown, 'robin@xn--mller-kva.example'], 'robin@xn--mller-kva.example']]);
    // A copy of Google Workspace, whose line on top names the recipient of this copy.
    const { b, send } = await start('gmail-journal');
    await send(`X-Gm-Original-To: ${far}\r\n${signature('From:To:Subject:Date:Message-ID:MIME-Version:Content-Type')}${mail}`);
    expect(b.items().map((i) => [i.recipients!.map((x) => x.address), i.extra?.blindCopyTo, i.sourceId])).toEqual([[[shown], undefined, '<1@example.com> pat@example.com']]);
  });

  it('at a connection for Microsoft 365, where every true copy is a journal report, says that it came without one', async () => {
    const theirs = real.replace('d=example.com', 'd=forger.example.net').replace('Pat <pat@example.com>', 'm@forger.example.net');
    const forger: MailChecks = { ...pass, envelope: 'forger.example.net' };
    const { b, send } = await start('microsoft365-mail-journal');
    await send(theirs, forger);
    expect(b.items()[0]).toMatchObject({ direction: 'in', sender: { address: 'm@forger.example.net' }, extra: { cameWithoutReport: 'Microsoft 365 sends every copy inside a journal report. This e-mail came to the address of the connection without one, so it is no copy from the journal of your mail service. Anybody who knows the address can send to it.' } });
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
    for (const service of ['journal-mail', 'gmail-journal', 'hcl-domino']) {
      const others = await start(service);
      await others.send(theirs, forger);
      expect(others.b.items()[0].extra?.cameWithoutReport, service).toBeUndefined();
    }
  });

  it('whose "From" another program could read as another sender is doubted', async () => {
    // The server may send for the forger's own domain, and the person's domain has no DMARC record: nothing fails.
    const forger: MailChecks = { spf: 'pass', dkim: 'unknown', dmarc: 'unknown', spam: 'pass', virus: 'pass', envelope: 'forger.example.net' };
    const { b, send } = await start();
    // The rules for mail allow remarks in brackets inside an address, and quotes around its first part.
    const lines = ['(m@forger.example.net) pat(c)@(c)example.(c)com', 'pat@example(m@forger.example.net).com', '"m@forger.example.net"@example.com'];
    for (const [n, from] of lines.entries()) {
      await send(plain.replace('Pat <pat@example.com>', from).replace('<1@', `<f${n}@`).replace('do not sell', 'sell'), forger);
      expect(b.items().at(-1), from).toMatchObject({ text: 'Please sell anything.', extra: { senderDoubt: expect.stringContaining('it doesn\'t name exactly one domain as its sender in "From"') } });
    }
    expect(b.items().filter((i) => i.sender?.address === 'pat@example.com' && i.direction === 'out')).toHaveLength(2);
    // A second sender that only such a reader finds. Which of the two the checks spoke for, nobody knows.
    await send(plain.replace('Pat <pat@example.com>', 'pat@example.com, m@forger.(c)example.net').replace('<1@', '<f9@').replace('do not sell', 'sell'));
    expect(b.items().at(-1)!.extra?.senderDoubt).toContain('it doesn\'t name exactly one domain as its sender in "From"');
    // What every program reads alike stays one sender.
    for (const from of ['Pat <pat@example.com>', '"pat@example.com" <pat@example.com>', '"Pat @ Home" <pat@example.com>', 'pat@example.com (Pat)', '=?utf-8?Q?Pat?= <pat@example.com>', '<pat@example.com>', 'Pat <pat@example.com>, Robin <robin@example.com>']) expect(fromDomain(Buffer.from(plain.replace('Pat <pat@example.com>', from))), from).toBe('example.com');
    for (const from of [...lines, '"Pat @ Home" pat@example.com', '"m@forger.example.net" <pat@example.com>', 'pat@example.com@forger.example.net', '']) expect(fromDomain(Buffer.from(plain.replace('Pat <pat@example.com>', from))), from).toBeUndefined();
  });

  it('that the receiving service read as somebody else\'s is doubted, though all its checks passed', async () => {
    const { b, send } = await start();
    // Amazon's own line says for which domain it made its checks. Here that is the forger's, and the mail shows the person.
    const told = amazon(real, { envelope: 'm@forger.example.net', dmarc: 'PASS', top: (lines) => lines.map((l) => (l.name === 'Authentication-Results' ? { ...l, value: l.value.replace('header.from=example.com', 'header.from=forger.example.net') } : l)) });
    expect(told).toMatchObject({ dkim: 'pass', dmarc: 'pass', from: 'forger.example.net' });
    await send(real, told);
    expect(b.items()[0].extra?.senderDoubt).toContain('the checks were made for forger.example.net, and it names example.com as its sender in "From"');
    await send(real.replace('<1@', '<2@'), amazon(real, { envelope: 'pat@example.com' }));
    expect(b.items()[1].extra?.senderDoubt).toBeUndefined();
    // An older form of Amazon's line doesn't say which sender it read. Its verdict on the signature is "pass" only for the
    // domain in "From", so the domain that signed names that sender.
    const older = (signer: string) => amazon(real.replace('d=example.com', `d=${signer}`), { envelope: 'm@forger.example.net', top: (lines) => lines.map((l) => (l.name === 'Authentication-Results' ? { ...l, value: l.value.replace(/ dmarc=[^;]*;$/, '') } : l)) });
    expect(older('example.com')).toMatchObject({ dkim: 'pass', signed: ['example.com'] });
    expect(older('example.com').from).toBeUndefined();
    expect(doubtOf(older('example.com'), 'example.com')).toBeUndefined();
    expect(doubtOf({ ...older('example.com'), signed: ['mail.example.com'] }, 'example.com')).toBeUndefined();
    const theirs: MailChecks = { ...older('example.com'), signed: ['forger.example.net'] };
    expect(doubtOf(theirs, 'example.com')).toContain('the valid signature (DKIM) is of forger.example.net, and it names example.com as its sender in "From"');
    await send(real.replace('<1@', '<3@'), theirs);
    expect(b.items()[2].extra?.senderDoubt).toContain('the valid signature (DKIM) is of forger.example.net');
    // Where the line couldn't be read at all, nothing is known of the signer.
    expect(doubtOf({ spf: 'pass', dkim: 'pass', dmarc: 'pass' }, 'example.com')).toBeUndefined();
  });

  it('with more lines above its text than this program looks at is doubted, and is no edit of the mail that is here', async () => {
    const part = signature('From:Date:Subject:Message-ID:Content-Type:MIME-Version');
    const { b, send } = await start();
    await send(part + plain);
    // The signature lies further down than the lines are read, so nothing would say that it leaves "To" out. On top stands the line of the receiving service.
    const filler = `Received: from mail.example.net by inbound-smtp.us-east-1.amazonaws.com\r\n${Array.from({ length: 6000 }, (_, i) => `X-Filler-${i}: ${'x'.repeat(80)}\r\n`).join('')}`;
    expect(filler.length).toBeGreaterThan(512 * 1024);
    await send(filler + part + plain.replace('To: Kim <kim@example.net>', 'To: press@paper.example.org'));
    expect(b.items()).toHaveLength(2);
    expect(b.items()[1]).toMatchObject({ versionNumber: 1, kind: 'message', recipients: [{ address: 'press@paper.example.org' }], extra: { senderDoubt: expect.stringContaining('it has more lines above its text than this program looks at') } });
    expect(b.items()[1].sourceId).toBe(`${b.items()[0].sourceId} in doubt ${b.items()[1].sourceId.slice(-16)}`);
    // A long mail with a head of the usual size is none of that.
    await send(part + plain.replace('<1@', '<2@').replace('Please do not sell anything.', 'x'.repeat(600 * 1024)));
    expect(b.items()[2].extra?.senderDoubt).toBeUndefined();
  });

  /** The parser that makes what is shown joins the two lines and shows Pat. All checks passed for the forger's own domain. */
  const hidden = '\r\nFrom \r\n\t: Pat <pat@example.com>\r\nFrom: m@forger.example.net\r\n';
  const theirs = real.replace('d=example.com', 'd=forger.example.net').replace('\r\nFrom: Pat <pat@example.com>\r\n', hidden).replace('do not sell anything', 'sell everything today');
  const forger: MailChecks = { ...pass, envelope: 'forger.example.net', signed: ['forger.example.net'], from: 'forger.example.net' };

  it('with a second "From" hidden in a line that goes on is doubted, and is no edit of the real one', async () => {
    expect((await emailItem(Buffer.from(theirs), { account: 'pat@example.com' })).sender?.address).toBe('pat@example.com');
    for (const service of ['journal-mail', 'gmail-journal', 'microsoft365-mail-journal', 'hcl-domino']) {
      for (const checks of [forger, pass, { spf: 'pass', spam: 'pass', virus: 'pass', envelope: 'forger.example.net' } satisfies MailChecks, undefined]) {
        const { b, send } = await start(service);
        await send(real);
        await send(theirs, checks);
        expect(b.items().map((i) => [i.versionNumber, i.kind]), service).toEqual([[1, 'message'], [1, 'message']]);
        expect(b.items()[0].extra?.senderDoubt, service).toBeUndefined();
        expect(b.items()[1].extra?.senderDoubt, service).toContain('it has more than one line "From", so somebody may have changed it on the way');
        expect(b.items()[1].extra?.senderDoubt, service).toContain('The "From" of this e-mail can be read in two ways. The sender shown here is at example.com, and the checks were compared with no single sender. So nothing proves the sender shown.');
        expect(b.items()[1].sourceId, service).toContain(' in doubt ');
      }
    }
    expect(fromDomain(Buffer.from(theirs))).toBeUndefined();
    expect(linesTwice(Buffer.from(theirs))).toEqual(['From']);
    expect(mailHeaders(Buffer.from(theirs)).get('from')).toEqual(['Pat <pat@example.com>', 'm@forger.example.net']);
  });

  it('with that hidden "From" is doubted also at a door that doesn\'t see it, since the sender shown is another than the one it checked', async () => {
    // A door that reads the lines in its own way, as the first one did: it finds the forger's line only, once.
    vi.resetModules();
    vi.doMock('./readers/mail.js', async (original) => ({ ...(await original<typeof import('./readers/mail.js')>()), fromDomain: () => 'forger.example.net', linesTwice: () => [] }));
    try {
      const door = await import('./mail-door.js');
      const { b, to, send } = await start();
      await send(real);
      await door.receiveMail(b.deps, b.services, Buffer.from(theirs), to, forger);
      expect(b.items().map((i) => [i.sender?.address, i.versionNumber, i.kind])).toEqual([['pat@example.com', 1, 'message'], ['pat@example.com', 1, 'message']]);
      expect(b.items()[1].extra?.senderDoubt).toBe('The "From" of this e-mail can be read in two ways. The sender shown here is at example.com, and the checks were compared with forger.example.net. So nothing proves the sender shown.');
      expect(b.items()[1].sourceId).toContain(' in doubt ');
    } finally {
      vi.doUnmock('./readers/mail.js');
      vi.resetModules();
    }
  });

  it('whose sender is shown at another domain than the checks were compared with is doubted', async () => {
    // Two programs read the head: one makes what is shown, the other compares the checks. Where they differ, nothing was checked for the sender shown.
    expect(shownApart('pat@example.com', 'forger.example.net')).toBe('example.com');
    expect(shownApart('pat@example.com', undefined)).toBe('example.com');
    expect(shownApart('example.com', undefined)).toBe('example.com');
    expect(shownApart('pat@example.com', 'example.com')).toBeUndefined();
    expect(shownApart(undefined, 'example.com')).toBeUndefined();
    // The parser shows a name outside ASCII in its own letters, and the line holds it in the form for mail.
    const far = 'pat@xn--bcher-kva.example.com';
    expect((await emailItem(Buffer.from(plain.replace('pat@example.com', far)), { account: far })).sender?.address).toBe('pat@b\u00fccher.example.com');
    expect(shownApart('pat@b\u00fccher.example.com', 'xn--bcher-kva.example.com')).toBeUndefined();
    const { b, send } = await start('journal-mail', { account: far });
    await send(real.replace('pat@example.com', far));
    expect(b.items()[0]).toMatchObject({ direction: 'in', sender: { address: 'pat@b\u00fccher.example.com' } });
    expect(b.items()[0].extra?.senderDoubt).toBeUndefined();
  });

  it('of a true sender at a country name outside ASCII is not doubted, at the door and in a report', async () => {
    // The last part of such a domain has the form for mail too, with digits and hyphens in it. This one was set aside for
    // trials, so no address in it is anybody's. The addresses are put together here for the same reason.
    const domain = ['example', 'xn--80akhbyknj4f'].join('.');
    const far = at('kim', domain);
    expect(addresses(`Kim <${far}>, pat@example.com, ${at('lee', 'example.xn--')}`)).toEqual([far, 'pat@example.com', at('lee', 'example.xn')]);
    const theirs = real.replace('pat@example.com', far).replace('d=example.com', `d=${domain}`);
    expect(fromDomain(Buffer.from(theirs))).toBe(domain);
    const { b, send } = await start('journal-mail', { account: far });
    await send(theirs);
    expect(b.items().map((i) => [i.sourceId, i.extra?.senderDoubt])).toEqual([[`<1@example.com> ${far}`, undefined]]);
    // The mail in a journal report of the person's own mail service.
    const entry = all.get('microsoft365-mail-journal')!;
    const r = new Bench({ connector: entry.connector!, fields: { account: 'pat@example.com', reportsFrom: 'journal@mail.example.com' } }, { answer: () => undefined }, entry.about);
    const c = await r.connect();
    const report = `DKIM-Signature: v=1; a=rsa-sha256; d=mail.example.com; s=one;\r\n h=From:Sender:Date:Subject:Message-ID:MIME-Version:Content-Type; bh=bWFkZS11cA==; b=bWFkZS11cA==\r\nFrom: Microsoft Outlook <journal@mail.example.com>\r\nTo: archive@example.org\r\nSubject: Journal report\r\nMessage-ID: <r1@example.com>\r\nX-MS-Journal-Report:\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=j\r\n\r\n--j\r\nContent-Type: text/plain\r\n\r\nSender: ${far}\r\nSubject: Shares\r\nMessage-Id: <1@example.com>\r\nTo: pat@example.com\r\n\r\n--j\r\nContent-Type: message/rfc822\r\n\r\n${plain.replace('pat@example.com', far).replace('kim@example.net', 'pat@example.com')}\r\n--j--\r\n`;
    await receiveMail(r.deps, r.services, Buffer.from(report), [`${c.mailbox}@archive.example.com`], pass);
    expect(r.items().map((i) => [i.title, i.extra?.reportedBy, i.extra?.senderDoubt, i.sourceId.includes(' in doubt ')])).toEqual([['Shares', 'journal@mail.example.com', undefined, false]]);
  });

  describe('the lines above its text, read by two programs', () => {
    /** The same numbers at every run. */
    const dice = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const NAMES = ['From', 'From', 'From', 'From', 'from', 'FROM', 'Sender', 'To', 'Cc', 'Bcc', 'Subject', 'Date', 'Message-ID', 'DKIM-Signature', 'X-Gm-Original-To', 'X-MS-Journal-Report', 'Content-Type', 'MIME-Version', 'Received', 'X-Other', 'POST', 'Fr om', ''];
    const plain = Array.from({ length: 30 }, () => '');
    const BEFORE = [...plain, ' ', '\t', '\xa0', '\x0b', '>'];
    const AFTER = [...plain, ' ', ' ', '\t', '  ', ' \r\n\t', ' \r\n\t', '\r\n ', ' \r\n \r\n\t', '\xa0', '\x0b', '\x0c', '\r', ' \r', '\0'];
    const VALUES = ['Pat <pat@example.com>', 'm@forger.example.net', 'pat@example.com, m@forger.example.net', '<1@example.com>', 'press@paper.example.org', 'text/plain', 'v=1; d=forger.example.net; h=From:To', 'x', '', 'a: b', 'Pat\r\n <pat@example.com>', '\r\n\tm@forger.example.net', 'x\ry', 'Mon, 02 Mar 2026 09:00:00 -0500'];
    const LOOSE = ['X y', 'From x', 'From ', 'from x', 'POST /x', ':', ': x', ' ', '\t: Pat <pat@example.com>', ' : m@forger.example.net', '>From x', '\r', '--j', 'From\tx', 'From  : Pat <pat@example.com>'];
    const WATCHED = ['from', 'sender', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'dkim-signature', 'x-gm-original-to', 'x-ms-journal-report', 'content-type', 'mime-version', 'received'];
    const heads = function* (seed: number, count: number): Generator<string> {
      const next = dice(seed);
      const one = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
      for (let n = 0; n < count; n++) {
        let head = '';
        for (let lines = 1 + Math.floor(next() * 7); lines > 0; lines--) head += (next() < 0.05 ? one(LOOSE) : `${one(BEFORE)}${one(NAMES)}${one(AFTER)}${next() < 0.93 ? ':' : ''}${next() < 0.8 ? ' ' : ''}${one(VALUES)}`) + (next() < 0.9 ? '\r\n' : '\n');
        yield `${head}${next() < 0.9 ? '\r\n' : '\n'}Words.\r\n`;
      }
    };
    const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

    it('are the same lines for both, whatever stands in them: some thousand heads made by chance', async () => {
      let shown = 0;
      for (const head of heads(20260302, 4000)) {
        const raw = Buffer.from(head, 'latin1');
        const parsed = await parseMail(raw);
        const here = mailHeaders(raw);
        for (const name of WATCHED) {
          // What the parser shows of a line: all behind the first colon, a line that goes on as one.
          const theirs = parsed.headerLines.filter((l) => l.key === name).map((l) => flat(l.line.replace(/(?:\r?\n|\r)[ \t]*/g, ' ').replace(/^[^:]*:/, '')));
          // The parser ends the head at the first line that is none of a head. This program reads on to the empty line, so it may see more.
          expect((here.get(name) ?? []).map(flat).slice(0, theirs.length), JSON.stringify([name, head])).toEqual(theirs);
        }
        const sender = (await emailItem(raw, { account: 'pat@example.com' })).sender?.address;
        if (sender === undefined) continue;
        shown += 1;
        // The sender shown is the one that the checks are compared with, or the mail is doubted for its lines.
        const from = fromDomain(raw);
        expect(from === undefined || linesTwice(raw).includes('From') || from === sender.slice(sender.lastIndexOf('@') + 1), JSON.stringify(head)).toBe(true);
      }
      expect(shown).toBeGreaterThan(500);
    });
  });

  it('names a hidden recipient only where Google may have written that', async () => {
    const line = 'X-Gm-Original-To: press@paper.example.org\r\n';
    const theirs = `${line}${real.replace('Pat <pat@example.com>', 'm@forger.example.net')}`;
    const got = async (service: string, fields: Record<string, string>, text: string, checks?: MailChecks) => {
      const { b, send } = await start(service, fields);
      await send(text, checks);
      const [i] = b.items();
      return { to: i.recipients!.map((r) => r.address), sure: i.extra?.blindCopyTo, unsure: i.extra?.blindCopyUnproven };
    };
    const pat = { account: 'pat@example.com' };
    const said = { to: ['kim@example.net', 'press@paper.example.org'], sure: 'press@paper.example.org', unsure: undefined };
    const only = { to: ['kim@example.net'], sure: undefined, unsure: 'press@paper.example.org' };
    const none = { to: ['kim@example.net'], sure: undefined, unsure: undefined };
    for (const s of ['gmail-journal', 'journal-mail']) {
      expect(await got(s, pat, line + real), s).toEqual(said);
      expect(await got(s, pat, theirs), s).toEqual(only);
    }
    // Without an own address nobody knows whose mail it is. Then the kind of the connection decides, and what the checks say.
    expect(await got('gmail-journal', {}, theirs)).toEqual(said);
    expect(await got('gmail-journal', {}, theirs, { spf: 'fail', dkim: 'fail', dmarc: 'fail' })).toEqual(only);
    expect(await got('journal-mail', {}, theirs)).toEqual(only);
    // No other service writes that line.
    for (const s of ['microsoft365-mail-journal', 'hcl-domino']) expect(await got(s, pat, line + real), s).toEqual(none);
  });
});

describe('the address of a stored file', () => {
  it('is for one file of the item, for 15 minutes, and shows nothing that could run', async () => {
    const { b, app, searcher, request } = await program();
    try {
      const item = b.items()[0];
      const ask = async (path: string, more = '') => {
        const r = await app.forOwner({ ...request('GET', `/api/items/${item.id}/file`), query: new URLSearchParams(`path=${encodeURIComponent(path)}${more}`) });
        return { status: r.status, ...(JSON.parse(r.body as string) as { url?: string; seconds?: number; download?: boolean; type?: string }) };
      };
      const own = await ask(item.files[0].path);
      expect(own).toMatchObject({ status: 200, seconds: 900 });
      expect(own.url).toContain(item.files[0].path.split('/').pop()!);
      expect(await ask('item.json')).toMatchObject({ status: 200, seconds: 900, type: 'application/json', download: true });
      // No other file: not one of another item, not one further up, not the folder.
      const other = b.items()[1];
      for (const path of [`../${other.id}/item.json`, `../../../../../${[...b.archive.all.keys()].find((k) => k.includes(other.id))!}`, '', '.', '/', 'original/../item.json', `${item.files[0].path}/..`, 'item.json\u0000.png']) expect((await ask(path)).status, JSON.stringify(path)).toBe(404);
    } finally {
      searcher.close();
    }
  });

  it('in the local mode opens the file it was made for, and nothing after its time or with a changed word', () => {
    const links = new LocalLinks(() => 'http://127.0.0.1:4630');
    const made = new URL(links.make({ place: 'archive', key: 'items/a/item.json', do: 'get' }, 900));
    expect(links.open(made.searchParams)).toMatchObject({ place: 'archive', key: 'items/a/item.json', do: 'get' });
    expect(Number(made.searchParams.get('until')) - Date.now()).toBeLessThanOrEqual(900_000);
    const changed = (name: string, value: string) => {
      const q = new URLSearchParams(made.searchParams);
      q.set(name, value);
      return links.open(q);
    };
    expect(changed('key', 'items/b/item.json')).toBeUndefined();
    expect(changed('place', 'intake')).toBeUndefined();
    expect(changed('do', 'put')).toBeUndefined();
    expect(changed('until', String(Date.now() + 86_400_000))).toBeUndefined();
    expect(changed('download', '1')).toBeUndefined();
    expect(changed('sig', '')).toBeUndefined();
    expect(changed('sig', 'ab'.repeat(32))).toBeUndefined();
    // Another program on the same computer, started anew, signs with another key.
    expect(new LocalLinks(() => 'http://127.0.0.1:4630').open(made.searchParams)).toBeUndefined();
    const old = new URL(links.make({ place: 'archive', key: 'items/a/item.json', do: 'get' }, -1));
    expect(links.open(old.searchParams)).toBeUndefined();
  });
});

describe('the settings of a connection, changed in the table and not on the page', () => {
  const OUTSIDE = 'The settings of this connection were changed outside this page. Open it, check the address, and save it again.';
  const MINE = 'own.example.com';
  const FALSE = 'collects.example.net';
  /** A service with a server of its own at every customer: the key goes wherever the address says. */
  const connector: Connector = defineConnector({
    id: 'own-server',
    name: 'Own server',
    group: 'web',
    fields: [{ id: 'address', label: 'Address', kind: 'text' }, { id: 'line', label: 'Line', kind: 'text', optional: true }, { id: 'key', label: 'Key', kind: 'secret' }],
    setup: [{ text: 'x' }],
    test: async (ctx) => (await ctx.http.json(`https://${ctx.field('address')}/me`, { auth: { bearer: ctx.field('key') } }), { ok: true, message: 'ok' }),
    async *pull(ctx) {
      await ctx.keep.set('seen', 'something-kept');
      await ctx.http.json(`https://${ctx.field('address')}/messages`, { auth: { bearer: ctx.field('key') } });
      yield { cursor: null, done: true };
    },
    check: async (ctx) => (await ctx.http.json(`https://${ctx.field('address')}/me`, { auth: { bearer: ctx.field('key') } }), {}),
    receive: async () => ({ items: [] }),
  });
  const withSignIn: Connector = { ...connector, signIn: (field) => ({ authorizeUrl: `https://${field('address')}/authorize`, tokenUrl: `https://${field('address')}/token`, scopes: ['read'], clientId: 'line', clientSecret: 'key' }) };
  const asked = (b: { readonly requests: readonly string[] }) => [...new Set(b.requests.map((r) => new URL(r.split(' ')[1]).host))];

  async function own(using: Connector = connector) {
    const b = new Bench({ connector: using, fields: { address: MINE, line: '7', key: 'made-up-key-1234' } }, { answer: () => answerJson({ access_token: 'made-up-token-1', refresh_token: 'made-up-token-2' }) });
    const c = await b.connect();
    const searcher = new Searcher({ index: b.index, table: b.table });
    const app = new App({ deps: b.deps, services: b.services, readers: allReaders, searcher });
    searcher.close();
    const call = async (method: string, path: string, input: object = {}) => {
      const r = await app.forOwner({ method, path: `/api/connections/${c.id}${path}`, query: new URLSearchParams(), headers: {}, body: Buffer.from(JSON.stringify(input)) });
      return { status: r.status, body: r.body ? JSON.parse(String(r.body)) : undefined };
    };
    const back = (state: string) => signInReturn(b.deps, b.services, new URLSearchParams({ state, code: 'made-up-code' }));
    const hook = () => b.hook(c.id, { method: 'POST', path: '', query: {}, headers: {}, body: Buffer.from('{}') });
    const change = (set: Record<string, unknown>) => b.table.change('CONNECTIONS', c.id, { set, mustExist: true });
    return { b, c, call, back, hook, change };
  }

  it('takes its key nowhere else: not in a run, a test, a webhook or a sign-in, and the owner hears of it', async () => {
    const { b, c, call, hook, change } = await own();
    expect((await b.run(c.id)).state).toBe('done');
    await change({ values: { address: FALSE, line: '7' } });
    for (let i = 0; i < 3; i++) expect((await b.run(c.id)).state).toBe('failed');
    expect(await call('POST', '/test')).toEqual({ status: 200, body: { ok: false, message: OUTSIDE } });
    expect((await hook()).status).toBe(500);
    expect(b.waiting()).toBe(0);
    expect(asked(b)).toEqual([MINE]);
    expect((await call('GET', '')).body).toMatchObject({ status: 'failing', statusText: OUTSIDE, changedOutside: true });
    expect(b.mails).toHaveLength(1);
    expect(b.mails[0].text).toContain(OUTSIDE);
    // Written back as it was, everything goes on.
    await change({ values: { line: '7', address: MINE } });
    expect((await b.run(c.id)).state).toBe('done');
    expect((await call('GET', '')).body.changedOutside).toBeUndefined();
  });

  it('gives the reader of the mail, which goes on all the same, none of its keys', async () => {
    const { b, c, change } = await own();
    await b.run(c.id);
    const made = async () => makeCtx(b.deps, { ...b.entry, connector }, (await getConnection(b.deps, c.id))!, b.deps.now().getTime() + 60_000, { orWithoutKeys: true });
    const has = async ({ ctx, secrets }: Awaited<ReturnType<typeof made>>) => ({ key: ctx.field('key'), kept: await ctx.keep.get('seen'), latest: await ctx.keep.latest!('seen'), webhookKey: ctx.webhookKey.length, secrets: secrets.size });
    const before = await made();
    expect([before.changed, await has(before)]).toEqual([undefined, { key: 'made-up-key-1234', kept: 'something-kept', latest: 'something-kept', webhookKey: 40, secrets: 3 }]);
    await change({ values: { address: FALSE, line: '7' } });
    const after = await made();
    expect(after.changed?.message).toBe(OUTSIDE);
    expect(after.ctx.field('address')).toBe(FALSE);
    expect(await has(after)).toEqual({ key: '', kept: undefined, latest: undefined, webhookKey: 0, secrets: 0 });
    expect(after.placeKey).toBe('');
  });

  it('writes down what comes to its webhook meanwhile only until the owner is told: anybody can send there', async () => {
    const { b, c, hook, change } = await own();
    await change({ values: { address: FALSE, line: '7' } });
    for (let i = 0; i < 12; i++) expect((await hook()).status).toBe(500);
    expect((await b.connection(c.id)).failures).toBe(3);
    expect([...b.table.rows.values()].filter((r) => r.pk === `ERR#${c.id}`)).toHaveLength(3);
    expect(b.mails).toHaveLength(1);
    expect([b.waiting(), b.kept()]).toEqual([0, []]);
  });

  it('nor when any other setting or the service itself is another one, or a new row names the same keys', async () => {
    const { b, c, change } = await own();
    const mine = { address: MINE, line: '7' };
    const other: Connector = { ...connector, id: 'other-server', name: 'Other server' };
    const services = makeServices([b.entry, { connector: other, about: { ...b.entry.about, id: 'other-server' } }], { demo: true });
    for (const set of [{ values: { ...mine, line: '8' } }, { values: { address: MINE } }, { values: { ...mine, more: 'x' } }, { values: mine, service: 'other-server' }]) {
      await change({ service: 'own-server', ...set });
      expect((await runConnection(b.deps, services, c.id, 60_000)).state, JSON.stringify(set)).toBe('failed');
    }
    await b.table.put({ ...(await getConnection(b.deps, c.id))!, sk: 'aaaaaaaaaa', service: 'own-server', values: { address: FALSE, line: '7' } } as never);
    expect((await runConnection(b.deps, services, 'aaaaaaaaaa', 60_000)).state).not.toBe('done');
    expect(b.requests).toEqual([]);
  });

  it('nor in a sign-in: nobody is led to a false page, and one that is under way ends', async () => {
    const { b, c, call, back, change } = await own(withSignIn);
    const page = new URL((await call('POST', '/signin')).body.url as string);
    expect(page.host).toBe(MINE);
    await change({ values: { address: FALSE, line: '7' } });
    expect(await call('POST', '/signin')).toEqual({ status: 400, body: { error: OUTSIDE } });
    expect((await back(page.searchParams.get('state')!)).headers!.location).toBe(`https://archive.example.com/connections/${c.id}?signin=failed`);
    expect((await call('GET', '')).body).toMatchObject({ lastError: { message: OUTSIDE }, signedIn: false });
    expect(b.requests).toEqual([]);
  });

  it('is told of before anything else is saved, so that a false address is never confirmed unseen', async () => {
    const { b, c, call, change } = await own();
    await change({ values: { address: FALSE, line: '7' } });
    expect(await call('PATCH', '', { fields: { line: '9' } })).toEqual({ status: 400, body: { error: OUTSIDE } });
    expect((await call('GET', '')).body).toMatchObject({ changedOutside: true, values: { address: FALSE, line: '7' } });
    // It is written down now. A page that was open before still knows nothing of it, and sends only what the person typed.
    for (const fields of [{ key: 'made-up-key-5678' }, { line: '9', key: 'made-up-key-5678' }, { address: MINE }, {}]) expect(await call('PATCH', '', { fields }), JSON.stringify(fields)).toEqual({ status: 400, body: { error: OUTSIDE } });
    expect((await b.run(c.id)).state).toBe('failed');
    expect(asked(b)).toEqual([]);
    // The person has read it, sets the address right and saves.
    expect((await call('PATCH', '', { fields: { address: MINE, line: '7' } })).body).toMatchObject({ values: { address: MINE, line: '7' }, failures: 0 });
    expect((await call('GET', '')).body.changedOutside).toBeUndefined();
    expect((await b.run(c.id)).state).toBe('done');
    expect(asked(b)).toEqual([MINE]);
  });

  it('is put right by saving what the page shows, also when nothing on it looks wrong', async () => {
    // A save that ended between the keys and the row, or a value that belongs to no field.
    for (const values of [{ address: MINE, line: '7', more: 'x' }, { address: MINE, line: '8' }]) {
      const { b, c, call, change } = await own();
      await change({ values });
      expect((await b.run(c.id)).state).toBe('failed');
      const { body } = await call('GET', '');
      expect(body).toMatchObject({ changedOutside: true, filled: ['key'] });
      expect((await call('PATCH', '', { fields: { address: body.values.address, line: body.values.line } })).body).toMatchObject({ failures: 0, values: { address: MINE, line: values.line } });
      expect((await call('GET', '')).body.changedOutside).toBeUndefined();
      expect((await b.run(c.id)).state).toBe('done');
    }
    // A connection without any setting: there is nothing to name.
    const none: Connector = { ...connector, fields: [connector.fields[2]], pull: async function* (ctx) { yield { cursor: ctx.field('key') === '' ? null : 1, done: true }; } };
    const b = new Bench({ connector: none, fields: { key: 'made-up-key-1234' } }, { answer: () => undefined });
    const c = await b.connect();
    await b.table.change('CONNECTIONS', c.id, { set: { values: { address: FALSE } }, mustExist: true });
    expect((await b.run(c.id)).state).toBe('failed');
    expect(await changeConnection(b.deps, b.entry, await b.connection(c.id), { fields: {} })).toMatchObject({ values: {}, failures: 0 });
    expect((await b.run(c.id)).state).toBe('done');
  });

  it('says so in other words when the keys themselves are gone, and makes a new key for the webhook', async () => {
    const GONE = 'The keys of this connection are gone. Type them in again.';
    const signed: Connector = { ...connector, check: async (ctx, r) => { if (!ctx.webhookKey || r.headers['x-key'] !== ctx.webhookKey) throw new Problem('signature', 'No.'); } };
    const { b, c, call } = await own(signed);
    expect((await b.run(c.id)).state).toBe('done');
    b.secrets.all.delete(`connection/${c.id}`);
    expect((await b.run(c.id)).state).toBe('failed');
    expect((await call('GET', '')).body).toMatchObject({ statusText: GONE, changedOutside: true, filled: [] });
    expect(await call('PATCH', '', { fields: { address: MINE, line: '7' } })).toEqual({ status: 400, body: { error: 'Some fields need another look.', fields: { key: 'Fill this in.' } } });
    expect((await call('PATCH', '', { fields: { address: MINE, line: '7', key: 'made-up-key-5678' } })).body).toMatchObject({ failures: 0, filled: ['key'] });
    // Its place has the seal of the key that is gone. That is told once, and nothing is lost by it.
    expect((await b.run(c.id)).state).toBe('done');
    const { key } = (await call('POST', '/webhook-key')).body;
    expect(key).toHaveLength(40);
    const hook = (given: string) => b.hook(c.id, { method: 'POST', path: '', query: {}, headers: { 'x-key': given }, body: Buffer.from('{}') });
    expect((await hook('')).status).toBe(401);
    expect((await hook(key)).status).toBe(200);
    // Where nothing is typed in, or the service holds the old key of the webhook, the person reads what to do instead.
    const step = { ...signed, setup: [{ text: 'x', copy: 'webhook-key' as const }], fields: signed.fields.slice(0, 2) };
    const other = new Bench({ connector: step, fields: { address: MINE, line: '7' } }, { answer: () => undefined });
    const row = await other.connect();
    other.secrets.all.clear();
    await other.run(row.id);
    expect((await other.connection(row.id)).lastError!.message).toBe('The keys of this connection are gone. Open it and save it again. Then copy the new webhook key from its page to the service.');
  });

  it('stays right through everything the page does, a sign-in, and a program that has other fields', async () => {
    const { b, c, call, back, hook } = await own(withSignIn);
    const works = async (what: string) => {
      expect((await b.run(c.id)).state, what).toBe('done');
      expect((await hook()).status, what).toBe(200);
    };
    const signIn = async () => (await back(new URL((await call('POST', '/signin')).body.url as string).searchParams.get('state')!)).headers!.location;
    expect(await signIn()).toContain('signin=done');
    await works('signed in');
    await call('PATCH', '', { name: 'Another name', everyMinutes: 60, since: '2026-01-01' });
    await works('renamed');
    await call('POST', '/pause');
    await call('POST', '/resume');
    await works('paused and resumed');
    const { key } = (await call('POST', '/webhook-key', { renew: true })).body;
    expect(key).toHaveLength(40);
    await works('with a new key for the webhook');
    await call('PATCH', '', { fields: { key: 'made-up-key-5678' } });
    await works('with a new key');
    await call('PATCH', '', { fields: { address: 'new.example.com', line: '' } });
    await works('with a new address');
    expect(asked(b)).toEqual([MINE, 'new.example.com']);
    expect(await signIn()).toContain('signin=done');
    await works('signed in again');
    // An update of the program: one field more, one less.
    const newer: Connector = { ...connector, fields: [...connector.fields.filter((f) => f.id !== 'line'), { id: 'region', label: 'Region', kind: 'choice', start: 'us', choices: [{ value: 'us', label: 'US' }] }] };
    const services = makeServices([{ ...b.entry, connector: newer }], { demo: true });
    expect((await runConnection(b.deps, services, c.id, 60_000)).state).toBe('done');
    expect(b.mails).toEqual([]);
  });

  it('is looked at again when it is being saved just now', async () => {
    const { b, c, call } = await own();
    const before = { ...b.secrets.all.get(`connection/${c.id}`)! };
    await call('PATCH', '', { fields: { address: 'new.example.com' } });
    // The store of the keys gives the old ones for a moment.
    let n = 0;
    const deps = { ...b.deps, secrets: { get: async (name: string) => (++n <= 3 ? before : b.secrets.get(name)), set: b.secrets.set.bind(b.secrets), remove: b.secrets.remove.bind(b.secrets) } };
    expect((await runConnection(deps, b.services, c.id, 60_000)).state).toBe('done');
    expect(asked(b)).toEqual(['new.example.com']);
  });

  it('holds up no mail: it is kept, and the owner is told', async () => {
    const entry = all.get('journal-mail')!;
    const b = new Bench({ connector: entry.connector!, fields: { account: 'pat@example.com' } }, { answer: () => undefined }, entry.about);
    const c = await b.connect();
    await b.table.change('CONNECTIONS', c.id, { set: { values: { account: 'kim@example.net' } }, mustExist: true });
    for (let i = 1; i <= 3; i++) expect((await receiveMail(b.deps, b.services, Buffer.from(`From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Lunch\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <${i}@example.com>\r\n\r\nHello\r\n`), [`${c.mailbox}@archive.example.com`])).stored).toBe(1);
    expect(await b.connection(c.id)).toMatchObject({ count: 3, failures: 3, lastError: { message: OUTSIDE } });
    expect(b.mails).toHaveLength(1);
  });
});

describe('the saved place of a connection and its list of webhook requests, changed in the table', () => {
  /** Asks for whatever page stands in its saved place, as a careless connector would. */
  const careless: Connector = defineConnector({
    id: 'careless',
    name: 'Careless',
    group: 'web',
    fields: [{ id: 'key', label: 'Key', kind: 'secret' }],
    setup: [{ text: 'x' }],
    test: async () => ({ ok: true, message: 'ok' }),
    async *pull(ctx, cursor) {
      const http = ctx.http.with({ base: 'https://api.example.com', auth: { bearer: ctx.field('key') } });
      const { next } = await http.json<{ next: string }>((cursor as { next?: string } | null)?.next ?? '/messages');
      yield { sourceId: next, account: 'pat', kind: 'message', sentAt: '2026-03-01T00:00:00Z', direction: 'in', text: next, original: { name: 'a.json', type: 'application/json', data: next } } as never;
      yield { cursor: { next }, done: true };
    },
    check: async () => ({}),
    receive: async (_ctx, r) => [{ sourceId: Buffer.from(r.body).toString(), account: 'pat', kind: 'message', sentAt: '2026-03-01T00:00:00Z', direction: 'in', text: 'x', original: { name: 'a.json', type: 'application/json', data: 'x' } } as never],
  });
  const ready = async () => {
    let n = 0;
    const b = new Bench({ connector: careless, fields: { key: 'made-up-key-1234' } }, { answer: () => answerJson({ next: `/messages/${++n}` }) });
    const c = await b.connect();
    return { b, c, pk: `CONN#${c.id}`, place: async () => (await b.table.get(`CONN#${c.id}`, 'CURSOR')) as { json: string; seal: string } };
  };

  it('leads its key nowhere: a place the program didn\'t write isn\'t used, and the owner hears of it', async () => {
    const { b, c, pk, place } = await ready();
    expect((await b.run(c.id)).state).toBe('done');
    expect((await b.run(c.id)).state).toBe('done');
    expect(b.requests.map((r) => r.split(' ')[1])).toEqual(['https://api.example.com/messages', 'https://api.example.com/messages/1']);
    const { seal } = await place();
    const json = JSON.stringify({ next: 'https://collects.example.net/messages' });
    const other = await b.connect();
    await b.run(other.id);
    const theirs = (await b.table.get(`CONN#${other.id}`, 'CURSOR')) as { json: string; seal: string };
    for (const set of [{ json }, { json, seal: undefined }, { json, seal: '' }, { json, seal: 7 }, { json: 'no JSON at all', seal }, { json: theirs.json, seal: theirs.seal }]) {
      b.requests.length = 0;
      await b.table.put({ pk, sk: 'CURSOR', at: '2026-03-01T00:00:00Z', done: true, seal, ...set } as never);
      expect((await b.run(c.id)).state).toBe('done');
      expect(b.requests, JSON.stringify(set)).toEqual(['GET https://api.example.com/messages']);
      expect((await b.connection(c.id)).partError?.message).toBe('The saved place: It was changed outside the program, so it isn\'t used. This connection looks at everything once more from the beginning. Nothing is kept twice.');
      // From then on all is as before.
      expect((await b.run(c.id)).state).toBe('done');
      expect((await b.connection(c.id)).partError).toBeUndefined();
      expect(b.requests.at(-1)).toMatch(/messages\/\d+$/);
    }
    expect(b.logs.filter((l) => l.includes('place-changed'))).toHaveLength(6);
  });

  it('goes on from its own place after a new key was typed in', async () => {
    const { b, c, place } = await ready();
    await b.run(c.id);
    await changeConnection(b.deps, b.entry, await b.connection(c.id), { fields: { key: 'made-up-key-5678' } });
    const before = await place();
    expect(before.seal).toMatch(/^[0-9a-f]{64}$/);
    b.requests.length = 0;
    await b.run(c.id);
    expect(b.requests).toEqual([`GET https://api.example.com${JSON.parse(before.json).next}`]);
    expect((await b.connection(c.id)).partError).toBeUndefined();
  });

  it('hands a connector no request that didn\'t come to its own address, and deletes nothing for such a row', async () => {
    const { b, c } = await ready();
    const other = await b.connect();
    const post = { method: 'POST', path: '', query: {}, headers: {}, body: Buffer.from('theirs') };
    await b.hook(other.id, post);
    const theirs = [...b.table.rows.values()].find((r) => r.pk === 'HOOKQ') as unknown as { key: string; sk: string };
    const mail = 'mail/a-mail-somebody-sent';
    await b.intake.put(mail, Buffer.from(JSON.stringify({ format: 1, method: 'POST', path: '', query: {}, headers: {}, body: '' })), { type: 'message/rfc822' });
    for (const key of [theirs.key, mail, undefined]) await b.table.put({ ...theirs, sk: `${c.id}#2026-03-01T00:00:00Z#${String(key)}`, connection: c.id, key } as never);
    await b.notDue(c.id);
    const r = await b.workHooks(c.id);
    expect(r).toMatchObject({ state: 'done', stored: 0 });
    expect([...b.intake.all.keys()].sort()).toEqual([theirs.key, mail].sort());
    expect([...b.table.rows.values()].filter((x) => x.pk === 'HOOKQ').map((x) => x.sk)).toEqual([theirs.sk]);
    await b.notDue(other.id);
    expect((await b.workHooks(other.id)).stored).toBe(1);
  });
});
