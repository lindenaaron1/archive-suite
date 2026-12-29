import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { appValues, between, graphError, microsoft, pageOf, realSize, USERS } from '../_shared/microsoft.test-help.js';
import connector from './index.js';

type Message = Record<string, any> & { id: string; createdDateTime: string; lastModifiedDateTime: string };
const CHAT = '19:lunch@thread.v2';
const CHANNEL = '19:general@thread.tacv2';
const DRIVE = 'https://example-my.sharepoint.com/personal/pat_example_com/Documents';
const PLAN = 'https://example-my.sharepoint.com/personal/kim_example_com/Documents/plan.txt';

/** A made-up Teams: one chat of Pat, Kim and a guest, and one team. The chat comes in the lists of both people. */
class Teams implements World {
  now = new Date(0);
  messages = fixtureJson<Message[]>(import.meta.dirname, 'messages.json');
  retained: Message[] = [];
  filesAllowed = true;
  /** Files that lie with another organization, and the drive of a person that is locked. */
  foreign = '';
  lockedDrive = '';
  /** The files themselves are refused, while the list of drives comes. */
  sharesRefused = false;
  /** The list of drives is refused, while the files themselves come. */
  listsRefused = false;
  /** People who have no drive. */
  noDrive = new Set<string>();
  more: Array<{ id: string; userPrincipalName: string }> = [];
  pictureRefused = false;
  /** Pages as large as at Microsoft. */
  real = false;
  /** People who were deleted, and people without a Teams licence. */
  left: object[] = [];
  noTeams = new Set<string>();
  teamDeleted = false;
  private n = 0;

  /** No message holds a file of the own organization. */
  withoutPlan(): void {
    this.messages = this.messages.filter((m) => !JSON.stringify(m).includes('plan.txt'));
  }
  add(more: Partial<Message> = {}): string {
    const id = String(this.now.getTime() + ++this.n);
    const at = this.now.toISOString();
    this.messages.push({ ...structuredClone(this.messages[0]), id, etag: id, createdDateTime: at, lastModifiedDateTime: at, body: { contentType: 'text', content: `New ${this.n}` }, ...more });
    return `${CHAT} ${id}`;
  }
  change(id: string, set: Partial<Message>): void {
    Object.assign(this.messages.find((m) => m.id === id)!, set, { lastModifiedDateTime: this.now.toISOString() });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const path = decodeURIComponent(r.path.replace('/v1.0', ''));
    if (path === '/directory/deletedItems/microsoft.graph.user' && r.headers.authorization === 'Bearer graph-token-1') return answerJson({ value: this.left });
    const own = microsoft(r, [...this.more, ...USERS, { id: 'user-shared', userPrincipalName: 'office@example.com' }].filter((u) => u.id !== 'user-shared' || this.noTeams.has(u.id)));
    if (own) return own;
    const drive = /^\/users\/(user-[\w-]+)\/drives$/.exec(path)?.[1];
    if (drive && this.noDrive.has(drive)) return graphError(404, 'ResourceNotFound');
    if (drive) return this.filesAllowed && !this.listsRefused && !(this.lockedDrive && path.includes(this.lockedDrive)) ? answerJson({ value: [{ id: 'drive-1', webUrl: DRIVE }] }) : graphError(403, 'accessDenied');
    // Microsoft's pages: an app alone never gets a person's one drive, and the details of a shared file only with a right to write.
    if (/^\/users\/[^/]+\/drive$/.test(path) || /^\/shares\/[^/]+(\/driveItem)?$/.test(path)) return graphError(403, 'accessDenied');
    const who = /^\/users\/(user-[\w-]+)\/chats/.exec(path)?.[1];
    if (who && this.noTeams.has(who)) return graphError(404, 'NotFound');
    const one = /^\/(chats|teams\/team-1\/channels)\/[^/]+\/messages\/(?:\d+\/replies\/)?(\d+)$/.exec(path);
    if (one) {
      const m = this.messages.find((x) => x.id === one[2]);
      return m ? answerJson(m) : graphError(404, 'NotFound');
    }
    const inTime = between(r, 'lastModifiedDateTime');
    const list = (from: Message[], chat: boolean) => pageOf(r, from.filter((m) => (chat ? m.chatId || m.saved : m.channelIdentity && !m.saved) && inTime(m.lastModifiedDateTime)), this.real ? realSize(r, 50, 1000) : 2);
    if (/^\/users\/user-(pat|kim|gone)\/chats\/getAllMessages$/.test(path)) return list(this.messages, true);
    if (/^\/users\/user-(pat|kim)\/chats\/getAllRetainedMessages$/.test(path)) return list(this.retained, true);
    if (path === '/teamwork/deletedTeams') return answerJson({ value: this.teamDeleted ? [{ id: 'team-1' }] : [] });
    if (path === '/teamwork/deletedTeams/team-1/channels/getAllMessages') return this.teamDeleted ? list(this.messages, false) : graphError(404, 'NotFound');
    if (this.teamDeleted && path === '/teams') return answerJson({ value: [] });
    if (this.teamDeleted && path.startsWith('/teams/')) return graphError(404, 'NotFound');
    if (path === '/teams') return answerJson({ value: [{ id: 'team-1', displayName: 'Garden', description: null }] });
    if (path === '/teams/team-1/channels') return answerJson({ value: [{ id: CHANNEL, displayName: 'General' }] });
    if (path === '/teams/team-1/channels/getAllMessages') return list(this.messages, false);
    if (path === '/teams/team-1/channels/getAllRetainedMessages') return list(this.retained, false);
    if (path === `/chats/${CHAT}`) {
      expect(r.query.$expand).toBe('members');
      return answerJson({ id: CHAT, topic: null, chatType: 'group', members: [{ displayName: 'Pat Example', userId: 'user-pat', email: 'Pat@example.com' }, { displayName: 'Kim Example', userId: 'user-kim', email: 'kim@example.com' }, { displayName: 'Sam Guest', userId: 'guest-sam', email: 'sam@example.org' }] });
    }
    if (path === `/chats/${CHAT}/messages/1772359260001/hostedContents/aWQ9/$value`) return this.pictureRefused ? graphError(403, 'accessDenied') : answerFile('a picture', 'image/png');
    if (path === `/shares/u!${Buffer.from(PLAN).toString('base64url')}/driveItem/content`) return this.filesAllowed && !this.sharesRefused ? answerFile('the plan', 'text/plain') : graphError(403, 'accessDenied');
    if (this.foreign && path === `/shares/u!${Buffer.from(this.foreign).toString('base64url')}/driveItem/content`) return graphError(403, 'accessDenied');
    return undefined;
  }
}

const first = [`${CHAT} 1772359200001`, `${CHAT} 1772359260001`, `${CHAT} 1771600000001`, `${CHANNEL} 1771600000002`, `${CHANNEL} 1771600000002/1771600000003`, `${CHANNEL} 1771600000004`];
const spec: ConnectorSpec<Teams> = {
  connector,
  fields: appValues,
  world: () => new Teams(),
  items: first,
  addNew: (w) => w.add(),
  real: () => {
    const world = new Teams();
    world.real = true;
    for (let i = 0; i < 350; i++) {
      const at = new Date(Date.parse('2026-02-10T08:00:00Z') + i * 60_000).toISOString();
      world.messages.push({ ...structuredClone(world.messages[i % 10 ? 0 : 2]), id: String(1770000000000 + i), createdDateTime: at, lastModifiedDateTime: at });
    }
    return { world, items: first.length + 350 };
  },
  edit: (w) => (w.change('1772359200001', { body: { contentType: 'text', content: 'Lunch at one?' }, lastEditedDateTime: w.now.toISOString() }), first[0]),
  remove: (w) => (w.change('1771600000002', { deletedDateTime: w.now.toISOString() }), first[3]),
  attachment: { item: first[2], name: 'plan.txt', data: 'the plan' },
  look: (items) => {
    expect(items.get(first[0])).toMatchObject({ account: 'example.com', direction: 'out', text: 'Lunch at noon?', sender: { name: 'Pat Example', address: 'pat@example.com' }, recipients: [{ address: 'kim@example.com' }, { address: 'sam@example.org' }], conversation: { name: 'Pat Example, Kim Example, Sam Guest' } });
    expect(items.get(first[1])).toMatchObject({ direction: 'in', text: 'Yes, see the menu', files: [{ role: 'original' }, { name: 'picture 1.png' }] });
    expect(items.get(first[3])).toMatchObject({ title: 'Garden day', conversation: { id: CHANNEL, name: 'Garden / General' } });
    expect(items.get(first[4])).toMatchObject({ extra: { reactions: 'Like' } });
    expect(items.get(first[5])).toMatchObject({ title: 'Event: membersAdded' });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (more: Record<string, string> = {}, change?: (w: Teams) => void) => {
  const w = new Teams();
  change?.(w);
  const b = new Bench(spec, w);
  const k = await b.connect({ ...spec.fields, ...more });
  return { b, k, w };
};

it('notes a deletion once and doesn\'t take the emptied message for an edit', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(600_000);
  w.change('1772359200001', { deletedDateTime: w.now.toISOString(), body: { contentType: 'text', content: '' } });
  b.pass(600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === first[0]).map((i) => i.kind).sort()).toEqual(['deletion', 'message']);
});

it('copies the earlier versions a retention policy keeps, only when asked', async () => {
  const keep = (w: Teams) => void w.retained.push({ ...structuredClone(w.messages[0]), body: { contentType: 'text', content: 'Lunch at eleven?' } });
  const without = await begin({}, keep);
  await without.b.runToEnd(without.k.id);
  expect(without.b.items()).toHaveLength(first.length);
  const { b, k } = await begin({ history: 'yes' }, keep);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === first[0]).map((i) => i.text).sort()).toEqual(['Lunch at eleven?', 'Lunch at noon?']);
});

it('leaves out saved copies of channel messages and, when asked, the channels', async () => {
  const { b, k } = await begin({ channels: 'no' }, (w) => w.messages.push({ ...structuredClone(w.messages[3]), id: '1771600000009', saved: true }));
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(first.slice(0, 3).sort());
  expect(b.requests.some((r) => r.includes('/teams'))).toBe(false);
});

it('keeps the message when its file may not be read, says so, and fetches the file once the right is there', async () => {
  const { b, k, w } = await begin({}, (w) => void (w.filesAllowed = false));
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Files.Read.All') });
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => i.sourceId === first[2]);
  expect(of()[0].missing).toEqual([{ name: 'plan.txt', reason: expect.stringContaining('Files.Read.All') }]);
  expect((await b.connection(k.id)).partError?.message).toContain('Files.Read.All');
  w.filesAllowed = true;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(of()).toHaveLength(2);
  const whole = of().find((i) => i.completes)!;
  expect(Buffer.from(b.file(whole, 'plan.txt')!).toString()).toBe('the plan');
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('goes on when hundreds of files lie with another organization, names each as missing, and asks for no right that is there', async () => {
  const { b, k } = await begin({}, (x) => {
    x.real = true;
    x.foreign = 'https://other-example.sharepoint.com/personal/lee/Documents/list.txt';
    for (let i = 0; i < 450; i++) {
      const at = new Date(Date.parse('2026-02-10T08:00:00Z') + i * 60_000).toISOString();
      const file = { id: 'a', contentType: 'reference', name: 'list.txt', contentUrl: x.foreign };
      x.messages.push({ ...structuredClone(x.messages[0]), id: String(1770000000000 + i), createdDateTime: at, lastModifiedDateTime: at, attachments: [file] });
    }
  });
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length + 450);
  expect(b.items().filter((i) => i.missing?.[0]?.reason.includes('another organization'))).toHaveLength(450);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  // Asked once in a run, not for each file.
  expect(b.requests.filter((r) => r.includes('/drives')).length).toBeLessThan(20);
}, 60_000);

const LIST = 'https://other-example.sharepoint.com/personal/lee/Documents/list.txt';
const withList = (x: Teams) => {
  x.foreign = LIST;
  const at = '2026-03-01T08:00:00.000Z';
  x.add({ createdDateTime: at, lastModifiedDateTime: at, attachments: [{ id: 'a', contentType: 'reference', name: 'list.txt', contentUrl: LIST }] });
};

it('tries a file that is refused for some days, and only then says for good that it lies elsewhere', async () => {
  const { b, k } = await begin({}, withList);
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => [...i.files, ...(i.missing ?? [])].some((f) => f.name === 'list.txt'));
  expect(of()[0].missing?.[0].reason).toContain('tried again until 2026-03-16');
  const looks = async (days: number) => {
    for (let i = 0; i < days; i++) {
      b.pass(1.1 * 86_400_000);
      await b.runToEnd(k.id);
    }
  };
  const late = await begin({}, withList);
  await late.b.runToEnd(late.k.id);
  late.b.pass(2 * 86_400_000);
  late.b.disturb = (r) => (decodeURIComponent(r.path).includes(Buffer.from(LIST).toString('base64url')) ? answerFile('a list', 'text/plain') : undefined);
  await late.b.runToEnd(late.k.id);
  expect(late.b.items().some((i) => i.files.some((f) => f.name === 'list.txt'))).toBe(true);
  await looks(15);
  expect(of().at(-1)!.missing?.[0].reason).toBe('This file lies where the app may not read it, for example with another organization.');
  expect((await b.connection(k.id)).partError).toBeUndefined();
  b.requests.length = 0;
  await looks(3);
  expect(b.requests.some((r) => r.includes(Buffer.from(LIST).toString('base64url')))).toBe(false);
});

const plan = (b: Bench<Teams>) => b.items().filter((i) => i.sourceId === first[2]);

it('works with the rights of the setup, which are rights to read only', async () => {
  expect(JSON.stringify([connector.setup, connector.fields])).not.toMatch(/ReadWrite/);
  const { b, k } = await begin();
  expect(await b.test(k.id)).toEqual({ ok: true, message: 'Works. The chats of 2 people and the channels of all teams are copied.', found: expect.anything() });
  await b.runToEnd(k.id);
  expect(plan(b)).toHaveLength(1);
  expect(Buffer.from(b.file(plan(b)[0], 'plan.txt')!).toString()).toBe('the plan');
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('believes a file that comes more than a list of drives that is refused', async () => {
  const { b, k } = await begin({}, (x) => {
    x.listsRefused = true;
    withList(x);
  });
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(plan(b)[0].files.map((f) => f.name)).toContain('plan.txt');
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('says that it can\'t tell when the list of drives is refused and there is no file to try', async () => {
  const { b, k } = await begin({}, (x) => {
    x.listsRefused = true;
    x.withoutPlan();
  });
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('can\'t be told yet') });
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('never takes a file of another organization for a missing right, also when the lists of drives are refused', async () => {
  const { b, k } = await begin({}, (x) => {
    x.listsRefused = true;
    x.withoutPlan();
    withList(x);
  });
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => (i.missing ?? []).some((f) => f.name === 'list.txt'));
  expect(of()[0].missing?.[0].reason).toContain('another organization');
  expect(of()[0].missing?.[0].reason).toContain('tried again until 2026-03-16');
  expect((await b.connection(k.id)).partError).toBeUndefined();
  // One of the own organization is the sign that the right is missing.
  const own = await begin({}, (x) => {
    x.listsRefused = true;
    x.sharesRefused = true;
  });
  await own.b.runToEnd(own.k.id);
  expect((await own.b.connection(own.k.id)).partError).toMatchObject({ part: 'Some files', message: expect.stringContaining('Files.Read.All') });
});

it('names a file of the own organization that stays refused although the right is there, and asks for no other right', async () => {
  const { b, k, w } = await begin({}, (x) => void (x.sharesRefused = true));
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(plan(b)[0].missing?.[0].reason).toContain('although it lies in your own organization');
  expect((await b.connection(k.id)).partError).toBeUndefined();
  for (let i = 0; i < 15; i++) {
    b.pass(1.1 * 86_400_000);
    await b.runToEnd(k.id);
  }
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Files that were given up', message: expect.stringContaining('One file couldn\'t be fetched') });
  const late = await begin({}, (x) => void (x.sharesRefused = true));
  await late.b.runToEnd(late.k.id);
  late.w.sharesRefused = false;
  late.b.pass(86_400_000);
  await late.b.runToEnd(late.k.id);
  expect(plan(late.b).some((i) => i.files.some((f) => f.name === 'plan.txt'))).toBe(true);
  expect(w.sharesRefused).toBe(true);
});

/** Many people without Teams beside the two, and one file that lies with another organization. */
const crowd = (n: number) => (x: Teams) => {
  x.withoutPlan();
  withList(x);
  const many = Array.from({ length: n }, (_x, i) => `user-room${i}`);
  x.more = many.map((id) => ({ id, userPrincipalName: `${id}@example.com` }));
  x.noTeams = new Set(many);
  x.noDrive = new Set([...many, 'user-pat', 'user-kim']);
};
const askedDrives = (b: Bench<Teams>) => b.requests.filter((r) => r.includes('/drives?')).length;

it('asks no more than ten people when each list of drives is refused', async () => {
  const { b, k } = await begin({}, (x) => {
    crowd(30)(x);
    x.noDrive.clear();
    x.listsRefused = true;
  });
  await b.runToEnd(k.id);
  expect(askedDrives(b)).toBe(10);
});

it('copies the messages also when a slow service would use up the whole run with the question for drives', async () => {
  const { b, k } = await begin({}, crowd(300));
  b.disturb = (r) => {
    if (r.path.endsWith('/drives')) b.pass(5000);
    return undefined;
  };
  expect((await b.runToEnd(k.id, undefined, 3)).stored).toBe(first.length);
  expect(askedDrives(b)).toBeGreaterThan(20);
  expect((await b.connection(k.id)).partError).toBeUndefined();
}, 60_000);

it('asks for people until one has a drive', async () => {
  const none = Array.from({ length: 30 }, (_x, i) => `user-room${i}`);
  const { b, k } = await begin({}, (x) => {
    x.withoutPlan();
    withList(x);
    x.more = none.map((id) => ({ id, userPrincipalName: `${id}@example.com` }));
    x.noDrive = new Set(none);
    x.noTeams = new Set(none);
  });
  await b.runToEnd(k.id);
  expect(b.requests.filter((r) => r.includes('/drives?'))).toHaveLength(31);
});

it('never takes files for a missing right as long as nobody has a drive to ask for', async () => {
  const { b, k } = await begin({}, (x) => {
    x.real = true;
    x.withoutPlan();
    x.foreign = LIST;
    x.noDrive = new Set(['user-pat', 'user-kim']);
    for (let i = 0; i < 450; i++) {
      const at = new Date(Date.parse('2026-02-10T08:00:00Z') + i * 60_000).toISOString();
      x.messages.push({ ...structuredClone(x.messages[0]), id: String(1770000000000 + i), createdDateTime: at, lastModifiedDateTime: at, attachments: [{ id: 'a', contentType: 'reference', name: 'list.txt', contentUrl: LIST }] });
    }
  });
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length - 1 + 450);
  // Nobody can say that they lie elsewhere. The ones without room are told, and wait for it.
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Files that wait for room', message: expect.stringContaining('50 more files') });
}, 60_000);

it('takes a picture that is refused for trouble with this picture, not for a missing right', async () => {
  const { b, k, w } = await begin({}, (x) => void (x.pictureRefused = true));
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === first[1])!.missing?.[0].reason).toContain('didn\'t give this picture');
  expect((await b.connection(k.id)).partError).toBeUndefined();
  w.pictureRefused = false;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().some((i) => i.files.some((f) => f.name === 'picture 1.png'))).toBe(true);
});

it('asks for the drive of another person when the first one is locked', async () => {
  const { b, k } = await begin({}, (x) => void (x.lockedDrive = 'user-pat'));
  expect(await b.test(k.id)).toMatchObject({ ok: true });
});

it('leaves the files out when asked, without a problem', async () => {
  const { b, k } = await begin({ files: 'no' }, (w) => void (w.filesAllowed = false));
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length);
  expect(b.requests.some((r) => r.includes('/shares/'))).toBe(false);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('takes a mailbox without Teams for nothing when everybody is copied, and for a problem when it was named', async () => {
  const everybody = await begin({}, (w) => void w.noTeams.add('user-shared'));
  expect(await everybody.b.test(everybody.k.id)).toMatchObject({ ok: true });
  await everybody.b.runToEnd(everybody.k.id);
  expect((await everybody.b.connection(everybody.k.id)).partError).toBeUndefined();
  const { b, k } = await begin({ people: 'pat@example.com\noffice@example.com' }, (w) => void w.noTeams.add('user-shared'));
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('office@example.com') });
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'office@example.com' });
  expect(b.items()).toHaveLength(first.length);
});

it('goes on copying the chats of a deleted person and the messages of a deleted team', async () => {
  const { b, k, w } = await begin({ people: 'gone@example.com' }, (w) => {
    w.left = [{ id: 'user-gone', displayName: 'Gone Example', mail: null, userPrincipalName: '0123456789abcdef0123456789abcdefgone@example.com' }];
  });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  const { teamId, channelId } = w.messages[3].channelIdentity;
  b.pass(600_000);
  const at = w.now.toISOString();
  w.messages.push({ ...structuredClone(w.messages[3]), id: '1772449200009', channelIdentity: { teamId, channelId }, createdDateTime: at, lastModifiedDateTime: at });
  w.teamDeleted = true;
  b.pass(600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(1);
  expect(b.items().some((i) => i.sourceId === `${CHANNEL} 1772449200009`)).toBe(true);
});

it('misses no edit that is made while the pages are being read', async () => {
  const { b, k, w } = await begin();
  let done = false;
  b.disturb = (r) => {
    if (!done && /getAllMessages.*skiptoken/.test(r.url.href)) {
      done = true;
      w.change('1772359260001', { body: { contentType: 'text', content: 'Yes, at one' } });
    }
    return undefined;
  };
  await b.runToEnd(k.id);
  b.pass(900_000);
  await b.runToEnd(k.id);
  expect(done).toBe(true);
  expect(b.items().filter((i) => i.sourceId === first[1]).map((i) => i.text)).toContain('Yes, at one');
});

it('puts an earlier version that arrives late in front of the newest one', async () => {
  const { b, k } = await begin({ history: 'yes' }, (w) => void w.retained.push({ ...structuredClone(w.messages[0]), body: { contentType: 'text', content: 'Lunch at eleven?' }, lastModifiedDateTime: '2026-03-01T09:59:00.000Z' }));
  await b.runToEnd(k.id);
  const both = b.items().filter((i) => i.sourceId === first[0]).sort((x, y) => (x.versionAt! < y.versionAt! ? -1 : 1));
  expect(both.map((i) => i.text)).toEqual(['Lunch at eleven?', 'Lunch at noon?']);
});
