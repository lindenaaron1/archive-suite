import { describe, expect, it } from 'vitest';
import example from '../connectors/_example/index.js';
import { MadeUpService } from '../connectors/_example/service.js';
import { App } from './api/app.js';
import { Searcher } from './search/search.js';
import type { Notifier } from './store/types.js';
import { Bench } from './testkit.js';

describe('the page and the notices', () => {
  const page = async (state?: Notifier['state']) => {
    const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService());
    await b.table.put({ pk: 'SETTINGS', sk: 'META', ownerEmail: 'pat@example.com' });
    const deps = { ...b.deps, notifier: { tell: b.deps.notifier.tell, ...(state ? { state } : {}) } };
    const app = new App({ deps, services: b.services, readers: [], searcher: new Searcher(deps) });
    const call = async (method: string, path: string) => {
      const r = await app.forOwner({ method, path, query: new URLSearchParams(), headers: {}, body: Buffer.from('') });
      return { status: r.status, body: r.body ? JSON.parse(String(r.body)) : undefined };
    };
    return { b, settings: () => call('GET', '/api/settings'), test: () => call('POST', '/api/settings/test-notice') };
  };

  it('says why none arrives, and doesn\'t say that a test was sent', async () => {
    for (const [state, words] of [['off', 'You get no notices: they were ended, or never confirmed. Run the setup again: paste the line of the AWS guide'], ['waits', 'You get no notices yet. AWS sent an e-mail to pat@example.com: press "Confirm subscription" in it, then load this page again.']] as const) {
      const asked: string[] = [];
      const { b, settings, test } = await page(async (email) => {
        asked.push(email);
        return state;
      });
      expect((await settings()).body.noticesOff).toContain(words);
      expect(asked).toEqual(['pat@example.com']);
      const r = await test();
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.body.error).toContain(words);
      expect(b.mails).toEqual([]);
    }
  });

  it('says nothing when they arrive, or when nobody has to confirm any', async () => {
    for (const state of [async () => 'on' as const, undefined]) {
      const { b, settings, test } = await page(state);
      expect((await settings()).body).not.toHaveProperty('noticesOff');
      expect((await test()).status).toBeLessThan(300);
      expect(b.mails).toHaveLength(1);
    }
  });

  it('works when AWS doesn\'t answer', async () => {
    const { b, settings, test } = await page(async () => {
      throw Object.assign(new Error('Rate exceeded for pat@example.com'), { name: 'ThrottledException' });
    });
    const r = await settings();
    expect(r).toMatchObject({ status: 200, body: { ownerEmail: 'pat@example.com' } });
    expect(r.body).not.toHaveProperty('noticesOff');
    expect((await test()).status).toBeLessThan(300);
    expect(b.logs.filter((l) => l.includes('notices-unknown')).length).toBeGreaterThan(0);
    expect(b.logs.join()).not.toContain('pat@example.com');
  });
});
