import { expect, it } from 'vitest';
import type { HookRequest } from '../../core/contract.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { graphError, metaPost, metaProof } from '../_shared/meta.test-help.js';
import connector from './index.js';

const SECRET = 'made-up-app-secret';
const first = fixtureJson<Record<string, any>>(import.meta.dirname, 'webhook.json');

class WhatsApp implements World {
  now = new Date(0);
  /** How often the webhook was switched on. */
  switched = 0;
  refuses = false;
  /** What Meta answers when asked for a file: for its address, and at the address. */
  media: FakeAnswer | undefined;
  files: FakeAnswer | undefined;
  /** What this app may see of the number, if the firm shares it between several programs. */
  routing: object | undefined;
  /** Another answer than that the number has no routing. */
  noRouting: FakeAnswer | undefined;

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.headers.authorization !== 'Bearer made-up-token-1') return graphError(190, 401);
    if (r.at === 'graph.facebook.com/v27.0/622684') {
      expect(r.query.phone_number_id).toBe('106540');
      if (this.media) return this.media;
      return answerJson({ messaging_product: 'whatsapp', url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=2', mime_type: 'application/pdf', id: '622684' });
    }
    if (r.at === 'graph.facebook.com/v27.0/999') return answerJson({ url: 'https://files.example.com/steal' });
    if (r.at === 'lookaside.fbsbx.com/whatsapp_business/attachments/') return this.files ?? answerFile('%PDF made up', 'application/pdf');
    if (r.path === '/v27.0/102290/phone_numbers') return answerJson({ data: [{ display_phone_number: '+1 555-555-0100', verified_name: 'Garden Shop', id: '106540' }] });
    if (r.path === '/v27.0/102290/subscribed_apps') {
      expect(r.method).toBe('POST');
      this.switched += 1;
      return this.refuses ? graphError(200, 403) : answerJson({ success: true });
    }
    if (r.path === '/v27.0/106540/routing_roles' && this.noRouting) return this.noRouting;
    if (r.path === '/v27.0/106540/routing_roles') return this.routing ? answerJson(this.routing) : graphError(100, 400);
    if (r.path === '/v27.0/102290') return answerJson({ id: '102290' });
    return undefined;
  }
}

const spec: ConnectorSpec<WhatsApp> = {
  // `pull` finds no messages, it only completes those of the webhook. So it has its own tests below.
  connector: { ...connector, pull: undefined },
  fields: { account: '102290', appSecret: SECRET, token: 'made-up-token-1' },
  world: () => new WhatsApp(),
  items: ['wamid.A1=', 'wamid.A2='],
  addNew: () => '',
  edit: { none: 'Everything comes by webhook; see the tests below.' },
  remove: { none: 'Everything comes by webhook; see the tests below.' },
  real: { none: 'Everything comes by webhook, one message at a time; there are no pages.' },
  attachment: { none: 'Everything comes by webhook; see the tests below.' },
  webhook: () => ({ request: metaPost(SECRET, first), items: ['wamid.A1=', 'wamid.A2='] }),
};
describeConnector(import.meta.dirname, spec);

const begin = async () => {
  const w = new WhatsApp();
  const b = new Bench({ ...spec, connector }, w);
  const k = await b.connect();
  const send = (r: HookRequest) => b.hookAndWork(k.id, r);
  const post = (value: object, field = 'messages') => send(metaPost(SECRET, { object: 'whatsapp_business_account', entry: [{ id: '102290', changes: [{ field, value: { metadata: { display_phone_number: '15555550100', phone_number_id: '106540' }, contacts: [{ profile: { name: 'Kim Example' }, wa_id: '15555550111', user_id: 'US.1349' }], ...value } }] }] }));
  const of = (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, k, w, send, post, of };
};
const said = (id: string, type: string, part: object) => ({ from: '15555550111', from_user_id: 'US.1349', id, timestamp: '1772449300', type, [type]: part });

it('proves its address to Meta, but only with the right key', async () => {
  const { b, k, send } = await begin();
  const key = b.secrets.all.get(`connection/${k.id}`)!.webhookKey as string;
  expect(await send(metaProof(key))).toMatchObject({ status: 200, body: '1158201444' });
  expect((await send(metaProof('something-else'))).status).toBe(401);
});

it('keeps people, times, words and the file', async () => {
  const { b, send, of } = await begin();
  await send(metaPost(SECRET, first));
  expect(of('wamid.A1=')[0]).toMatchObject({ account: '106540', direction: 'in', text: 'Does it come in another color?', sender: { name: 'Kim Example', address: '+15555550111' }, recipients: [{ address: '+15555550100' }], conversation: { id: 'US.1349', name: 'Kim Example' }, sentAt: '2026-03-02T11:00:00.000Z' });
  const file = of('wamid.A2=')[0];
  expect(file).toMatchObject({ title: 'Document', text: 'my receipt' });
  expect(Buffer.from(b.file(file, 'receipt.pdf')!).toString()).toBe('%PDF made up');
});

it('keeps a change as a second version, a deletion as a note, and what was written in the app as sent', async () => {
  const { b, send, post, of } = await begin();
  await send(metaPost(SECRET, first));
  await post({ messages: [said('wamid.E1=', 'edit', { original_message_id: 'wamid.A1=', message: { type: 'text', text: { body: 'Does it come in green?' } } })] });
  await post({ messages: [said('wamid.R1=', 'revoke', { original_message_id: 'wamid.A1=' })] });
  expect(of('wamid.A1=').map((i) => [i.kind, i.text])).toEqual([['message', 'Does it come in another color?'], ['edit', 'Does it come in green?'], ['deletion', undefined]]);
  await post({ message_echoes: [{ from: '15555550100', to: '15555550111', to_user_id: 'US.1349', id: 'wamid.O1=', timestamp: '1772449400', type: 'text', text: { body: 'Yes, in green.' } }] }, 'smb_message_echoes');
  expect(of('wamid.O1=')[0]).toMatchObject({ direction: 'out', text: 'Yes, in green.', sender: { address: '+15555550100' }, recipients: [{ name: 'Kim Example', address: '+15555550111' }], conversation: { id: 'US.1349' } });
  expect(b.items()).toHaveLength(5);
});

it('finds the words of the other types', async () => {
  const { b, post, of } = await begin();
  await post({
    messages: [
      said('w1', 'reaction', { message_id: 'wamid.A1=', emoji: '\u{1F44D}' }),
      said('w2', 'location', { latitude: 41.5, longitude: -87.6, name: 'The garden' }),
      { ...said('w3', 'contacts', {}), contacts: [{ name: { formatted_name: 'Lee Guest' }, phones: [{ phone: '+1 555-555-0122' }] }] },
      said('w4', 'interactive', { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes, please' } }),
      { from_user_id: 'US.77', id: 'w5', timestamp: '1772449300', type: 'unsupported', errors: [{ code: 131051, title: 'Message type unknown' }] },
    ],
  });
  expect(b.items()).toHaveLength(5);
  expect(of('w1')[0]).toMatchObject({ title: 'Reaction', text: '\u{1F44D}', extra: { 'reaction to': 'wamid.A1=' } });
  expect(of('w2')[0].text).toBe('The garden\n41.5, -87.6');
  expect(of('w3')[0].text).toBe('Lee Guest, +1 555-555-0122');
  expect(of('w4')[0].text).toBe('Yes, please');
  expect(of('w5')[0]).toMatchObject({ sender: { address: 'US.77' }, extra: { note: 'Message type unknown' } });
});

const picture = (id: string, media = '622684') => ({ messages: [said(id, 'image', { id: media, mime_type: 'image/jpeg', caption: 'the roses' })] });

it('stores a message without a file that can\'t be had now, fetches it at a later look, and asks no longer than Meta keeps it', async () => {
  const { b, k, w, post, of } = await begin();
  w.files = answerJson({}, 404);
  w.media = graphError(131000, 500);
  expect((await post(picture('p1'))).run.state).toBe('done');
  expect(of('p1')[0]).toMatchObject({ text: 'the roses' });
  expect((await post({ messages: [said('t1', 'text', { body: 'Hello' })] })).status).toBe(200);
  expect(of('t1')).toHaveLength(1);
  b.pass(7_200_000);
  await b.runToEnd(k.id);
  expect(of('p1')).toHaveLength(1);
  w.media = w.files = undefined;
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(Buffer.from(b.file(of('p1').at(-1)!, 'image.jpg')!).toString()).toBe('%PDF made up');
  expect(of('p1').at(-1)).toMatchObject({ account: '106540', text: 'the roses', sender: { name: 'Kim Example' } });

  w.media = graphError(131000, 500);
  await post(picture('p3'));
  // Only the list itself: the made-up keys beside it are random and could hold the same letters.
  const kept = () => Object.keys(JSON.parse([...b.secrets.all.values()].map((v) => (v as Record<string, string>)['keep.files-later']).find(Boolean) ?? '{}') as object);
  expect(kept()).toContain('p3');
  for (let i = 0; i < 10; i++) {
    b.pass(86_400_000);
    await b.runToEnd(k.id);
  }
  const asked = b.requests.length;
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(b.requests.slice(asked).filter((r) => r.includes('622684'))).toHaveLength(0);
  expect(kept()).not.toContain('p3');
});

it('gives the key to no foreign address', async () => {
  const { b, post, of } = await begin();
  expect((await post(picture('p2', '999'))).status).toBe(200);
  expect(of('p2')[0]).toMatchObject({ text: 'the roses' });
  expect(b.requests.some((x) => x.includes('files.example.com'))).toBe(false);
});

it('keeps the request when Meta as a whole can\'t be reached or asks for a pause', async () => {
  const { b, k, post, of } = await begin();
  b.disturb = () => ({ ...graphError(130429, 429), headers: { 'content-type': 'application/json' } });
  expect((await post(picture('p1'))).status).toBe(200);
  expect(of('p1')).toHaveLength(0);
  expect(b.waiting()).toBe(1);
  b.disturb = undefined;
  b.pass(3_600_000);
  await b.workHooks(k.id);
  expect(of('p1')[0].files.map((f) => f.name)).toContain('image.jpg');
});

it('asks Meta to send the messages: at the test and at every look, and says so when Meta refuses', async () => {
  const { b, k, w, post } = await begin();
  expect(await b.test(k.id)).toMatchObject({ ok: true, found: ['+1 555-555-0100 Garden Shop'] });
  expect(w.switched).toBe(1);
  await b.runToEnd(k.id);
  expect(w.switched).toBe(2);
  w.refuses = true;
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('steps 5 and 6') });
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'setup', part: 'New messages' });
  expect((await post({ messages: [said('t2', 'text', { body: 'Hello' })] })).status).toBe(200);
});

it('fails with a wrong key, and stores nothing twice when an old request is sent once more', async () => {
  const { b, k, send } = await begin();
  await send(metaPost(SECRET, first));
  const before = b.items().length;
  b.pass(86_400_000);
  expect((await send(metaPost(SECRET, first))).status).toBe(200);
  expect(b.items()).toHaveLength(before);
  b.disturb = () => graphError(190, 401);
  b.pass(3_600_000);
  expect((await b.run(k.id)).state).toBe('failed');
  expect((await b.connection(k.id)).lastError?.kind).toBe('key');
});

const shared = (part: object) => [{ standby: part, contacts: undefined }, 'standby'] as const;
const sent = (id: string, message: object, more: object = {}) => shared({ message_echoes: [{ id, timestamp: '1772449500', message: { messaging_product: 'whatsapp', to: '+1 (555) 555-0111', recipient_type: 'individual', ...message }, ...more }] });

it('keeps what another program on the same number gets and sends', async () => {
  const { b, post, of } = await begin();
  await post(...shared({ contacts: [{ profile: { name: 'Kim Example' }, wa_id: '15555550111', user_id: 'US.1349' }], messages: [said('s1', 'text', { body: 'Is anybody there?' })] }));
  await post(...sent('s2', { type: 'text', text: { body: 'Yes, how can I help?' }, context: { message_id: 's1' } }));
  // A message that comes in both ways is kept once.
  await post({ messages: [said('s1', 'text', { body: 'Is anybody there?' })] });
  await post(...shared({ statuses: [{ id: 's2', status: 'read', timestamp: '1772449600' }] }));
  expect(b.items()).toHaveLength(2);
  expect(of('s1')[0]).toMatchObject({ direction: 'in', text: 'Is anybody there?', sender: { name: 'Kim Example', address: '+15555550111' }, conversation: { id: 'US.1349' } });
  expect(of('s2')[0]).toMatchObject({ account: '106540', direction: 'out', text: 'Yes, how can I help?', sender: { address: '+15555550100' }, recipients: [{ address: '+15555550111' }], sentAt: '2026-03-02T11:05:00.000Z', extra: { 'answer to': 's1', 'sent by': expect.stringContaining('another program') } });
  expect(JSON.parse(Buffer.from(b.file(of('s2')[0], 'message.json')!).toString()).message.message.to).toBe('+1 (555) 555-0111');
});

it('puts the words of a template together, and keeps its picture', async () => {
  const { b, post, of } = await begin();
  const template = { name: 'spring', language: { code: 'en_US' }, components: [{ type: 'header', parameters: [{ type: 'document', document: { id: '622684', filename: 'offer.pdf' } }] }, { type: 'body', parameters: [{ type: 'text', text: 'Maria' }, { type: 'text', text: '25%' }] }] };
  const whole = { name: 'spring', components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hi {{1}}, enjoy {{2}} off! {{3}}' }, { type: 'FOOTER', text: 'Limited time' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop now' }] }] };
  await post(...sent('t1', { type: 'template', template }, { template: whole }));
  expect(of('t1')[0]).toMatchObject({ title: 'Message from a template', text: 'Hi Maria, enjoy 25% off! {{3}}\nLimited time\nShop now' });
  expect(Buffer.from(b.file(of('t1')[0], 'offer.pdf')!).toString()).toBe('%PDF made up');
  await post(...sent('t2', { type: 'template', template }));
  expect(of('t2')[0].text).toBe('spring\nMaria\n25%');
  const named = { name: 'hello', components: [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'first', text: 'Maria' }] }] };
  await post(...sent('t3', { type: 'template', template: named }, { template: { components: [{ type: 'BODY', text: 'Hi {{first}}!' }] } }));
  expect(of('t3')[0].text).toBe('Hi Maria!');
});

it('keeps other forms that another program sends: a choice, a file at a foreign address, a user without a number, a group', async () => {
  const { b, post, of } = await begin();
  await post(...sent('u1', { type: 'interactive', interactive: { type: 'button', body: { text: 'Shall we call you?' }, action: { buttons: [{ type: 'reply', reply: { id: 'y', title: 'Yes' } }, { type: 'reply', reply: { id: 'n', title: 'No' } }] } } }));
  expect(of('u1')[0].text).toBe('Shall we call you?\nYes\nNo');
  await post(...sent('u2', { type: 'image', image: { link: 'https://files.example.com/rose.jpg', caption: 'A rose' }, to: undefined, recipient: 'US.77' }));
  expect(of('u2')[0]).toMatchObject({ text: 'A rose', recipients: [{ address: 'US.77' }], conversation: { id: 'US.77' }, extra: { 'file only named': 'https://files.example.com/rose.jpg' } });
  await post(...sent('u3', { type: 'text', text: { body: 'Hello all' }, to: 'group-1', recipient_type: 'group' }));
  expect(of('u3')[0]).toMatchObject({ recipients: [{ name: 'Group' }], conversation: { id: 'group-1', name: 'Group' } });
  expect(b.requests.some((x) => x.includes('files.example.com'))).toBe(false);
});

it('says that Meta didn\'t tell who else answers, unless the number has no routing', async () => {
  const { b, k, w } = await begin();
  expect((await b.test(k.id)).message).toMatch(/^Works\. 1 number found/);
  w.noRouting = graphError(200, 403);
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringMatching(/^Works, but Meta didn't say whether another program answers/) });
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission', part: 'Messages that another program answers' });
  w.noRouting = graphError(4, 400);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Try again in a few minutes') });
  w.noRouting = undefined;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('says when Meta shows only some of the messages of a number to this app', async () => {
  const { b, k, w } = await begin();
  w.routing = { roles: ['utility'], is_standby: false };
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/\+1 555-555-0100.*step 7/) });
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'setup', part: 'Messages that another program answers' });
  for (const routing of [{ roles: [], is_standby: true }, { roles: ['ctwa', 'customer_service', 'marketing', 'utility'], is_standby: false }]) {
    w.routing = routing;
    expect(await b.test(k.id)).toMatchObject({ ok: true });
  }
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});
