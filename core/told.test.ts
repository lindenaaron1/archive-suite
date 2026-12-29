/** Two last checks that nothing else makes up for: what is told of a failure, and whether an upload arrived whole. */
import { expect, it } from 'vitest';
import { defineConnector, Problem } from './contract.js';
import { Bench } from './testkit.js';
import { finishFile, getUpload, startUpload } from './uploads.js';

const KEY = 'made-up-key-1234';

it('a service that repeats the key in its refusal: the page, the list of errors, the e-mail and the log don\'t show it', async () => {
  const connector = defineConnector({
    id: 'repeats-the-key', name: 'Repeats', group: 'chat', fields: [{ id: 'key', label: 'Key', kind: 'secret' }], setup: [{ text: 'x' }],
    test: async () => ({ ok: true, message: 'Works.' }),
    async *pull(ctx) { throw new Problem('key', `The service says: the key ${ctx.field('key')} is not known.`); },
  });
  const b = new Bench({ connector, fields: { key: KEY } }, { answer: () => undefined });
  const c = await b.connect();
  for (let i = 0; i < 3; i++) {
    expect((await b.run(c.id)).state).toBe('failed');
    b.pass(60 * 60_000);
  }
  expect((await b.connection(c.id)).lastError?.message).toMatch(/^The service says: the key .+ is not known\.$/);
  expect(b.mails).toHaveLength(1);
  expect(b.everythingWritten()).not.toContain(KEY);
});

it('an upload that didn\'t arrive whole is not taken for finished, also when a file of that name lies there', async () => {
  const b = new Bench({ connector: defineConnector({ id: 'none', name: 'None', group: 'chat', fields: [], setup: [{ text: 'x' }], test: async () => ({ ok: true, message: '' }), async *pull() { yield { cursor: 1, done: true }; } }), fields: {} }, { answer: () => undefined });
  const plan = await startUpload(b.deps, { form: { what: 'letter' }, files: [{ name: 'letter.pdf', size: 10, type: 'application/pdf' }] });
  const at = plan.files[0].put!.url.replace(/^memory:/, '');
  const finish = async () => finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
  for (const sent of [undefined, '12345', '123456789012']) {
    if (sent) await b.intake.put(at, Buffer.from(sent), { type: 'application/pdf' });
    await expect(finish(), String(sent)).rejects.toThrow('didn\'t arrive whole');
    expect((await getUpload(b.deps, plan.id))!.ready).toEqual({});
  }
  await b.intake.put(at, Buffer.from('1234567890'), { type: 'application/pdf' });
  await finish();
  expect((await getUpload(b.deps, plan.id))!.ready).toEqual({ 0: true });
});
