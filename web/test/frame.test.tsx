import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Counts, Job, SettingsView } from '../../core/client/types.js';
import { ArchiveContext, type Session } from '../src/lib/session';
import { fromTo } from '../src/pages/Archive';
import { SignInPage } from '../src/pages/SignIn';
import { JobLine } from '../src/parts/job';
import { AppRail, GlobalHeader, Input } from '../src/ui';

let step: Session['step'] = { ask: 'password' };
let mode: 'aws' | 'local' = 'aws';
vi.mock('../src/lib/session', async (load) => ({ ...(await load<object>()), useSession: () => ({ config: { mode }, step, stay: false, ended: false }) }));

const text = (html: string): string => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/\s+/g, ' ').trim();

describe('the boxes of the sign-in', () => {
  /** Each box by its name, with what a password manager may put into it. */
  const boxes = (): string[] => [...renderToStaticMarkup(<SignInPage />).matchAll(/<input[^>]*>/g)].map((m) => m[0]).filter((i) => !i.includes('checkbox')).map((i) => `${/ name="([^"]*)"/.exec(i)?.[1]}: ${/ autoComplete="([^"]*)"/i.exec(i)?.[1]}`);
  it('tell a password manager what they are', () => {
    expect(boxes()).toEqual(['email: username', 'current-password: current-password']);
    mode = 'local';
    expect(boxes()).toEqual(['current-password: current-password']);
    mode = 'aws';
    step = { ask: 'reset-code' } as Session['step'];
    expect(boxes()).toEqual(['one-time-code: one-time-code', 'new-password: new-password', 'new-password-again: new-password']);
  });
  it('are the only ones: every other box stays empty', () => {
    expect(renderToStaticMarkup(<Input label="Name" value="" onChange={() => undefined} />)).toMatch(/autoComplete="off"/i);
  });
});

describe('the frame of the page for a screen reader', () => {
  it('names the strip as the program says, and leaves the links over the header to it', () => {
    expect(renderToStaticMarkup(<AppRail label="Pages" current="" items={[]} />)).toContain('<nav class="sf-rail" aria-label="Pages">');
    expect(text(renderToStaticMarkup(<GlobalHeader logo="Logo" search={null} actions={[]} />))).toContain('Skip to Main Content');
    expect(text(renderToStaticMarkup(<GlobalHeader logo="Logo" search={null} actions={[]} skipLinks={false} />))).not.toContain('Skip to');
  });
});

describe('the days in the head of the archive', () => {
  it('are the days that were entered, in every time zone, and the time zone of now for a time', () => {
    const c = { earliest: '2019-01-02T18:00:00.000Z', earliestDay: '2019-01-02', latest: '2026-03-02T18:00:00.000Z' } as Counts;
    expect(fromTo(c, 'Pacific/Auckland')).toBe('from Jan 2, 2019 to Mar 3, 2026');
    expect(fromTo(c, 'America/Winnipeg')).toBe('from Jan 2, 2019 to Mar 2, 2026');
  });
});

describe('what came of a piece of work', () => {
  const ids = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  const seen = (job: Partial<Job>, listed = false): string => text(renderToStaticMarkup(
    <ArchiveContext value={{ settings: {} as SettingsView, setSettings: () => undefined, zone: 'UTC' }}><JobLine listed={listed} job={{ id: 'j', kind: 'check', state: 'done', createdAt: '2026-01-01T00:00:00Z', done: 3, message: 'Done.', ...job } as Job} /></ArchiveContext>,
  ));
  it('names items with a fault by title, service and day, and only what can\'t be read by its number', () => {
    const words = seen({ wrong: ids, wrongItems: [{ id: ids[0]!, kind: 'message', title: 'Re: The lease', service: 'Gmail', onDay: '2026-02-03', capturedAt: '2026-03-01T00:00:00Z' }, { id: ids[1]!, kind: 'message', capturedAt: '2026-03-01T10:00:00Z' }, { id: ids[2]! }] });
    expect(words).toContain('Re: The lease Gmail, Feb 3, 2026');
    expect(words).toMatch(/Message without a title copied Mar 1, 2026/);
    expect(words).toContain(`Item ${'c'.repeat(16)}`);
    expect(words).not.toMatch(/a{16}|b{16}/);
  });
  it('leads to "ZIPs and checks" for a new link, but not from there', () => {
    const files = [{ name: 'a.zip', size: 10, items: 3, url: 'https://example.com/a' }];
    expect(seen({ kind: 'zip', files })).toContain('ZIPs and checks gives a new one.');
    expect(seen({ kind: 'zip', files }, true)).toContain('Load this page again for a new one.');
    expect(seen({ kind: 'zip', files }, true)).not.toContain('ZIPs and checks');
  });
});
