import { expect, it } from 'vitest';
import { addConnection, readCursor, saveCursor } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { appValues, graphError, microsoft, pageOf, realSize } from '../_shared/microsoft.test-help.js';
import connector from './index.js';

interface Mail {
  id: string;
  parentFolderId: string;
  receivedDateTime: string;
  isDraft: boolean;
  conversationId: string;
  mail: string[];
}
type Change = { n: number; box: string; folder: string; id: string; removed?: boolean };

/** A made-up Microsoft 365 with two mailboxes. A list of changes has two entries a page. */
class Outlook implements World {
  now = new Date(0);
  boxes: Record<string, Mail[]> = { 'user-pat': fixtureJson<Mail[]>(import.meta.dirname, 'mails.json'), 'user-kim': [] };
  folders = ['inbox-id', 'sent-id', 'drafts-id', 'junk-id'];
  changes: Change[] = [];
  /** Places before this one are forgotten. */
  oldest = 0;
  noMailbox = new Set<string>();
  extra: object[] = [];
  /** Pages as large as at Microsoft. */
  real = false;
  /** Mails that Microsoft can't give at the moment, and mails it says are very large. */
  broken = new Set<string>();
  huge = new Set<string>();
  kim = 'kim@example.com';
  /** Microsoft ends a list of changes that is asked for by time after so many mails, as if there were no more. */
  filtered = 5000;
  /** Mailboxes without room: their list of folder changes is refused. "all": the changes of mails too. */
  full = new Map<string, 'folders' | 'all'>();
  private n = 100;

  add(box = 'user-kim', folder = 'inbox-id', more: Partial<Mail> = {}): Mail {
    const id = `AAkALg-${++this.n}`;
    const m: Mail = { id, parentFolderId: folder, receivedDateTime: this.now.toISOString(), isDraft: false, conversationId: id, mail: ['From: sam@example.org', 'To: kim@example.com', 'Subject: Something new', `Date: ${this.now.toUTCString()}`, `Message-ID: <${id}@example.org>`, '', 'A new mail.'], ...more };
    this.boxes[box].unshift(m);
    this.changes.push({ n: this.n, box, folder, id });
    return m;
  }
  touch(box: string, id: string): void {
    this.changes.push({ n: ++this.n, box, folder: this.boxes[box].find((m) => m.id === id)!.parentFolderId, id });
  }
  move(box: string, id: string, to?: string): void {
    const m = this.boxes[box].find((x) => x.id === id)!;
    this.changes.push({ n: ++this.n, box, folder: m.parentFolderId, id, removed: true });
    if (to) {
      m.parentFolderId = to;
      this.touch(box, id);
    } else this.boxes[box] = this.boxes[box].filter((x) => x !== m);
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = microsoft(r, [{ id: 'user-pat', displayName: 'Pat Example', mail: 'pat@example.com', userPrincipalName: 'pat@example.com' }, { id: 'user-kim', displayName: 'Kim Example', mail: null, userPrincipalName: this.kim }, ...this.extra], this.real);
    if (own) return own;
    expect(r.headers.prefer).toContain('IdType="ImmutableId"');
    const m = /^\/v1\.0\/users\/([^/]+)\/(.+)$/.exec(r.path);
    if (!m) return undefined;
    const [, box, rest] = m;
    if (this.noMailbox.has(box)) return graphError(404, 'MailboxNotEnabledForRESTAPI');
    const mails = this.boxes[box];
    if (rest === 'mailFolders/junkemail') return answerJson({ id: 'junk-id' });
    if (rest === 'mailFolders/inbox') return answerJson({ id: 'inbox-id', totalItemCount: mails.filter((x) => x.parentFolderId === 'inbox-id').length });
    if (this.full.has(box) && (rest === 'mailFolders/delta' || (this.full.get(box) === 'all' && rest.endsWith('/delta')))) return graphError(403, 'ErrorQuotaExceeded');
    if (rest === 'mailFolders') return pageOf(r, [...this.folders.filter((id) => !id.startsWith('sub-')).map((id) => ({ id, childFolderCount: id === 'inbox-id' ? this.folders.filter((f) => f.startsWith('sub-')).length : 0 })), { '@odata.type': '#microsoft.graph.mailSearchFolder', id: 'search-id', childFolderCount: 0 }], 3);
    if (rest === 'mailFolders/inbox-id/childFolders') return pageOf(r, this.folders.filter((id) => id.startsWith('sub-')).map((id) => ({ id, childFolderCount: 0 })), 3);
    if (rest === 'mailFolders/delta') return pageOf(r, this.folders.map((id) => ({ id, displayName: id })), 3);
    const shown = ({ mail: _m, ...x }: Mail) => ({ '@odata.etag': 'W/"1"', ...x });
    const d = /^mailFolders\/([^/]+)\/messages\/delta$/.exec(rest);
    if (d) {
      const token = r.query.$deltatoken ?? r.query.$skiptoken;
      if (!token) expect(r.query.$select).toContain('receivedDateTime');
      const [kind, since, from, until] = (token ?? `list_0_0_${this.n}`).split('_');
      if (kind === 'changes' && Number(since) < this.oldest) return graphError(410, 'SyncStateNotFound');
      const all = kind === 'list'
        ? mails.filter((x) => x.parentFolderId === d[1] && (!r.query.$filter || x.receivedDateTime >= r.query.$filter.slice(20))).map(shown)
        : this.changes.filter((c) => c.box === box && c.folder === d[1] && c.n > Number(since) && c.n <= (Number(until) || this.n)).map((c) => (c.removed ? { id: c.id, '@removed': { reason: 'deleted' } } : shown(mails.find((x) => x.id === c.id)!)));
      if (r.query.$filter) all.splice(this.filtered);
      const to = r.query.$filter ? all.length : Number(from) + (this.real ? realSize(r, 10, 1000) : 2);
      const link = (name: string, v: string) => ({ [`@odata.${name}`]: `https://graph.microsoft.com/v1.0/users('${box}')/mailFolders('${d[1]}')/messages/delta?${name === 'nextLink' ? '$skiptoken' : '$deltatoken'}=${v}` });
      return answerJson({ value: all.slice(Number(from), to), ...(to < all.length ? link('nextLink', `${kind}_${since}_${to}_${Number(until) || this.n}`) : link('deltaLink', `changes_${Number(until) || this.n}_0_0`)) });
    }
    if (rest === 'messages') {
      const from = /receivedDateTime ge (\S+)/.exec(r.query.$filter)![1];
      return pageOf(r, mails.filter((x) => x.receivedDateTime >= from).sort((a, b) => (a.receivedDateTime < b.receivedDateTime ? -1 : 1)).map(shown), this.real ? realSize(r, 10, 1000) : 2);
    }
    const one = /^messages\/([^/]+)(\/\$value)?$/.exec(rest);
    const found = mails.find((x) => x.id === decodeURIComponent(one?.[1] ?? ''));
    if (!one) return undefined;
    if (!found) return graphError(404, 'ErrorItemNotFound');
    if (!one[2]) return answerJson(r.query.$select.includes('subject') ? { id: found.id, subject: 'Many pictures', from: { emailAddress: { name: 'Sam', address: 'Sam@example.org' } }, toRecipients: [{ emailAddress: { address: 'pat@example.com' } }], body: { contentType: 'html', content: '<p>See the pictures</p>' } } : shown(found));
    if (this.broken.has(found.id)) return graphError(500, 'ErrorInternalServerError');
    const file = answerFile(found.mail.join('\r\n'), 'text/plain');
    return this.huge.has(found.id) ? { ...file, headers: { ...file.headers, 'content-length': '150000000' } } : file;
  }
}

const first = ['AAkALg-1', 'AAkALg-2', 'AAkALg-3', 'AAkALg-4'];
const spec: ConnectorSpec<Outlook> = {
  connector,
  fields: { ...appValues, people: 'pat@example.com\nkim@example.com' },
  world: () => new Outlook(),
  items: first,
  addNew: (w) => w.add().id,
  real: () => {
    const world = new Outlook();
    world.real = true;
    world.boxes['user-pat'] = Array.from({ length: 330 }, (_x, i) => ({ ...world.boxes['user-pat'][0], id: `AAkALg-r${i}`, parentFolderId: 'inbox-id' }));
    return { world, items: 330 };
  },
  edit: { none: 'An e-mail never changes.' },
  remove: (w) => (w.move('user-pat', 'AAkALg-1'), 'AAkALg-1'),
  attachment: { item: 'AAkALg-3', name: 'prices.csv', data: 'item,price\npen,1\n' },
  look: (items) => {
    expect(items.get('AAkALg-1')).toMatchObject({ account: 'user-pat', extra: { mailbox: 'pat@example.com' }, direction: 'in', title: 'Lunch on Friday', text: 'Shall we meet at noon?', conversation: { id: 'conv-1' }, sentAt: '2026-03-01T10:00:00.000Z' });
    expect(items.get('AAkALg-2')).toMatchObject({ direction: 'out' });
    expect(items.get('AAkALg-3')).toMatchObject({ direction: 'internal' });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (fields = spec.fields, change?: (w: Outlook) => void) => {
  const w = new Outlook();
  change?.(w);
  const b = new Bench(spec, w);
  const k = await b.connect(fields);
  return { b, k, w };
};
const ids = (b: Bench<Outlook>) => b.items().map((i) => `${i.sourceId}${i.kind === 'deletion' ? ' deleted' : ''}`).sort();

it('sees a moved or read mail as nothing new', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(600_000);
  w.move('user-pat', 'AAkALg-1', 'sent-id');
  w.touch('user-pat', 'AAkALg-4');
  b.requests.length = 0;
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  expect(b.requests.filter((r) => r.endsWith('$value'))).toHaveLength(0);
  expect(ids(b)).toEqual(first);
});

it('compares a folder again when Microsoft has forgotten the place, and copies mail in new folders', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(40 * 86_400_000);
  w.folders.push('new-id');
  const fresh = [w.add('user-pat').id, w.add('user-pat', 'new-id').id];
  w.oldest = 1000;
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first, ...fresh].sort());
  expect(b.requests.filter((r) => r.endsWith('$value')), 'known mail is not fetched again').toHaveLength(2);
});

it('copies new mail before the older mail is finished', async () => {
  const { b, k, w } = await begin();
  for (let i = 0; i < 40; i++) w.boxes['user-pat'].push({ ...w.boxes['user-pat'][0], id: `old-${i}` });
  b.requestMs = 1000;
  expect((await b.run(k.id, 70_000)).state).toBe('more');
  expect(b.items().length).toBeLessThan(44);
  b.pass(360_000);
  const fresh = w.add('user-pat', 'sent-id').id;
  await b.run(k.id, 70_000);
  expect(ids(b)).toContain(fresh);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(45);
});

it('copies junk mail only when asked', async () => {
  const { b, k } = await begin({ ...spec.fields, spam: 'yes' });
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first, 'AAkALg-6']);
});

it('takes everybody when no people are named, and passes over those without a mailbox', async () => {
  const everybody = await begin(appValues, (w) => {
    w.extra = [{ id: 'user-robot', userPrincipalName: 'robot@example.com' }];
    w.noMailbox.add('user-robot');
  });
  expect(await everybody.b.test(everybody.k.id)).toMatchObject({ ok: true, message: 'Works. All mailboxes of 3 people are copied.' });
  await everybody.b.runToEnd(everybody.k.id);
  expect(ids(everybody.b)).toEqual(first);

  const named = await begin(spec.fields, (w) => w.noMailbox.add('user-kim'));
  expect(await named.b.test(named.k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/^kim@example\.com: This address has no mailbox/) });
  expect(await named.b.run(named.k.id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await named.b.connection(named.k.id)).partError).toMatchObject({ part: 'kim@example.com' });
  expect(ids(named.b), 'the other mailbox is copied').toEqual(first);
});

it('warns when there are more people than one connection holds for sure', async () => {
  const people = Array.from({ length: 55 }, (_x, i) => ({ id: `user-${i}`, userPrincipalName: `person${i}@example.com` }));
  const many = (w: Outlook) => {
    w.extra = people;
    for (const p of people) w.boxes[p.id] = [];
  };
  const everybody = await begin(appValues, many);
  expect(await everybody.b.test(everybody.k.id)).toMatchObject({ ok: true, message: expect.stringMatching(/57 people are copied\. That is much for one connection/) });
  const named = await begin({ ...appValues, people: people.map((p) => p.userPrincipalName).join('\n') }, many);
  expect(await named.b.test(named.k.id)).toMatchObject({ ok: true, message: expect.stringMatching(/the first 50 of 55 were looked at\. That is much/) });
  const few = await begin();
  expect(await few.b.test(few.k.id)).toMatchObject({ ok: true, message: 'Works. Found 2 mailboxes.' });
});

it('says what to do when the consent is missing', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.url.host === 'graph.microsoft.com' ? graphError(403, 'Authorization_RequestDenied') : undefined);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Grant admin consent') });
});

it('copies the mailbox of a person whose sign-in is blocked, and goes on without an address that is unknown', async () => {
  const everybody = await begin(appValues, (w) => {
    w.extra = [{ id: 'user-left', mail: 'left@example.com', userPrincipalName: 'left@example.com', accountEnabled: false }];
    w.boxes['user-left'] = [];
    w.add('user-left', 'inbox-id', { id: 'AAkALg-left', receivedDateTime: '2026-02-20T10:00:00Z' });
  });
  await everybody.b.runToEnd(everybody.k.id);
  expect(ids(everybody.b)).toEqual([...first, 'AAkALg-left'].sort());

  const { b, k } = await begin({ ...appValues, people: 'nobody@example.com\npat@example.com' });
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('nobody@example.com') });
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual(first);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'nobody@example.com' });
});

it('copies nothing again when a person gets another address', async () => {
  const { b, k, w } = await begin(appValues);
  const fresh = w.add().id;
  await b.runToEnd(k.id);
  w.kim = 'kim.new@example.com';
  await saveCursor(b.deps, k.id, null, false);
  b.pass(600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  expect(ids(b)).toContain(fresh);
});

it('goes on behind a mail that Microsoft can\'t give, and fetches it later', async () => {
  const { b, k, w } = await begin();
  w.broken.add('AAkALg-1');
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual(first.slice(1));
  expect((await b.connection(k.id)).partError?.message).toMatch(/An e-mail of pat@example\.com/);
  w.broken.clear();
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual(first);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('keeps a very large mail piece by piece, never as a whole in memory', async () => {
  const { b, k, w } = await begin();
  w.huge.add('AAkALg-3');
  await b.runToEnd(k.id);
  const item = b.items().find((i) => i.sourceId === 'AAkALg-3')!;
  expect(item).toMatchObject({ title: 'Many pictures', text: 'See the pictures', direction: 'in', sender: { address: 'sam@example.org' }, extra: { attachmentsInOriginal: true } });
  expect(Buffer.from(b.file(item, 'message.eml')!).toString()).toContain('prices.csv');
});

it('saves its place among many new mails while older ones are still open', async () => {
  const { b, k, w } = await begin();
  w.real = true;
  for (let i = 0; i < 400; i++) w.boxes['user-pat'].push({ ...w.boxes['user-pat'][0], id: `old-${i}`, receivedDateTime: '2025-02-01T10:00:00Z' });
  b.requestMs = 1000;
  await b.run(k.id, 130_000);
  for (let i = 0; i < 400; i++) {
    b.pass(20_000);
    w.add('user-pat', 'inbox-id');
  }
  // One run has time for a page of new mail, not for four. The next one doesn't begin at the first page again.
  const from = async () => /"fresh":"([^"]+)"/.exec(JSON.stringify(await readCursor(b.deps, k.id)))![1];
  const before = await from();
  await b.run(k.id, 170_000);
  expect(Date.parse(await from()) - Date.parse(before)).toBeGreaterThan(20 * 60_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(804);
});

it('sees a mail that is deleted while the pages are being read', async () => {
  const { b, k, w } = await begin();
  b.disturb = (r) => {
    if (/skiptoken/.test(r.url.href) && r.path.includes('user-pat')) w.boxes['user-pat'] = w.boxes['user-pat'].filter((m) => m.id !== 'AAkALg-4');
    return undefined;
  };
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual(first.filter((i) => i !== 'AAkALg-4'));
});

it('copies all mail from the chosen day on, also in a folder with more than Microsoft lists by time', async () => {
  const w = new Outlook();
  w.filtered = 3;
  for (let i = 0; i < 8; i++) w.boxes['user-pat'].push({ ...w.boxes['user-pat'][0], id: `late-${i}`, receivedDateTime: '2026-02-20T10:00:00Z' });
  w.boxes['user-pat'].push({ ...w.boxes['user-pat'][0], id: 'early', receivedDateTime: '2025-12-31T10:00:00Z' });
  const b = new Bench(spec, w);
  const k = await addConnection(b.deps, b.entry, { fields: spec.fields, since: '2026-02-01' });
  await b.runToEnd(k.id);
  expect(ids(b).filter((i) => i.startsWith('late-'))).toHaveLength(8);
  expect(ids(b)).not.toContain('early');
  b.pass(600_000);
  w.touch('user-pat', 'early');
  const fresh = w.add('user-pat').id;
  await b.runToEnd(k.id);
  expect(ids(b)).toContain(fresh);
  expect(ids(b), 'an older mail that was only read stays left out').not.toContain('early');
});

it('goes on with a full mailbox, whose folders Microsoft lists only the ordinary way', async () => {
  const { b, k, w } = await begin(spec.fields, (x) => {
    x.folders.push('sub-1', 'sub-2', 'sub-3', 'sub-4');
    x.full.set('user-pat', 'folders');
  });
  const inside = w.add('user-pat', 'sub-4').id;
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first, inside].sort());
  expect(b.requests.filter((r) => r.includes('search-id'))).toHaveLength(0);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  b.pass(600_000);
  w.full.clear();
  b.requests.length = 0;
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  expect(b.requests.filter((r) => r.endsWith('$value')), 'nothing is fetched again when there is room').toHaveLength(0);
});

it('says that a mailbox is full when Microsoft gives none of its changes', async () => {
  const { b, k } = await begin(spec.fields, (x) => x.full.set('user-pat', 'all'));
  await b.run(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'pat@example.com', message: expect.stringContaining('This mailbox is full') });
});
