import { expect, it } from 'vitest';
import { changeConnection } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { appValues, between, graphError, microsoft, pageOf, realSize, USERS } from '../_shared/microsoft.test-help.js';
import connector, { spoken } from './index.js';

type Call = Record<string, any> & { id: string; startDateTime: string };
type Artifact = Record<string, any> & { list: string; of: string; id: string; createdDateTime: string };
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<v Kim Example>Good morning.</v>\n\n00:00:03.500 --> 00:00:05.000\n<v Pat Example>Hello Kim.</v>\n';

class Teams implements World {
  now = new Date(0);
  calls = fixtureJson(import.meta.dirname, 'teams.json').calls as Call[];
  transcripts = fixtureJson(import.meta.dirname, 'teams.json').transcripts as Artifact[];
  recordings = fixtureJson(import.meta.dirname, 'teams.json').recordings as Artifact[];
  noSpeakers = false;
  /** Transcripts are closed to apps, as Microsoft has it at first. */
  closed = false;
  /** Listed, but no longer given out. */
  expired = new Set<string>();
  noPolicy = '';
  /** Pages as large as at Microsoft. */
  real = false;
  noTeams = new Set<string>();
  /** The words of these can't be had at the moment. */
  broken = new Set<string>();
  /** How often the words of a transcript were given out without the names. */
  plain = 0;
  /** Microsoft leaves the address of the words out. */
  noAddress = false;
  private n = 0;

  add(): string {
    const id = `call-new-${++this.n}`;
    this.calls.push({ ...structuredClone(this.calls[0]), id, startDateTime: this.now.toISOString(), endDateTime: new Date(this.now.getTime() + 60_000).toISOString() });
    return id;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = microsoft(r, [...USERS, { id: 'user-shared', userPrincipalName: 'office@example.com' }].filter((u) => u.id !== 'user-shared' || this.noTeams.has(u.id)));
    if (own) return own;
    const path = decodeURIComponent(r.path.replace('/v1.0', ''));
    const who = /^\/users\/(user-[\w-]+)\/(onlineMeetings|adhocCalls)/.exec(path)?.[1];
    if (who && this.noTeams.has(who)) return graphError(404, 'NotFound');
    const one = /^\/users\/[\w-]+\/(?:onlineMeetings|adhocCalls)\/[\w-]+\/(transcripts|recordings)\/([\w-]+)$/.exec(path);
    if (one) return answerJson((one[1] === 'transcripts' ? this.transcripts : this.recordings).find((t) => t.id === one[2])!);
    const call = this.calls.find((c) => path === `/communications/callRecords/${c.id}`);
    if (call) return answerJson(call);
    if (path === '/communications/callRecords') {
      const oldest = new Date(this.now.getTime() - 30 * 86_400_000).toISOString();
      const inTime = between(r, 'startDateTime');
      if (/ge (\S+)/.exec(r.query.$filter)![1] < oldest) return graphError(400, 'BadRequest');
      return pageOf(r, this.calls.filter((c) => inTime(c.startDateTime)), this.real ? realSize(r, 60, 60) : 2);
    }
    if (/^\/communications\/callRecords\/[\w-]+\/participants_v2$/.test(path)) {
      return pageOf(r, ['user-pat', 'user-kim', '+15555550123'].map((id) => ({ id, identity: id.startsWith('+') ? { user: null, phone: { id, displayName: null } } : { user: { id, displayName: id, userPrincipalName: null } } })));
    }
    const l = /^\/users\/([\w-]+)\/(onlineMeetings|adhocCalls)\/getAll(Transcripts|Recordings)\((\w+)=('?[\w-]+'?),startDateTime=([^,]+),endDateTime=([^)]+)\)$/.exec(path);
    if (l) {
      const [, user, kind, what, param, organizer, from, to] = l;
      // As Microsoft writes it: the person of a meeting in quotation marks, the one of a call without.
      if (organizer !== (kind === 'onlineMeetings' ? `'${user}'` : user)) return graphError(400, 'BadRequest');
      expect(param).toBe(kind === 'onlineMeetings' ? 'meetingOrganizerUserId' : 'userId');
      if (this.noPolicy === user && kind === 'onlineMeetings') return graphError(403, 'Forbidden', 'NoApplicationAccessPolicy');
      if (this.closed && what === 'Transcripts') return graphError(403, 'Forbidden', 'GraphAccessToTranscriptsDisabled');
      const name = what === 'Transcripts' ? 'transcript' : 'recording';
      const all = (what === 'Transcripts' ? this.transcripts : this.recordings).filter((a) => a.list === kind && a.of === user && a.createdDateTime >= from && a.createdDateTime < to);
      return pageOf(r, all.map(({ list, of, ...a }) => ({ ...a, [`${name}ContentUrl`]: this.noAddress ? undefined : `https://graph.microsoft.com/v1.0/users/${of}/${list}/${a.meetingId ?? a.callId}/${name}s/${a.id}/content`, meetingOrganizer: { user: { id: of, displayName: null } } })));
    }
    if (path === '/users/user-kim/onlineMeetings/MSo1') return answerJson({ id: 'MSo1', subject: 'Garden plans', participants: { organizer: { upn: 'kim@example.com' }, attendees: [{ upn: 'Pat@example.com', identity: { user: { id: 'user-pat', displayName: 'Pat Example' } } }] } });
    if ([...this.expired].some((id) => path.endsWith(`/${id}/content`))) return graphError(404, 'NotFound');
    if ([...this.broken].some((id) => path.endsWith(`/${id}/content`))) return graphError(500, 'InternalServerError');
    if (/\/transcripts\/tr-\d\/content$/.test(path)) {
      if (r.headers.accept === 'text/vtt') return this.noSpeakers ? graphError(403, 'Forbidden', 'SpeakerAttributionNotAllowed') : answerFile(VTT, 'text/vtt');
      this.plain += 1;
      return answerFile('00:00:01.000 --> 00:00:03.000\nGood morning.\n', 'text/plain');
    }
    if (/\/recordings\/rec-1\/content$/.test(path)) return answerFile('a video', 'video/mp4');
    return undefined;
  }
}

const first = ['call-1', 'call-2', 'call-3', 'transcript tr-1', 'transcript tr-2', 'recording rec-1'];
const spec: ConnectorSpec<Teams> = {
  connector,
  fields: appValues,
  world: () => new Teams(),
  items: first,
  addNew: (w) => w.add(),
  real: () => {
    const world = new Teams();
    world.real = true;
    for (let i = 0; i < 180; i++) world.calls.push({ ...structuredClone(world.calls[0]), id: `call-r${i}`, startDateTime: new Date(Date.parse('2026-02-12T08:00:00Z') + i * 3_600_000).toISOString() });
    return { world, items: first.length + 180 };
  },
  edit: (w) => (Object.assign(w.calls[0], { version: 2 }), 'call-1'),
  remove: { none: 'Microsoft doesn\'t report the deletion of a recording or a call record.' },
  attachment: { item: 'recording rec-1', name: 'recording.mp4', data: 'a video' },
  look: (items) => {
    expect(items.get('call-1')).toMatchObject({ kind: 'call', sender: { name: 'Pat Example', address: 'pat@example.com' }, recipients: [{ address: 'kim@example.com' }, { address: '+15555550123' }], extra: { seconds: 330 } });
    expect(items.get('call-3')).toMatchObject({ sender: { address: '+15555550123' } });
    expect(items.get('transcript tr-1')).toMatchObject({ account: 'user-kim', extra: { organizer: 'kim@example.com' }, title: 'Garden plans (transcript)', text: 'Kim Example: Good morning.\nPat Example: Hello Kim.', recipients: [{ name: 'Pat Example', address: 'pat@example.com' }] });
    expect(items.get('transcript tr-2')).toMatchObject({ title: 'Call (transcript)', account: 'user-pat' });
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

const words = (b: { requests: readonly string[] }) => b.requests.filter((r) => /\/transcripts\/tr-\d\/content/.test(r));

it('reads transcripts without names when the organization wants it so, and leaves videos out when asked', async () => {
  const { b, k } = await begin({ recordings: 'no', names: 'no' }, (w) => void (w.noSpeakers = true));
  await b.runToEnd(k.id);
  const plain = b.items().find((i) => i.sourceId === 'transcript tr-1')!;
  expect(plain).toMatchObject({ text: 'Good morning.' });
  expect(plain.missing ?? []).toEqual([]);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  expect(b.items().find((i) => i.sourceId === 'recording rec-1')).toMatchObject({ extra: { withoutVideo: true }, files: [{ name: 'recording.json' }] });
});

it('says that the names of the speakers are missing, and fetches them once they are allowed', async () => {
  const { b, k, w } = await begin({}, (x) => void (x.noSpeakers = true));
  await b.runToEnd(k.id);
  const copies = () => b.items().filter((i) => i.sourceId === 'transcript tr-1').sort((x, y) => x.versionNumber - y.versionNumber);
  expect(copies()).toMatchObject([{ text: 'Good morning.', missing: [{ name: 'transcript with names.vtt', reason: expect.stringContaining('Include speaker attribution') }] }]);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission', message: expect.stringContaining('Include speaker attribution') });
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(copies()).toHaveLength(1);
  w.noSpeakers = false;
  b.pass(2 * 86_400_000);
  await b.runToEnd(k.id);
  expect(copies()).toHaveLength(2);
  expect(copies()[1]).toMatchObject({ kind: 'recording', text: 'Kim Example: Good morning.\nPat Example: Hello Kim.', completes: copies()[0].id });
  expect(copies()[1].missing ?? []).toEqual([]);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('asks for the names each day without fetching the words again that are there', async () => {
  const { b, k, w } = await begin({}, (x) => void (x.noSpeakers = true));
  await b.runToEnd(k.id);
  const plain = w.plain;
  expect(plain).toBeGreaterThan(0);
  b.requests.length = 0;
  for (let d = 0; d < 10; d++) {
    b.pass(86_400_000);
    await b.runToEnd(k.id);
  }
  expect(w.plain).toBe(plain);
  expect(words(b).length, 'the names are still asked for').toBeGreaterThan(5);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission', message: expect.stringContaining('Include speaker attribution') });
  w.noSpeakers = false;
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'transcript tr-1').map((i) => i.text)).toEqual(expect.arrayContaining(['Good morning.', 'Kim Example: Good morning.\nPat Example: Hello Kim.']));
  expect(w.plain).toBe(plain);
});

it('no longer asks for the names when nobody wants them any more', async () => {
  const { b, k, w } = await begin({}, (x) => void (x.noSpeakers = true));
  await b.runToEnd(k.id);
  await changeConnection(b.deps, b.entry, await b.connection(k.id), { fields: { names: 'no' } });
  b.requests.length = 0;
  b.pass(2 * 86_400_000);
  await b.runToEnd(k.id);
  expect(words(b)).toEqual([]);
  b.requests.length = 0;
  b.pass(2 * 86_400_000);
  await b.runToEnd(k.id);
  expect(b.requests.filter((r) => /transcripts\/tr-/.test(r)), 'it isn\'t on the list any more').toEqual([]);
  expect(b.items().filter((i) => i.sourceId === 'transcript tr-1')).toHaveLength(1);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  expect(w.noSpeakers).toBe(true);
});

it('keeps a transcript that Microsoft lists and no longer gives out, and says so', async () => {
  const { b, k, w } = await begin({}, (x) => void x.expired.add('tr-1'));
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  expect(b.items().find((i) => i.sourceId === 'transcript tr-1')).toMatchObject({ title: 'Garden plans (transcript)', files: [{ name: 'transcript.json' }], missing: [{ name: 'transcript.vtt', reason: expect.stringContaining('expired') }] });
  // One that is new may only not be ready yet.
  w.transcripts.push({ ...w.transcripts[0], id: 'tr-9', createdDateTime: w.now.toISOString() });
  w.expired.add('tr-9');
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  const late = () => b.items().filter((i) => i.sourceId === 'transcript tr-9');
  expect(late()).toEqual([]);
  b.pass(30 * 3_600_000);
  await b.runToEnd(k.id);
  expect(late()).toHaveLength(1);
});

it('says at the test where transcripts are switched on, and has a step for it', async () => {
  const { b, k } = await begin({}, (w) => void (w.closed = true));
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Transcript API access') });
  const step = connector.setup.find((s) => s.text.includes('Transcript API access'))!;
  expect(step.text).toMatch(/Microsoft Graph access On.*Include speaker attribution On/);
  expect(connector.setup.indexOf(step)).toBe(5);
});

it('copies the others and names the person when the access policy is missing', async () => {
  const { b, k } = await begin({}, (w) => void (w.noPolicy = 'user-pat'));
  expect(await b.run(k.id)).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'pat@example.com', message: expect.stringMatching(/step 5/) });
});

it('takes a mailbox without Teams for nothing when everybody is copied', async () => {
  const { b, k } = await begin({}, (w) => void w.noTeams.add('user-shared'));
  expect(await b.test(k.id)).toMatchObject({ ok: true });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('goes on behind a transcript and a video that can\'t be had, and fetches both later', async () => {
  const { b, k, w } = await begin({}, (x) => {
    x.broken.add('tr-1').add('rec-1');
    x.noAddress = true;
  });
  await b.runToEnd(k.id);
  const ids = () => b.items().map((i) => i.sourceId).sort();
  expect(ids()).toEqual(first.filter((i) => i !== 'transcript tr-1').sort());
  expect(b.items().find((i) => i.sourceId === 'recording rec-1')!.missing).toHaveLength(1);
  expect((await b.connection(k.id)).partError?.message).toMatch(/A transcript of kim@example\.com/);
  w.broken.delete('tr-1');
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(ids()).toEqual([...first].sort());
});

it('tells how the PowerShell module is installed before it is used', () => {
  const step = connector.setup.find((s) => s.text.includes('Connect-MicrosoftTeams'))!.text;
  expect(step.indexOf('Install-Module MicrosoftTeams')).toBeGreaterThan(-1);
  expect(step.indexOf('Install-Module MicrosoftTeams')).toBeLessThan(step.indexOf('Connect-MicrosoftTeams'));
  // Windows runs no module script until this window allows it.
  expect(step.indexOf('Set-ExecutionPolicy -Scope Process')).toBeGreaterThan(-1);
  expect(step.indexOf('Set-ExecutionPolicy -Scope Process')).toBeLessThan(step.indexOf('Connect-MicrosoftTeams'));
});

it('takes the time marks out of a transcript', () => {
  expect(spoken('WEBVTT\n\n1\n00:01 --> 00:02\nOne <i>two</i>\n\n11c9-ab/12-0\n00:02 --> 00:03\n<v Pat>three</v>\n')).toBe('One two\nPat: three');
});
