import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ColumnsAnswer, DeviceView, Hit, ReaderView, ServiceCard } from '../../core/client/types.js';
import { cutSample, base64, examples, isMain, keptTables, mappingOf, missingTargets, readerFor, startChoice, tableReaders, takesAnyFile } from '../src/lib/columns';
import { againWords, deviceState, isDeviceType, isOnlyHere, leftOutWords } from '../src/lib/devices';
import { changed, everyOptions, everyWords, isSeldom, missing, quietWords, startValues, type Field } from '../src/lib/fields';
import { remarksOf, versionName } from '../src/lib/item';
import { match } from '../src/lib/router';
import { accountsOf, addressOf, askFor, backwards, bodyOf, filtersFrom, isEmpty, orderFrom } from '../src/lib/search';
import { automaticSentence, findServices, fits, foundWords, howFar, isEntered, laterSentence, needsApproval, notFor, planFor, setUpOf, together } from '../src/lib/services';
import { ago, bare, count, day, dayOf, labelOf, needsYou, person, peopleOf, pieces, plural, sentWhen, soon, statusOf, wayName, when, withoutTitle } from '../src/lib/show';

describe('tables that nobody could read', () => {
  const files = (...titles: string[]) => ({ items: titles.map((title) => ({ title }) as Hit), total: titles.length });
  it('are told as long as nothing but files came out of the folder', () => {
    expect(keptTables(files('strange.csv'), 1, ['.csv', '.tsv'], false)).toBe('1 table was kept only as a file, because its columns aren\'t known.');
    expect(keptTables(files('a.CSV', 'b.tsv', 'c.pdf'), 3, ['.csv', '.tsv'], false)).toBe('2 tables were kept only as files, because their columns aren\'t known.');
    expect(keptTables(files('strange.csv'), 1, ['.csv', '.tsv'], true)).toMatch(/weren't known then\. Put it into the folder once more/);
  });
  it('are not claimed where it is not certain', () => {
    expect(keptTables(files('read.csv'), 5, ['.csv'], false)).toBeNull();
    expect(keptTables({ ...files('a.csv'), next: 'more' }, 1, ['.csv'], false)).toBeNull();
    expect(keptTables(files('a.pdf'), 1, ['.csv'], false)).toBeNull();
    for (const all of [undefined, 0]) expect(keptTables(files('a.csv'), all, ['.csv'], false)).toBeNull();
    expect(keptTables(null, 1, ['.csv'], false)).toBeNull();
  });
});

describe('addresses inside the page', () => {
  it('finds the parts of an address', () => {
    expect(match('/connections/:id', '/connections/abc%20d')).toEqual({ id: 'abc d' });
    expect(match('/connections/add', '/connections/add/')).toEqual({});
    expect(match('/connections/:id', '/connections')).toBeNull();
    expect(match('/archive/:id', '/archive/%E0%A4%A')).toBeNull();
  });
  it('keeps a search in the address and reads it back', () => {
    const f = filtersFrom(new URLSearchParams('q= garden &service=a&service=b&from=2026-01-02&to=&strange=1'));
    expect(f).toEqual({ q: ['garden'], service: ['a', 'b'], from: ['2026-01-02'] });
    expect(addressOf(f, 'oldest')).toBe('/archive?q=garden&service=a&service=b&from=2026-01-02&order=oldest');
    expect(askFor(f, 'newest', 'next page')).toBe('/api/items?q=garden&service=a&service=b&from=2026-01-02&after=next+page&limit=50');
    expect(bodyOf(f)).toEqual({ q: 'garden', service: ['a', 'b'], from: '2026-01-02' });
    expect(isEmpty({})).toBe(true);
    expect(addressOf({})).toBe('/archive');
  });
  it('adds up the accounts of several services', () => {
    const services = [{ connector: 'texts', service: 'Texts', count: 3, accounts: [{ account: '+15555550100', count: 3 }] }, { connector: 'calls', service: 'Calls', count: 6, accounts: [{ account: '+15555550100', count: 4 }, { account: 'Pat', count: 2 }] }];
    expect(accountsOf({ services })).toEqual([['+15555550100', 7], ['Pat', 2]]);
    expect(accountsOf({ services }, ['calls'])).toEqual([['+15555550100', 4], ['Pat', 2]]);
    expect(accountsOf(null)).toEqual([]);
  });
  it('knows a "From" that lies after the "To"', () => {
    expect([{ from: ['2026-03-02'], to: ['2026-03-01'] }, { from: ['2026-03-02'], to: ['2026-03-02'] }, { from: ['2026-03-02'] }, {}].map(backwards)).toEqual([true, false, false, false]);
  });
  it('knows the best match only when there are words', () => {
    expect(orderFrom(new URLSearchParams('order=best'))).toBe('newest');
    expect(orderFrom(new URLSearchParams('order=best&q=x'))).toBe('best');
    expect(orderFrom(new URLSearchParams('order=nonsense'))).toBe('newest');
  });
});

describe('what the pages say', () => {
  const now = Date.parse('2026-03-02T12:00:00Z');
  it('says that a time is not known, and never makes one up', () => {
    for (const bad of [undefined, null, '', 'yesterday', '2026-99-99T00:00:00Z']) {
      expect(when(bad, 'UTC')).toBe('Not known');
      expect(ago(bad, 'UTC', 'Never', now)).toBe('Never');
      expect(soon(bad, 'UTC', now)).toBeNull();
    }
    expect(day(undefined)).toBe('Not known');
    expect(count(undefined)).toBe('Not known');
    expect(count(Number.NaN)).toBe('Not known');
  });
  it('shows times in the time zone of the archive, and holds with a wrong one', () => {
    expect(when('2026-03-02T03:00:00Z', 'America/New_York')).toContain('Mar');
    expect(when('2026-03-02T03:00:00Z', 'America/New_York')).not.toBe(when('2026-03-02T03:00:00Z', 'UTC'));
    expect(when('2026-03-02T03:00:00Z', 'Nowhere/Town')).toBe('Not known');
  });
  it('shows only the day where only the day is known', () => {
    expect(sentWhen({ sentAt: '2026-03-02T17:00:00Z', onDay: '2026-03-02' }, 'Pacific/Auckland')).toBe('Mar 2, 2026');
    expect(sentWhen({ sentAt: '2026-03-02T17:00:00Z' }, 'UTC')).toBe('Mar 2, 2026, 5:00 PM');
  });
  it('names only the day where a time would be made up', () => {
    expect(dayOf('2026-03-02T17:00:00Z', 'UTC')).toBe('Mar 2, 2026');
    expect(dayOf('2026-03-02T17:00:00Z', 'Pacific/Auckland')).toBe('Mar 3, 2026');
    for (const bad of [undefined, null, '', 'yesterday']) expect(dayOf(bad, 'UTC', 'a day that is not known')).toBe('a day that is not known');
  });
  it('counts in words', () => {
    expect(ago('2026-03-02T11:59:30Z', 'UTC', 'Never', now)).toBe('Just now');
    expect(ago('2026-03-02T11:59:00Z', 'UTC', 'Never', now)).toBe('1 minute ago');
    expect(ago('2026-03-02T09:00:00Z', 'UTC', 'Never', now)).toBe('3 hours ago');
    expect(ago('2026-02-28T12:00:00Z', 'UTC', 'Never', now)).toBe('2 days ago');
    expect(soon('2026-03-02T12:10:00Z', 'UTC', now)).toBe('In 10 minutes');
    expect(soon('2026-03-02T12:01:15Z', 'UTC', now)).toBe('In 1 minute');
    expect(soon('2026-03-02T12:59:50Z', 'UTC', now)).toBe('In 59 minutes');
    expect(plural(1, 'item')).toBe('1 item');
    expect(plural(1234, 'item')).toBe('1,234 items');
  });
  it('has a word for values it has never seen', () => {
    expect(statusOf('strange' as never).word).toBe('Not known');
    expect(wayName('strange' as never)).toBe('Not known');
    expect(person(undefined)).toBe('Not known');
    expect(person({ name: 'Pat Sample', address: 'pat@example.com' })).toBe('Pat Sample (pat@example.com)');
    expect(person({ name: 'pat@example.com', address: 'pat@example.com' })).toBe('pat@example.com');
    expect(labelOf('callLength')).toBe('Call length');
    expect(labelOf('toll_free')).toBe('Toll free');
    expect([labelOf('blindCopyNamedBy'), labelOf('cameWithoutReport')]).toEqual(['Hidden recipient named by', 'Without a journal report']);
    expect(['failing', 'sign-in', 'part', 'quiet', 'works', 'paused', 'new'].filter((s) => needsYou(s as never))).toEqual(['failing', 'sign-in', 'part', 'quiet']);
  });
  it('marks found words without reading them as a page', () => {
    expect(pieces('The \u0001garden\u0002 <b>gate</b>')).toEqual([{ text: 'The ', found: false }, { text: 'garden', found: true }, { text: ' <b>gate</b>', found: false }]);
    expect(pieces(undefined)).toEqual([]);
    expect(bare('The \u0001garden\u0002')).toBe('The garden');
  });
});

const card = (o: Partial<ServiceCard>): ServiceCard => ({ id: 'a', service: 'Garden Mail', group: 'email', way: 'Direct connection', order: 1, mark: 'automatic', copies: 'Mail.', misses: 'Nothing known.', needs: 'An account', official: [], sure: 'A', readOn: '2026-12-27', tested: 'made-up data', search: [], add: 'connect', ...o }) as ServiceCard;

describe('the list of services', () => {
  const cards = [
    card({ id: 'mail', service: 'Garden Mail', search: ['letters', 'gmx'] }),
    card({ id: 'mail-file', service: 'Garden Mail', way: 'By export', mark: 'by-hand', order: 2, add: 'upload' }),
    card({ id: 'chat', service: 'Umbrella Chat', group: 'chat', mark: 'one-click' }),
    card({ id: 'no', service: 'Closed Club', group: 'social', mark: 'by-hand', add: 'not-possible', reason: 'It gives no way.' }),
  ];
  const find = (text: string, o: object = {}) => findServices(cards, { text, group: null, mark: null, ...o }).map((s) => s.name);
  it('is searched by the words people use, not only by the name', () => {
    expect(find('letters')).toEqual(['Garden Mail']);
    expect(find('umbr')).toEqual(['Umbrella Chat']);
    expect(find('nothing like this')).toEqual([]);
    expect(find('').sort()).toEqual(['Closed Club', 'Garden Mail', 'Umbrella Chat']);
    expect(fits(cards[0]!, ['garden'])).toBeGreaterThan(0);
  });
  it('is narrowed by group and by mark', () => {
    expect(find('', { group: 'chat' })).toEqual(['Umbrella Chat']);
    expect(find('', { mark: 'not-possible' })).toEqual(['Closed Club']);
    expect(find('', { mark: 'automatic' })).toEqual(['Garden Mail']);
  });
  it('puts the most automatic way of a service first', () => {
    expect(together([cards[1]!, cards[0]!])[0]!.ways.map((w) => w.id)).toEqual(['mail', 'mail-file']);
  });
  it('plans the most automatic way for each chosen service, in the order they were chosen', () => {
    const plan = planFor(['Garden Mail', 'Closed Club', 'Umbrella Chat', 'Not there'], cards);
    expect(plan.map((c) => c.id)).toEqual(['mail', 'no', 'chat']);
    expect(automaticSentence(plan)).toBe('1 of 3 is automatic.');
  });
  it('calls a way done only when something came from it', () => {
    type Added = Parameters<typeof howFar>[0];
    const added = (more: Partial<Added> = {}): Added => ({ id: 'c1', service: 'mail', serviceName: 'Garden Mail', group: 'email', status: 'new', count: 0, hasSignIn: false, signedIn: false, pulls: true, ...more });
    const at = '2026-01-01T00:00:00Z';
    expect(setUpOf(cards[0]!, [])).toEqual({ state: 'none', by: null });
    expect(setUpOf(cards[0]!, [added({ service: 'other', serviceName: 'Another' })]).state).toBe('none');
    for (const came of [{ count: 3 }, { firstCopyAt: at }, { lastGoodAt: at }, { count: 3, status: 'failing' as const }]) expect(howFar(added(came))).toBe('done');
    // The key was shown and the window closed: nothing says that the device has it.
    expect(howFar(added({ device: 'd1', pulls: false }))).toBe('device');
    expect(howFar(added({ hasSignIn: true, status: 'sign-in' }))).toBe('sign-in');
    expect(howFar(added({ hasSignIn: true, signedIn: true }))).toBe('first');
    for (const status of ['failing', 'paused'] as const) expect(howFar(added({ status }))).toBe('problem');
    // Another way of the same service counts too, and of several the one that got furthest.
    const two = [added({ id: 'waits', service: 'mail-2', device: 'd1' }), added({ id: 'works', count: 1 })];
    expect(setUpOf(cards[0]!, two)).toEqual({ state: 'done', by: two[1] });
    expect((['done', 'first', 'device', 'problem', 'sign-in', 'none'] as const).filter(isEntered)).toEqual(['done', 'first']);
  });
  it('promises copies of an iPhone by themselves only with a Mac, and shows the Windows way beside it', () => {
    const row = (id: string) => ({ ...JSON.parse(readFileSync(new URL(`../../connectors/_rows/${id}.json`, import.meta.url), 'utf8')), add: 'device' }) as ServiceCard;
    const ways = together([row('iphone-messages-windows'), row('iphone-messages')]);
    expect(ways).toHaveLength(1);
    expect(ways[0]!.ways.map((w) => [w.id, w.way, w.mark])).toEqual([['iphone-messages', 'Computer helper', 'automatic'], ['iphone-messages-windows', 'Computer helper on a Windows PC', 'one-click']]);
    // The setup guide takes the first way and shows what it copies.
    expect(planFor([ways[0]!.name], ways[0]!.ways)[0]!.copies).toContain('On a Windows PC only with each backup you make by cable');
  });
  it('says what is left to do, and promises nothing where something is', () => {
    expect(laterSentence([cards[0]!])).toBe('After that you have nothing to do. If a connection breaks, you get an e-mail.');
    expect(laterSentence([cards[0]!], false)).toBe('After that you have nothing to do. If a connection breaks, Connections says it.');
    expect(laterSentence([cards[0]!, cards[2]!])).toContain('"One click now and then" means');
    expect(laterSentence([cards[1]!, cards[2]!])).toContain('"By hand" means');
    for (const plan of [[cards[2]!], [cards[1]!]]) expect(laterSentence(plan)).not.toContain('nothing to do');
    expect(laterSentence([cards[3]!])).toBe('');
  });
  it('says for whom Gmail does not work, and what they can do', () => {
    expect(notFor('Gmail (Google Workspace)')).toMatch(/not for a private @gmail\.com address.*takeout\.google\.com.*Upload/);
    expect(notFor('Garden Mail')).toBeNull();
  });
  it('says the same of the other services that people know from private use, by the names in the list', () => {
    const names = ['gmail', 'microsoft365-mail', 'google-drive', 'sharepoint-onedrive', 'google-chat', 'microsoft-teams'].map((id) => (JSON.parse(readFileSync(new URL(`../../connectors/${id}/about.json`, import.meta.url), 'utf8')) as { service: string }).service);
    for (const name of names) expect(notFor(name), name).toMatch(/^This works only for .*, not for .*private|personal use.*Upload/);
    for (const name of names) expect(notFor(name), name).toContain('Upload');
    // What the archive can't do with such a file is said before the person asks for it.
    expect(notFor(names[1]!)).toMatch(/@outlook\.com.*\.eml file into Upload.*\.pst.*can't read it/);
  });
});

describe('the boxes of a connection', () => {
  const fields: Field[] = [
    { id: 'way', label: 'Way', kind: 'choice', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], start: 'a' },
    { id: 'host', label: 'Host', kind: 'text', when: { field: 'way', is: ['b'] } },
    { id: 'key', label: 'Key', kind: 'secret' },
    { id: 'note', label: 'Note', kind: 'text', optional: true },
  ] as unknown as Field[];
  it('asks only for what is shown and needed', () => {
    expect(missing(fields, { way: 'a', key: '' })).toEqual({ key: 'Fill this in.' });
    expect(Object.keys(missing(fields, { way: 'b', key: 'x' }))).toEqual(['host']);
    expect(missing(fields, { way: 'a', key: '' }, ['key'])).toEqual({});
  });
  it('sends only what changed, and a saved key only when a new one was typed', () => {
    const saved = { way: 'a', note: 'old' };
    const start = startValues(fields, saved);
    expect(start).toEqual({ way: 'a', host: '', key: '', note: 'old' });
    expect(changed(fields, start, saved)).toEqual({});
    expect(changed(fields, { ...start, note: '', key: 'new' }, saved)).toEqual({ note: '', key: 'new' });
    expect(changed(fields, start, saved, ['key'])).toEqual({ key: '' });
  });
  it('sends every value that isn\'t secret when all of them have to be saved again', () => {
    const saved = { way: 'a', note: 'old' };
    expect(changed(fields, startValues(fields, saved), saved, [], true)).toEqual({ way: 'a', host: '', note: 'old' });
    // Typed and dropped keys go along as always.
    expect(changed(fields, { ...startValues(fields, saved), key: 'new' }, saved, [], true)).toEqual({ way: 'a', host: '', note: 'old', key: 'new' });
    expect(changed(fields, startValues(fields, {}), {}, ['key'], true)).toEqual({ way: 'a', host: '', note: '', key: '' });
  });
  it('confirms no value that the person can\'t see', () => {
    const saved = { way: 'a', host: 'false.example', note: '' };
    expect(changed(fields, startValues(fields, saved), saved, [], true)).toEqual({ way: 'a', host: '', note: '' });
    expect(changed(fields, { ...startValues(fields, saved), way: 'b' }, saved, [], true)).toEqual({ way: 'b', host: 'false.example', note: '' });
  });
  it('says how often in words', () => {
    expect(everyWords(5)).toBe('Every 5 minutes');
    expect(everyWords(60)).toBe('Every hour');
    expect(everyWords(Number.NaN)).toBe('Not known');
    expect(everyOptions(20, 1440).map((o) => o.value)).toEqual(['5', '15', '20', '30', '60', '360', '1440']);
    expect(quietWords(1)).toBe('After 1 day without anything new');
  });
});

describe('which column is what', () => {
  const readers: ReaderView[] = [
    { id: 'csv', name: 'Table', endings: ['.csv', '.tsv'], targets: [{ id: 'date', label: 'Date', needed: true }, { id: 'from', label: 'From', needed: true }, { id: 'text', label: 'Text' }] },
    { id: 'calls', name: 'Calls', endings: ['.json'], targets: [{ id: 'date', label: 'Date', needed: true }] },
    { id: 'mbox', name: 'Mail', endings: ['.mbox'], targets: [] },
  ];
  const answer: ColumnsAnswer = { columns: ['When', 'Who', 'What'], guess: { columns: { date: 'When', from: 'Gone' } }, sample: [['3/4/2026', 'Pat', 'Hello'], ['3/5/2026', 'Pat', '']] };
  it('offers only readers of tables', () => {
    expect(tableReaders(readers, undefined).map((r) => r.id)).toEqual(['csv']);
    expect(tableReaders(readers, ['calls', 'mbox']).map((r) => r.id)).toEqual(['calls']);
    expect(readerFor(readers, 'CALLS.JSON')!.id).toBe('calls');
    expect(readerFor([], 'a.csv')).toBeUndefined();
  });
  it('knows a connection that any table may come to', () => {
    expect([{ doors: ['s3'] }, { doors: ['sftp'], readers: [] }, { doors: ['s3'], readers: ['csv'] }, { doors: ['email'] }, {}].map((a) => takesAnyFile(a as never))).toEqual([true, true, false, false, false]);
  });
  it('shows at once what is needed, found, chosen before, or missed most', () => {
    const t = (id: string, needed = false) => ({ id, label: id, needed });
    expect(isMain(t('sentAt', true), {})).toBe(true);
    expect(isMain(t('text'), {})).toBe(true);
    expect(isMain(t('title'), {})).toBe(false);
    expect(isMain(t('title'), { title: 'Betreff' })).toBe(true);
    expect(isMain(t('title'), {}, { title: 'Betreff' })).toBe(true);
  });
  it('starts with the guess, without columns that are not there', () => {
    const c = startChoice(readers[0]!, answer);
    expect(c).toEqual({ date: 'When', from: '', text: '' });
    expect(missingTargets(readers[0]!, c)).toEqual(['From']);
    expect(startChoice(readers[0]!, answer, { columns: { from: 'Who' } })).toMatchObject({ from: 'Who' });
    expect(examples(answer, 'Who')).toBe('Pat');
    expect(examples(answer, 'Nothing')).toBe('');
  });
  it('makes the choice as the archive wants it', () => {
    expect(mappingOf({ date: 'When', from: 'Who', text: '' }, 'auto', ' ')).toEqual({ columns: { date: 'When', from: 'Who' } });
    expect(mappingOf({ date: 'When' }, 'dmy', 'Europe/Paris')).toEqual({ columns: { date: 'When' }, timeZone: 'Europe/Paris', options: { dateOrder: 'dmy' } });
  });
  it('cuts a long table after a whole line, and no other file', () => {
    const b = new TextEncoder().encode('a,b\n1,2\n3,');
    expect(new TextDecoder().decode(cutSample('x.csv', b, false)!)).toBe('a,b\n1,2\n');
    expect(cutSample('x.json', b, false)).toBeNull();
    expect(cutSample('x.json', b, true)).toBe(b);
    expect(base64(new TextEncoder().encode('Zoë'))).toBe(Buffer.from('Zoë').toString('base64'));
  });
});

describe('devices', () => {
  const now = Date.parse('2026-03-02T12:00:00Z');
  const d = (o: Partial<DeviceView>) => ({ state: 'on', type: 'android', seenAt: '2026-03-02T11:58:00Z', ...o }) as DeviceView;
  it('says how a device is', () => {
    expect(deviceState(d({}), 'UTC', now)).toMatchObject({ word: 'On', text: 'Last heard from: 2 minutes ago.' });
    expect(deviceState(d({ state: 'new', seenAt: undefined }), 'UTC', now).word).toBe('Not connected yet');
    expect(deviceState(d({ state: 'silent', type: 'iphone' }), 'UTC', now).text).toContain('helper on the computer');
    expect(deviceState(d({ report: { at: '', problems: ['No permission.'] } }), 'UTC', now).word).toBe('Has a problem');
  });
  it('that never said a word is not called silent, also after a day', () => {
    expect(deviceState(d({ state: 'silent', seenAt: undefined }), 'UTC', now)).toEqual({ word: 'Not connected yet', tone: 'warning', text: 'Nothing came from it so far.' });
  });
  it('says what "Archive again" does', () => {
    const l = { number: '555-0100', name: 'Dr. Sample', since: '2026-03-01T00:00:00Z' };
    const of = (o: Partial<DeviceView>) => againWords(d({ createdAt: '2026-02-01T00:00:00Z', ...o }), l);
    expect(of({})).toBe('New messages with Dr. Sample are copied from now on, and the archive never deletes them. The older ones stay out.');
    expect(of({ type: 'iphone' })).toBe('New messages with Dr. Sample are copied from now on, and the archive never deletes them.');
    expect(of({ seenAt: undefined })).toBe('All messages with Dr. Sample are copied, and the archive never deletes them.');
    // Left out on another phone before this one was added.
    expect(of({ seenAt: undefined, createdAt: '2026-03-02T00:00:00Z' })).toContain('from now on');
  });
  it('knows an address that no phone can reach', () => {
    expect([isOnlyHere('http://127.0.0.1:4630'), isOnlyHere('http://localhost:1'), isOnlyHere('http://[::1]:1'), isOnlyHere('https://archive.example.com'), isOnlyHere('nonsense')]).toEqual([true, true, true, false, false]);
    expect([isDeviceType('android'), isDeviceType('toaster'), isDeviceType(null)]).toEqual([true, false, false]);
    expect(leftOutWords([])).toBe('Nobody');
    expect(leftOutWords(['1', '2', '3', '4'].map((number) => ({ number, since: '' })))).toBe('1, 2, 3 and 1 more');
  });
});

describe('what the list of services says', () => {
  const way = (add: string): { add: never } => ({ add: add as never });
  it('counts only ways that are possible', () => {
    expect(foundWords([{ ways: [way('not-possible')] }])).toBe('1 service that can\'t be copied.');
    expect(foundWords([{ ways: [way('connection')] }])).toBe('1 service with 1 way to copy it.');
    expect(foundWords([{ ways: [way('connection'), way('upload')] }, { ways: [way('device')] }])).toBe('2 services with 3 ways to copy them. For each service the most automatic way stands first.');
    expect(foundWords([{ ways: [way('connection'), way('upload')] }, { ways: [way('not-possible')] }])).toBe('1 service with 2 ways to copy it, and 1 that can\'t be copied. For each service the most automatic way stands first.');
  });
  it('asks for no approval of an export a person makes', () => {
    expect(needsApproval({ review: true, mark: 'automatic' })).toBe(true);
    expect(needsApproval({ review: true, mark: 'by-hand' })).toBe(false);
    expect(needsApproval({ mark: 'automatic' })).toBe(false);
  });
  it('folds away only what file deliveries seldom need', () => {
    const f = (id: string, optional = true) => ({ id, label: id, kind: 'text' as const, optional });
    const all = [f('door', false), f('password'), f('own'), f('timeZone')];
    expect(all.filter((x) => isSeldom(x, all)).map((x) => x.id)).toEqual(['own', 'timeZone']);
    expect(isSeldom(f('account'), [f('account')])).toBe(false);
  });
});

describe('a found item', () => {
  it('names each person once, without other ways to write a number', () => {
    expect(peopleOf('+15555550100 · 15555550100 · 5555550100 · Robin Example · +15555550111 · 15555550111 · 5555550111', '+15555550100')).toEqual(['Robin Example', '+15555550111']);
    expect(peopleOf('Upload', 'Upload')).toEqual(['Upload']);
    expect(peopleOf('5555550111 · Kim')).toEqual(['5555550111', 'Kim']);
    expect(peopleOf(undefined)).toEqual([]);
  });
  it('shows the title once', () => {
    expect(withoutTitle('Garden Please bring it.', 'Garden')).toBe('Please bring it.');
    expect(withoutTitle('\u0001Garden\u0002 The \u0001garden\u0002 gate', '\u0001Garden\u0002')).toBe('The \u0001garden\u0002 gate');
    expect(withoutTitle('call.wav', 'call.wav')).toBe('');
    expect(withoutTitle('Gardening tips', 'Garden')).toBe('Gardening tips');
    expect(withoutTitle('Hello', '')).toBe('Hello');
  });
});

describe('what an item says about itself', () => {
  it('takes out what a person has to see at once', () => {
    expect(remarksOf({ senderDoubt: 'Nothing vouches for the sender.', senderChecks: 'SPF fail', folder: 'Inbox' })).toEqual({ doubt: 'Nothing vouches for the sender.', facts: [['senderChecks', 'SPF fail'], ['folder', 'Inbox']] });
    expect(remarksOf({ unread: true, reason: 'The PGP file is damaged.', file: 'a.pgp' })).toEqual({ unread: 'The PGP file is damaged.', facts: [['file', 'a.pgp']] });
    expect(remarksOf({ unread: true })).toEqual({ unread: '', facts: [] });
    expect(remarksOf({ reason: 'Illness', fileCameLater: true })).toEqual({ facts: [['reason', 'Illness']] });
    expect(remarksOf(undefined)).toEqual({ facts: [] });
  });
  it('names each version, and calls neither a late file nor a return an edit', () => {
    const v = [{ kind: 'message' }, { kind: 'message', completes: true }, { kind: 'edit' }, { kind: 'deletion' }, { kind: 'message' }, { kind: 'edit' }] as const;
    expect(v.map((_, i) => versionName(v, i))).toEqual(['First copy', 'Complete now: a missing file came later', 'Edited', 'Deleted at the service', 'There again', 'Edited']);
    // The same file with another note.
    expect([0, 1].map((i) => versionName([{ kind: 'file' }, { kind: 'file' }], i, true))).toEqual(['First copy', 'Uploaded again with other details']);
  });
});
