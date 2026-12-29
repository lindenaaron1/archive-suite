/** The made-up service: messages in memory, and answers like a real one. Also run as a small server by the local mode. */
import { hmac } from '../../core/webhook.js';
import { answerFile, answerJson, type FakeAnswer, type FakeRequest, type World } from '../../core/fake.js';

export interface MadeUpMessage {
  id: string;
  revision: number;
  from: { name: string; address: string };
  to: Array<{ name: string; address: string }>;
  topic: string;
  text: string;
  sentAt: string;
  changedAt: string;
  deletedAt?: string;
  files: Array<{ id: string; name: string; type: string }>;
}

const PEOPLE = [
  { name: 'Pat Sample', address: 'pat@example.com' },
  { name: 'Robin Example', address: 'robin@example.org' },
  { name: 'Kim Muster', address: 'kim@example.net' },
];
const WORDS = ['The lunch order is ready.', 'Please bring the blue umbrella on Friday.', 'The garden gate is open again.', 'Here is the picture of the lighthouse.', 'Can we move the walk to three o\'clock?', 'The bakery has fresh bread today.', 'Thank you for the postcard!'];

export class MadeUpService implements World {
  now = new Date('2026-03-02T12:00:00Z');
  readonly messages: MadeUpMessage[] = [];
  readonly files = new Map<string, { name: string; type: string; data: Uint8Array }>();
  readonly pageSize = 3;
  constructor(readonly key = 'made-up-key-1234', count = 7, start = new Date('2026-03-02T12:00:00Z')) {
    this.now = start;
    this.files.set('f1', { name: 'lighthouse.txt', type: 'text/plain', data: Buffer.from('A drawing of a lighthouse, 3 windows.\n') });
    for (let i = 0; i < count; i++) this.add(new Date(start.getTime() - (count - i) * 26 * 3_600_000 - 3_600_000));
  }

  add(at = this.now, text?: string): MadeUpMessage {
    const n = this.messages.length;
    const m: MadeUpMessage = {
      id: `m${n + 1}`,
      revision: 1,
      from: PEOPLE[n % 3],
      to: [PEOPLE[(n + 1) % 3]],
      topic: n % 2 ? 'Garden' : 'Lunch',
      text: text ?? WORDS[n % WORDS.length],
      sentAt: at.toISOString(),
      changedAt: at.toISOString(),
      files: n === 3 ? [{ id: 'f1', name: 'lighthouse.txt', type: 'text/plain' }] : [],
    };
    this.messages.push(m);
    return m;
  }
  edit(id: string, text: string): void {
    const m = this.messages.find((x) => x.id === id)!;
    Object.assign(m, { text, revision: m.revision + 1, changedAt: this.now.toISOString() });
  }
  delete(id: string): void {
    const m = this.messages.find((x) => x.id === id)!;
    Object.assign(m, { text: '', files: [], deletedAt: this.now.toISOString(), changedAt: this.now.toISOString() });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.headers.authorization !== `Bearer ${this.key}`) return answerJson({ error: 'unknown key' }, 401);
    if (r.path === '/me') return answerJson({ workspace: 'sample', messages: this.messages.length });
    if (r.path === '/messages') {
      const all = this.messages.filter((m) => m.changedAt >= r.query.from && m.changedAt < r.query.to).sort((a, b) => (a.changedAt < b.changedAt ? 1 : -1));
      const from = Number(r.query.page ?? 0);
      const next = from + this.pageSize;
      return answerJson({ messages: all.slice(from, next), ...(next < all.length ? { next: String(next) } : {}) });
    }
    const f = /^\/files\/(\w+)$/.exec(r.path);
    if (f) {
      const file = this.files.get(f[1]);
      return file ? answerFile(file.data, file.type) : answerJson({ error: 'no such file' }, 404);
    }
    return undefined;
  }

  /** A webhook of this service, signed. */
  hook(key: string, now: Date, messages: readonly MadeUpMessage[]): { headers: Record<string, string>; body: Buffer } {
    const time = String(Math.floor(now.getTime() / 1000));
    const body = Buffer.from(JSON.stringify({ workspace: 'sample', messages }));
    return { headers: { 'x-messages-time': time, 'x-messages-signature': `v1=${hmac('sha256', key, Buffer.concat([Buffer.from(`${time}:`), body]))}` }, body };
  }
}
