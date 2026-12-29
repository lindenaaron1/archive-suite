import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { byHook, feed, single, type Feed } from '../_shared/feeds.test-help.js';

// The code that people paste into Zapier runs here as Zapier runs it: as the inside of a function, with inputData and fetch.
const code = readFileSync(path.join(import.meta.dirname, 'zapier.js'), 'utf8');
const AsyncFunction = (async () => undefined).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<unknown>;
const step = new AsyncFunction('inputData', 'fetch', 'require', code);
interface Sent { readonly url: string; readonly body: string; readonly headers: Record<string, string> }

/** One run of the Zap. What it sends goes to the archive's own door. */
async function zap(f: Feed, inputData: Record<string, string>, change: (s: Sent) => Sent = (s) => s): Promise<{ answer: unknown; sent: Sent }> {
  let sent: Sent | undefined;
  const send = async (url: string, o: { method: string; body: string; headers: Record<string, string> }) => {
    expect(o.method).toBe('POST');
    sent = change({ url, body: o.body, headers: o.headers });
    const status = await byHook(f, sent.body, sent.headers);
    return { ok: status < 300, status };
  };
  const answer = await step({ address: `https://archive.example.com/hooks/${f.id}`, key: f.secrets.all.get(`connection/${f.id}`)!.webhookKey, ...inputData }, send, createRequire(import.meta.url));
  return { answer, sent: sent! };
}
const meeting = { kind: 'meeting', id: '9001', time: '2026-03-02T11:00:00-05:00', from: 'pat@example.com', to: 'kim@example.net, lee@example.org', title: 'Yearly review', text: 'Summary: "All fine" – näxt step in May.\nTasks: send the form.' };

describe('Jump through Zapier', () => {
  const start = async () => {
    const f = await feed('jump', { own: 'pat@example.com' });
    vi.spyOn(Date, 'now').mockImplementation(() => f.deps.now().getTime());
    return f;
  };
  afterEach(() => void vi.restoreAllMocks());

  it('stores a meeting, a note and a task that the code step signed', async () => {
    const f = await start();
    expect((await zap(f, meeting)).answer).toEqual({ stored: true });
    await zap(f, { kind: 'note', id: '9001', time: '2026-03-02T17:00:00Z', from: 'pat@example.com', text: 'Kim likes tea.' });
    await zap(f, { kind: 'task', id: '12', title: 'Send the form' });
    const items = single(f);
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.sourceId === 'meeting 9001')).toMatchObject({
      way: 'webhook', sentAt: '2026-03-02T16:00:00.000Z', title: 'Yearly review', text: meeting.text, direction: 'out',
      sender: { address: 'pat@example.com' }, recipients: [{ address: 'kim@example.net' }, { address: 'lee@example.org' }],
    });
    // The same number for a note is another thing than a meeting.
    expect(items.find((i) => i.sourceId === 'note 9001')).toMatchObject({ title: 'note', text: 'Kim likes tea.' });
    expect(items.find((i) => i.sourceId === 'task 12')).toMatchObject({ title: 'Send the form', text: 'Send the form' });
    // Without a time the archive notes when it came. The same task, sent again a day later, is known.
    f.pass(86_400_000);
    await zap(f, { kind: 'task', id: '12', title: 'Send the form' });
    expect(single(f)).toHaveLength(3);
  });
  it('takes no notice of blanks that were pasted with the key or the address', async () => {
    const f = await start();
    const key = f.secrets.all.get(`connection/${f.id}`)!.webhookKey;
    const { sent } = await zap(f, { ...meeting, key: ` ${key}\n`, address: ' https://archive.example.com/hooks/x ' });
    expect(sent.url).toBe('https://archive.example.com/hooks/x');
    expect(single(f)).toHaveLength(1);
  });
  it('keeps a request once, also when Zapier runs the step again', async () => {
    const f = await start();
    const { sent } = await zap(f, meeting);
    f.pass(60_000);
    expect(await byHook(f, sent.body, sent.headers)).toBeLessThan(300);
    await zap(f, meeting);
    expect(single(f)).toHaveLength(1);
    f.pass(10 * 60_000);
    expect(await byHook(f, sent.body, sent.headers)).toBe(401);
  });
  it('fails for everybody to see when the key is wrong, something was changed on the way, or a field is empty', async () => {
    const f = await start();
    await expect(zap(f, { ...meeting, key: 'another key' })).rejects.toThrow('The archive answered with 401');
    await expect(zap(f, meeting, (s) => ({ ...s, body: s.body.replace('May', 'June') }))).rejects.toThrow('401');
    await expect(zap(f, { ...meeting, id: '' })).rejects.toThrow('"id" is empty');
    expect(f.items()).toHaveLength(0);
  });
});
