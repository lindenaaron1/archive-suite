import { generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { jwtClaims } from '../../core/oauth.js';
import { answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

interface Mail {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: string;
  mail: string[];
}
type Change = { messagesAdded: [{ message: object }] } | { messagesDeleted: [{ message: object }] } | { labelsRemoved: [{ message: object; labelIds: string[] }] };

/**
 * A made-up Google: the token address and the Gmail API of two mailboxes. Every page holds two entries, so that the
 * small world has several pages; with `real` a page holds as many as were asked for, as at Google.
 */
class Google implements World {
  now = new Date(0);
  boxes: Record<string, Mail[]> = { 'pat@example.com': fixtureJson<Mail[]>(import.meta.dirname, 'mails.json'), 'kim@example.com': [] };
  history: Array<{ id: number; box: string } & Change> = [];
  /** The oldest place in the history Google still knows. */
  oldest = 0;
  refused = new Set<string>();
  real = false;
  private n = 100;

  change(box: string, c: Change): void {
    this.history.push({ id: ++this.n, box, ...c });
  }
  add(box: string, labelIds = ['INBOX']): Mail {
    const id = `19b00000000000${this.n}`;
    const m: Mail = { id, threadId: id, labelIds, internalDate: String(this.now.getTime()), mail: ['From: sam@example.org', `To: ${box}`, 'Subject: Something new', `Date: ${this.now.toUTCString()}`, `Message-ID: <${id}@example.org>`, '', 'A new mail.'] };
    this.boxes[box].unshift(m);
    this.change(box, { messagesAdded: [{ message: { id, threadId: id, labelIds } }] });
    return m;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'oauth2.googleapis.com/token') {
      const claims = jwtClaims(r.form.assertion) as { sub: string; scope: string; iss: string };
      if (this.refused.has(claims.sub)) return answerJson({ error: 'unauthorized_client', error_description: 'Client is unauthorized' }, 401);
      expect(claims).toMatchObject({ scope: 'https://www.googleapis.com/auth/gmail.readonly', iss: 'archive@example.iam.gserviceaccount.com' });
      return answerJson({ access_token: `token of ${claims.sub}`, expires_in: 3599, token_type: 'Bearer' });
    }
    const m = /^\/gmail\/v1\/users\/([^/]+)\/(profile|messages|history)(?:\/(.+))?$/.exec(r.path);
    if (r.url.host !== 'gmail.googleapis.com' || !m || r.method !== 'GET') return undefined;
    const box = decodeURIComponent(m[1]);
    if (r.headers.authorization !== `Bearer token of ${box}`) return answerJson({ error: { code: 401 } }, 401);
    const mails = this.boxes[box];
    if (m[2] === 'profile') return answerJson({ emailAddress: box, messagesTotal: mails.length, historyId: String(this.n) });
    if (m[2] === 'messages' && m[3]) {
      const one = mails.find((x) => x.id === m[3]);
      if (!one) return answerJson({ error: { code: 404, errors: [{ reason: 'notFound' }] } }, 404);
      const { mail, ...rest } = one;
      return answerJson({ ...rest, raw: Buffer.from(mail.join('\r\n')).toString('base64url') });
    }
    const start = Number(r.query.pageToken ?? 0);
    const size = this.real ? Math.min(Number(r.query.maxResults ?? 100), 500) : 2;
    const next = (all: number) => (start + size < all ? { nextPageToken: String(start + size) } : {});
    if (m[2] === 'messages') {
      const after = Number(/after:(\d+)/.exec(r.query.q)?.[1] ?? 0) * 1000;
      const list = mails.filter((x) => Number(x.internalDate) >= after && !(r.query.q.includes('-in:spam') && x.labelIds.includes('SPAM')) && !(r.query.q.includes('-in:drafts') && x.labelIds.includes('DRAFT')));
      return answerJson({ messages: list.slice(start, start + size).map(({ id, threadId }) => ({ id, threadId })), ...next(list.length), resultSizeEstimate: list.length });
    }
    const from = Number(r.query.startHistoryId);
    if (from < this.oldest) return answerJson({ error: { code: 404, errors: [{ reason: 'notFound' }] } }, 404);
    const list = this.history.filter((h) => h.box === box && h.id > from);
    return answerJson({ ...(list.length ? { history: list.slice(start, start + size).map(({ box: _b, ...h }) => h) } : {}), ...next(list.length), historyId: String(this.n) });
  }
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const first = ['19a0000000000001', '19a0000000000002', '19a0000000000003', '19a0000000000004', '19a0000000000007'];
const spec: ConnectorSpec<Google> = {
  connector,
  fields: {
    key: JSON.stringify({ type: 'service_account', client_email: 'archive@example.iam.gserviceaccount.com', client_id: '123456789', private_key_id: 'made-up', private_key: privateKey }),
    mailboxes: 'pat@example.com\nKim@example.com',
  },
  world: () => new Google(),
  items: first,
  addNew: (w) => w.add('kim@example.com').id,
  edit: { none: 'An e-mail never changes.' },
  remove: (w) => {
    const [gone] = w.boxes['pat@example.com'].splice(0, 1);
    w.change('pat@example.com', { messagesDeleted: [{ message: { id: gone.id, threadId: gone.threadId } }] });
    return gone.id;
  },
  attachment: { item: '19a0000000000003', name: 'prices.csv', data: 'item,price\npen,1\n' },
  real: () => {
    const world = new Google();
    world.real = true;
    world.now = new Date('2026-03-01T08:00:00Z');
    for (let i = 0; i < 230; i++) world.add('pat@example.com');
    return { world, items: first.length + 230 };
  },
  refused: answerJson({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400),
  limit: (s) => answerJson({ error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } }, 403, { 'retry-after': String(s) }),
  look: (items) => {
    expect(items.get('19a0000000000001')).toMatchObject({ direction: 'in', title: 'Lunch on Friday', sentAt: '2026-03-02T10:00:00.000Z', text: 'Shall we meet at noon?', conversation: { id: '19a0000000000001' }, account: 'pat@example.com' });
    expect(items.get('19a0000000000002')).toMatchObject({ direction: 'out' });
    expect(items.get('19a0000000000003')).toMatchObject({ direction: 'internal', sender: { name: 'Kim Example', address: 'kim@example.com' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (fields = spec.fields) => {
  const b = new Bench(spec, new Google());
  const k = await b.connect(fields);
  return { b, k };
};
const ids = (b: Bench<Google>) => b.items().map((i) => i.sourceId).sort();

it('compares the whole list again when Google has forgotten the history', async () => {
  const { b, k } = await begin();
  await b.runToEnd(k.id);
  b.pass(20 * 86_400_000);
  const fresh = b.world.add('pat@example.com').id;
  b.world.oldest = 1000;
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first, fresh].sort());
  expect(b.requests.filter((r) => r.includes('format=raw')), 'known mail is not fetched again').toHaveLength(1);
});

it('copies spam only when asked, and a mail that turns out to be none', async () => {
  const spam = await begin({ ...spec.fields, spam: 'yes' });
  await spam.b.runToEnd(spam.k.id);
  expect(ids(spam.b)).toEqual([...first, '19a0000000000005'].sort());

  const { b, k } = await begin();
  await b.runToEnd(k.id);
  b.pass(600_000);
  const mail = b.world.boxes['pat@example.com'].find((m) => m.id === '19a0000000000005')!;
  mail.labelIds = ['INBOX'];
  b.world.change('pat@example.com', { labelsRemoved: [{ message: { id: mail.id, threadId: mail.threadId }, labelIds: ['SPAM'] }] });
  await b.runToEnd(k.id);
  expect(ids(b)).toContain(mail.id);
});

it('passes over drafts, also in the history, and notes no deletion of them', async () => {
  const { b, k } = await begin();
  await b.runToEnd(k.id);
  b.pass(600_000);
  const draft = b.world.add('pat@example.com', ['DRAFT']);
  await b.runToEnd(k.id);
  b.world.change('pat@example.com', { messagesDeleted: [{ message: { id: draft.id, threadId: draft.threadId } }] });
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first].sort());
});

it('copies the other mailboxes when one is refused, and names the one', async () => {
  const { b, k } = await begin();
  b.world.refused.add('pat@example.com');
  const fresh = b.world.add('kim@example.com').id;
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/^pat@example\.com: .*steps 5 and 6/), found: ['kim@example.com: 1 e-mails'] });
  const r = await b.runToEnd(k.id);
  expect(r.stored).toBe(1);
  expect(ids(b)).toEqual([fresh]);
  // Copied, but one part has a problem: no failure, no longer waits, and the part is named.
  const after = await b.connection(k.id);
  expect(after.partError).toMatchObject({ kind: 'key', part: 'pat@example.com', message: expect.stringMatching(/^pat@example\.com: .*steps 5 and 6/) });
  expect(after.lastError).toBeUndefined();
  expect(after.failures ?? 0).toBe(0);
  expect(Date.parse(after.nextRunAt) - b.deps.now().getTime()).toBeLessThanOrEqual(15 * 60_000);
  // When Google lets the key in again, the mailbox is copied and the note goes away.
  b.world.refused.delete('pat@example.com');
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  expect(ids(b).length).toBeGreaterThan(1);
});

it('fails as a whole when every mailbox is refused', async () => {
  const { b, k } = await begin();
  b.world.refused.add('pat@example.com');
  b.world.refused.add('kim@example.com');
  expect((await b.run(k.id)).state).toBe('failed');
  const after = await b.connection(k.id);
  expect(after.lastError).toMatchObject({ kind: 'key', message: expect.stringContaining('pat@example.com') });
  expect(after.partError).toBeUndefined();
});

it('ends a look in time when the limit of a mailbox would make it wait longer, and goes on at the next', async () => {
  const { b, k } = await begin();
  b.world.real = true;
  for (let i = 0; i < 200; i++) b.world.boxes['pat@example.com'].push({ ...b.world.boxes['pat@example.com'][0], id: `19c0000000000${1000 + i}` });
  const start = b.deps.now().getTime();
  // After the first 95 e-mails the mailbox has to rest for most of a minute, and the look has less than that left.
  const first = await b.run(k.id, 55_000);
  expect(first.state).toBe('more');
  expect(first.stored).toBeGreaterThan(50);
  expect(b.deps.now().getTime() - start).toBeLessThanOrEqual(55_000);
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(205);
});

it('stays under the limit of a mailbox', async () => {
  const { b, k } = await begin();
  for (let i = 0; i < 200; i++) b.world.boxes['pat@example.com'].push({ ...b.world.boxes['pat@example.com'][0], id: `19c0000000000${1000 + i}` });
  const start = b.deps.now().getTime();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(205);
  expect(b.deps.now().getTime() - start).toBeGreaterThan(120_000);
});
