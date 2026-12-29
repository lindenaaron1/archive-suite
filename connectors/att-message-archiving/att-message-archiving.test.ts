/**
 * The connector only takes what AT&T sends, and AT&T proves itself with a user name and a password in every request. The
 * usual kit asks a service and changes signed bodies, neither of which exists here, so these tests stand on their own.
 */
import { expect, it } from 'vitest';
import { sha256 } from '../../core/ids.js';

import { Bench, fixtureJson, type World } from '../../core/testkit.js';
import connector from './index.js';

type Row = Record<string, any>;
const nobody: World = { now: new Date(0), answer: () => undefined };
const messages = () => fixtureJson(import.meta.dirname, 'messages.json') as { text: Row; picture: Row; test: Row };

const start = async () => {
  const b = new Bench({ connector, fields: {} }, nobody);
  const k = await b.connect();
  const key = b.secrets.all.get(`connection/${k.id}`)!.webhookKey;
  const basic = (user: string, password: string, scheme = 'Basic') => `${scheme} ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const send = async (body: unknown, authorization: string | undefined = basic('archive', key)) =>
    (await b.hookAndWork(k.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: typeof body === 'string' ? Buffer.from(body) : body instanceof Uint8Array ? body : Buffer.from(JSON.stringify(body)) })).status;
  return { b, k, key, basic, send, only: () => (expect(b.items()).toHaveLength(1), b.items()[0]) };
};

it('needs no field and shows the address and the password to copy', () => {
  expect(connector.fields).toEqual([]);
  expect(connector.setup.map((s) => s.copy).filter(Boolean)).toEqual(['webhook-address', 'webhook-key']);
  expect(connector.pull).toBeUndefined();
});

it('keeps a text, once, however often it is sent', async () => {
  const { b, send, only } = await start();
  const { text } = messages();
  for (let i = 0; i < 3; i++) expect(await send(text)).toBe(200);
  // The same message with its parts in another order is still the same.
  expect(await send(Object.fromEntries(Object.entries(text).reverse()))).toBe(200);
  expect(only()).toMatchObject({
    sourceId: ' %7Cnh', kind: 'message', account: 'N_EXAMPLE_001', direction: 'in', text: 'Hi Pat, where is the map? 🗺', sentAt: '2026-03-02T11:44:35.000Z',
    sender: { address: '+15555550123' }, recipients: [{ address: '+15555550100' }], conversation: { id: '+15555550100 +15555550123', name: '+15555550123' }, extra: { type: 'SMS', line: '+15555550100' },
  });
  expect(JSON.parse(Buffer.from(b.file(only(), 'message.json')!).toString())).toEqual(text);
});

it('keeps an MMS with its files, for a group and an e-mail address too', async () => {
  const { b, send, only } = await start();
  expect(await send(messages().picture)).toBe(200);
  expect(await send(messages().picture)).toBe(200);
  expect(only()).toMatchObject({ direction: 'out', recipients: [{ address: '+15555550123' }, { address: 'kim@example.com' }], conversation: { name: '+15555550123, kim@example.com' }, extra: { type: 'MMS', group: true } });
  expect(Buffer.from(b.file(only(), 'map.jpg')!).toString()).toBe('a picture of a map');
});

it('loses neither part when the words and the files of an MMS carry the same number', async () => {
  const { b, send } = await start();
  const { picture } = messages();
  const words = { ...picture, attachment: undefined, textContent: 'The map' };
  const second = { ...picture, attachment: [{ ...picture.attachment[0], content: Buffer.from('another map').toString('base64') }] };
  for (const part of [picture, words, second, picture, words, second]) expect(await send(part)).toBe(200);
  expect(b.items()).toHaveLength(3);
  expect(b.items().find((i) => i.sourceId === 'wM')).toMatchObject({ text: 'The map' });
  expect(b.items().every((i) => i.versionNumber === 1)).toBe(true);
});

it('keeps the same number of two lines apart, and small and large letters too', async () => {
  const { b, send } = await start();
  const { text } = messages();
  for (const more of [{}, { subscriberId: 'N_EXAMPLE_002', msisdn: '+15555550101' }, { messageId: ' %7CNH' }, { messageId: '%7Cnh' }]) expect(await send({ ...text, ...more })).toBe(200);
  expect(b.items()).toHaveLength(4);
});

it('takes a large picture whole', async () => {
  const { b, send, only } = await start();
  const { picture } = messages();
  const large = Buffer.alloc(3_500_000, 'picture ');
  expect(await send({ ...picture, attachment: [{ name: 'large.jpg', contentType: 'image/jpeg', content: large.toString('base64'), attachSize: large.length }] })).toBe(200);
  expect(sha256(b.file(only(), 'large.jpg')!)).toBe(sha256(large));
});

it('says so when a file came without its content, and names one that has no name', async () => {
  const { send, only } = await start();
  const { picture } = messages();
  expect(await send({ ...picture, attachment: [{ name: 'lost.jpg', contentType: 'image/jpeg', content: '', attachSize: 9 }, { contentType: 'image/png', content: 'YQ==' }] })).toBe(200);
  expect(only()).toMatchObject({ missing: [{ name: 'lost.jpg', reason: expect.stringContaining('not the file') }] });
  expect(only().files.map((f) => f.name)).toContain('file-2.png');
});

it('refuses everybody without the right user name and password, and keeps nothing', async () => {
  const { b, key, basic, send } = await start();
  const { text } = messages();
  for (const wrong of ['', basic('archive', 'wrong'), basic('someone', key), basic('', key), basic('archive', `${key}x`), basic('archive', key.slice(0, -1)), basic('archive', key, 'Bearer'), 'Basic', `Basic ${key}`]) expect(await send(text, wrong), wrong).toBe(401);
  expect(b.items()).toHaveLength(0);
  expect(await send(text, basic('archive', key, 'basic'))).toBe(200);
  expect(b.everythingWritten()).not.toContain(key);
  expect(b.logs.join()).not.toContain('where is the map');
});

it('leaves AT&T\'s test message out and says in Test that it has arrived', async () => {
  const { b, k, send } = await start();
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('hasn\'t arrived yet') });
  expect(await send(messages().test)).toBe(200);
  expect(b.items()).toHaveLength(0);
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('arrived on 2026-03-02 at 12:00 UTC') });
});

it('keeps a message in a form it doesn\'t know as it came, says so, and takes the others', async () => {
  const { b, k, send } = await start();
  const strange = [JSON.stringify({ hello: 'you' }), 'not JSON {', '[1]', 'null', JSON.stringify({ ...messages().text, messageId: 7 })];
  expect(await send('')).toBe(200);
  for (const s of [...strange, ...strange]) expect(await send(s)).toBe(200);
  expect(b.items()).toHaveLength(strange.length);
  expect(b.items().map((i) => Buffer.from(b.file(i, i.files[0].name)!).toString()).sort()).toEqual([...strange].sort());
  expect((await b.connection(k.id)).partError?.message).toContain('a form the archive doesn\'t know');
  expect(b.everythingWritten()).not.toContain('Basic ');
  expect(await send(messages().text)).toBe(200);
  expect(b.items()).toHaveLength(strange.length + 1);
});

it('keeps a message with something strange inside as it came, and never the password it came with', async () => {
  const { b, key, basic, send } = await start();
  const { text, picture } = messages();
  const strange = [{ ...text, content: 7, textContent: 7 }, { ...text, textContent: { a: 1 } }, { ...picture, attachment: [null] }, { ...picture, attachment: ['map'] }, { ...picture, attachment: { name: 'map.jpg' } }, { ...picture, attachment: [{ name: 'map.jpg', content: 7 }] }, { ...text, to: [{ number: 1 }] }, { ...text, messageTime: 5 }];
  for (const s of strange) expect(await send(s)).toBe(200);
  expect(b.items()).toHaveLength(strange.length);
  const kept = b.items().map((i) => Buffer.from(b.file(i, 'message.txt')!).toString());
  expect(kept.sort()).toEqual(strange.map((s) => JSON.stringify(s)).sort());
  const all = [b.everythingWritten(), ...b.items().flatMap((i) => i.files.map((f) => Buffer.from(b.file(i, f.name)!).toString()))].join('\n');
  for (const secret of [key, basic('archive', key).slice(6)]) expect(all).not.toContain(secret);
});

it('takes texts while the connection is paused, and reads them the same way days later', async () => {
  const { b, k, basic, key } = await start();
  await b.table.change('CONNECTIONS', k.id, { set: { state: 'paused' }, mustExist: true });
  for (const body of [messages().text, messages().test]) expect((await b.hook(k.id, { method: 'POST', path: '', query: {}, headers: { authorization: basic('archive', key) }, body: Buffer.from(JSON.stringify(body)) })).status).toBe(200);
  b.pass(8 * 86_400_000);
  await b.table.change('CONNECTIONS', k.id, { set: { state: 'on' }, mustExist: true });
  await b.workHooks(k.id);
  expect(b.items()).toMatchObject([{ text: expect.stringContaining('where is the map') }]);
  expect((await b.test(k.id)).message).toContain('arrived on 2026-03-02');
});

it('asks AT&T to send it again when it can\'t be kept', async () => {
  const { b, send } = await start();
  const put = b.intake.put.bind(b.intake);
  b.intake.put = async () => {
    throw new Error('storage is away');
  };
  await expect(send(messages().text)).rejects.toThrow('storage is away');
  b.intake.put = put;
  expect(await send(messages().text)).toBe(200);
  expect(b.items()).toHaveLength(1);
});
