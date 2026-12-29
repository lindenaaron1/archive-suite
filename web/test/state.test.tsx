import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConnectionDetail, SettingsView } from '../../core/client/types.js';
import { ArchiveContext } from '../src/lib/session';
import { Change, fieldsToSend, State, ToldLine } from '../src/pages/ConnectionPage';
import { Steps } from '../src/parts/steps';
import { ToastProvider } from '../src/ui';

/** The words a person reads. */
const seen = (c: Partial<ConnectionDetail>, tables?: string): string => renderToStaticMarkup(
  <ArchiveContext value={{ settings: {} as SettingsView, setSettings: () => undefined, zone: 'UTC' }}>
    <State c={{ id: 'c1', serviceName: 'Made-up Messages', status: 'works', statusText: '', failures: 0, hasSignIn: false, signedIn: false, ...c } as ConnectionDetail} onSignIn={() => undefined} busy={false} tables={tables} />
  </ArchiveContext>,
).replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#x27;/g, '\'').replace(/\s+/g, ' ').trim();

describe('a connection that was changed outside the page', () => {
  const c = { id: 'c1', name: 'Garden', service: 'own', status: 'failing', statusText: 'Changed.', failures: 0, everyMinutes: 15, quietDays: 7, values: { address: 'false.example' }, filled: ['key'], fields: [{ id: 'address', label: 'Address', kind: 'text' }, { id: 'key', label: 'Key', kind: 'secret' }] } as unknown as ConnectionDetail;
  const form = (more: Partial<ConnectionDetail>): string => renderToStaticMarkup(<ToastProvider><Change c={{ ...c, ...more }} of={{ data: c, error: null, status: 200, loading: false, reload: () => undefined, set: () => undefined }} /></ToastProvider>);
  const save = (html: string): string => /<button[^>]*>Save<\/button>/.exec(html)![0];
  it('can be saved although nothing was typed, and says why', () => {
    expect(save(form({}))).toContain('disabled');
    expect(form({})).not.toContain('outside this page');
    expect(save(form({ changedOutside: true }))).not.toContain('disabled');
    // Also where the service has nothing but a key.
    expect(save(form({ changedOutside: true, values: {}, fields: [c.fields[1]!] }))).not.toContain('disabled');
    expect(form({ changedOutside: true })).toContain('Look whether the address and everything else below is right before you press Save.');
    expect(seen({ status: 'failing', statusText: 'Changed.', changedOutside: true })).toContain('Look at the settings');
  });
  it('can be saved too while it asks about journal reports: that is the answer', () => {
    expect(save(form({ reportsTurn: 3 }))).not.toContain('disabled');
    expect(form({ reportsTurn: 3 })).toContain('Save answers the question about the journal reports.');
    expect(form({})).not.toContain('Save answers');
    expect(seen({ status: 'part', statusText: '', reportsTurn: 3 })).toContain('Look at the settings');
  });
  it('sends the fields with the number of the question, also when none was changed: one without the other answers nothing', () => {
    expect(fieldsToSend({}, false, 3)).toEqual({ fields: {}, reportsTurn: 3 });
    expect(fieldsToSend({ reportsFrom: 'journal@example.com' }, false, 3)).toEqual({ fields: { reportsFrom: 'journal@example.com' }, reportsTurn: 3 });
    expect(fieldsToSend({}, false, 0)).toEqual({ fields: {}, reportsTurn: 0 });
    // Without a question only what was changed goes, and everything after a change from outside.
    expect(fieldsToSend({}, false, undefined)).toEqual({});
    expect(fieldsToSend({ address: 'a.example' }, false, undefined)).toEqual({ fields: { address: 'a.example' } });
    expect(fieldsToSend({}, true, undefined)).toEqual({ fields: {} });
  });
  it('shows whom the person didn\'t confirm as a sender of journal reports, with the way back', () => {
    const note = 'You didn\'t confirm journal reports that came from journal@example.org. They stay unopened, and this page doesn\'t ask about them again.';
    const words = (html: string) => html.replace(/&#x27;/g, '\'').replace(/&quot;/g, '"');
    expect(words(form({ reportsRefused: note }))).toContain(note);
    expect(form({})).not.toContain('confirm journal reports');
  });
});

describe('a connection that fails', () => {
  it('never says "Never" for a try whose time is not known', () => {
    const c = { status: 'failing', statusText: 'The key was refused.', lastError: { at: '', kind: 'sign-in', message: 'The key was refused.' } } as unknown as Partial<ConnectionDetail>;
    expect(seen(c)).toContain('Last tried: at a time that is not known.');
    expect(seen(c)).not.toContain('Never');
  });
});

describe('earlier problems and notes', () => {
  it('a note doesn\'t look like a problem', () => {
    const line = (kind: string) => renderToStaticMarkup(<ToldLine e={{ at: '2026-03-01T10:00:00Z', kind, message: 'Texts: words.' }} zone="UTC" />);
    expect(line('remark')).toMatch(/>Note<.*Texts: words\./);
    expect(line('remark')).not.toMatch(/Problem|error/);
    expect(line('service')).toMatch(/error.*>Problem<.*Texts: words\./);
  });
});

describe('a connection whose keys are gone', () => {
  it('asks for them, and blames nobody', () => {
    const c = { id: 'c1', name: 'Garden', service: 'own', status: 'failing', statusText: '', failures: 0, everyMinutes: 15, quietDays: 7, values: {}, filled: [], fields: [{ id: 'key', label: 'Key', kind: 'secret' }], changedOutside: true, lastError: { at: '2026-01-01T00:00:00Z', kind: 'setup', message: 'The keys of this connection are gone. Type them in again.' } } as unknown as ConnectionDetail;
    const html = renderToStaticMarkup(<ToastProvider><Change c={c} of={{ data: c, error: null, status: 200, loading: false, reload: () => undefined, set: () => undefined }} /></ToastProvider>);
    expect(html).toContain('The keys of this connection are gone, so nothing is copied.');
    expect(html).not.toContain('Someone or something');
  });
});

describe('the steps of a connection', () => {
  it('lead to the guide where an archive without an e-mail domain needs one', () => {
    const html = renderToStaticMarkup(<Steps steps={[{ text: 'Enter this address.', copy: 'mail-address' }]} connection={{ id: 'c1', addresses: {} }} />);
    expect(html).toContain('this archive has no e-mail domain yet');
    expect(html).toContain('/blob/main/MAIL-GUIDE.md"');
  });
});

describe('the state of a connection', () => {
  it('is always said in a sentence', () => {
    for (const [status, statusText] of [['works', 'Works. 4 items copied.'], ['new', 'The first copy starts within a minute.'], ['copying', 'Copying older messages. 3 so far.'], ['waiting', 'The service asked for a pause. The copy goes on by itself.'], ['quiet', 'Nothing new has come for a long time.'], ['paused', 'Paused. Nothing is copied until you press Go on.']] as const) expect(seen({ status, statusText })).toBe(statusText);
    expect(seen({ status: 'sign-in', statusText: 'Press "Sign in with Garden" to finish.', hasSignIn: true, signInName: 'Garden' })).toBe('Press "Sign in with Garden" to finish. Sign in with Garden');
  });
  it('names what went wrong, and that it is tried again', () => {
    const lastError = { at: '2026-01-01T00:00:00Z', kind: 'key', message: 'The key is wrong.' };
    expect(seen({ status: 'failing', statusText: 'The key is wrong.', lastError, failures: 4 })).toMatch(/^The key is wrong\. Last tried: .* It failed 4 times in a row\. It is tried again by itself\.$/);
    expect(seen({ status: 'part', statusText: 'not this one', partError: { ...lastError, message: 'a.csv: Damaged.', part: 'a.csv' } })).toBe('Copied, but one part has a problem. a.csv: Damaged.');
  });
  it('says also of a connection that works that a table was not read', () => {
    const text = '1 table was kept only as a file, because its columns aren\'t known.';
    expect(seen({ statusText: 'Works. 1 item copied.' }, text)).toBe(`Works. 1 item copied. ${text} Show the files Choose the columns`);
    expect(seen({ statusText: 'Works. 1 item copied.', mapping: { columns: { sentAt: 'Datum' } } }, text)).toBe(`Works. 1 item copied. ${text} Show the files`);
  });
});
