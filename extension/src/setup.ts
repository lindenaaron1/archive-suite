/** The settings of the button: connect it with the archive, the weekly reminder, and the pages that wait. */
import { Archive, type Connection, NoConnection, NotConnected } from './archive.js';
import { el, fill, when } from './dom.js';
import { type Line, originOf, readLine, Sorry } from './line.js';
import { NO_REMINDER, readPages, type Reminder } from './round.js';
import { signingKey } from './sign.js';
import { many, type Message } from './state.js';
import { type PageFacts, Store, type Waiting } from './store.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ask = (m: Message) => chrome.runtime.sendMessage(m);

let store: Store;
let c: Connection | undefined;
let refused = false;
let waiting: Array<{ w: Waiting; facts?: PageFacts }> = [];
let reminder: Reminder = NO_REMINDER;
/** What was said last, for each part of the page. */
const said: Partial<Record<'connect' | 'remind' | 'wait', { readonly good: boolean; readonly text: string }>> = {};
let line = '';
let newLine = false;
let toRemove = '';
let busy = false;

const answer = (part: keyof typeof said) => {
  const s = said[part];
  return s && el('p', { class: `answer ${s.good ? 'done' : 'problem'}`, role: s.good ? 'status' : 'alert' }, [s.text]);
};

async function connect(): Promise<void> {
  let l: Line;
  try {
    l = readLine(line);
    askToMove(l.address, waiting.filter(({ w }) => w.to !== l.address).length);
  } catch (err) {
    said.connect = { good: false, text: err instanceof Sorry ? err.message : 'That did not work.' };
    return draw();
  }
  // The browser asks the person now, for this one address. It has to be the first thing after the click.
  // Without the right the archive can still be reached, because it answers every address; only its faults are told less exactly.
  const right = originOf(l.address);
  const before = c && originOf(c.address);
  const asked = chrome.permissions.request({ origins: [right] }).catch(() => false);
  busy = true;
  draw();
  await asked;
  try {
    const next: Connection = { address: l.address, device: l.device, key: await signingKey(l.key) };
    await new Archive(next).settings();
    // A page may have come to wait since this page was drawn.
    askToMove(l.address, await store.connect(next, toRemove === `move ${l.address}`));
    if (before && before !== right) await chrome.permissions.remove({ origins: [before] }).catch(() => false);
    await chrome.storage.local.remove(['refused', 'reported']);
    line = '';
    newLine = false;
    toRemove = '';
    said.connect = { good: true, text: 'Connected. Open a page and click the button of Archive Suite in the bar of the browser.' };
    await ask({ do: 'connected' });
  } catch (err) {
    // A right that brought no connection is given back.
    if (before !== right) await chrome.permissions.remove({ origins: [right] }).catch(() => false);
    said.connect = {
      good: false,
      text: err instanceof NotConnected ? 'The archive doesn\'t know this line any more. Make a new one on the web page.' : err instanceof NoConnection ? `The archive at ${l.address} can't be reached. Check your internet and press Connect again.` : err instanceof Error ? err.message : 'That did not work.',
    };
  }
  busy = false;
  await look();
}

/** Pages that wait belong to the archive they were made for. They go to another one only if the person says so. */
function askToMove(address: string, pages: number): void {
  if (!pages || toRemove === `move ${address}`) return;
  toRemove = `move ${address}`;
  throw new Sorry(`${many(pages, 'page still waits', 'pages still wait')} here for another archive${c && c.address !== address ? `, the one at ${c.address}` : ''}. If you press Connect again, ${pages === 1 ? 'it goes' : 'they go'} to ${address}.`);
}

async function disconnect(): Promise<void> {
  // More may have come since this page was drawn, and what is asked has to be what is deleted.
  const [n, list] = [(await store.waiting()).length, reminder.pages.length];
  if ((n || list) && toRemove !== `all ${n} ${list}`) {
    toRemove = `all ${n} ${list}`;
    const lost = [n && `${many(n, 'page')} that the archive doesn't have yet`, list && `your weekly list of ${many(list, 'page')}`].filter(Boolean).join(', and ');
    await look();
    said.connect = { good: false, text: `This deletes here: ${lost}. Press Disconnect again to go on.` };
    return draw();
  }
  if (c) await chrome.permissions.remove({ origins: [originOf(c.address)] }).catch(() => false);
  await store.forget();
  await chrome.storage.local.remove(['refused', 'reported', 'reminder', 'remindAt']);
  toRemove = '';
  said.connect = { good: true, text: 'Disconnected. The key and everything else of the button are deleted here. Remove this browser on the web page of your archive too. What it archived stays there.' };
  await ask({ do: 'disconnected' });
  await look();
}

function connectPart(): HTMLElement {
  const open = !c || refused || newLine;
  return el('section', { id: 'connect' }, [
    el('h2', {}, ['Your archive', c && !refused ? el('span', { class: 'mark done' }, ['Connected']) : refused ? el('span', { class: 'mark problem' }, ['Needs a new line']) : el('span', { class: 'mark todo' }, ['To do'])]),
    c && el('p', {}, ['This browser sends to ', el('code', {}, [c.address]), '.']),
    refused && el('p', { class: 'problem' }, ['The archive doesn\'t take the key of this browser any more. It was taken back, or a new one was made. Pages that wait stay here until you paste a new line.']),
    open &&
      el('div', {}, [
        el('ol', {}, [
          el('li', {}, ['Open the web page of your archive and sign in.']),
          el('li', {}, ['Open Devices and press Add a browser. Give it a name, confirm that you save only pages you have the right to archive, and press Go on.']),
          el('li', {}, ['Copy the line it shows. It starts with AS1.']),
          el('li', {}, ['Paste it here and press Connect. The browser asks whether the button may talk to that one address. Allow it.']),
        ]),
        (() => {
          const area = el('textarea', { id: 'line', 'aria-label': 'The line from the web page of your archive', placeholder: 'AS1.…', spellcheck: 'false', autocomplete: 'off', oninput: (e) => void (line = (e.target as HTMLTextAreaElement).value) });
          area.value = line;
          return area;
        })(),
        el('button', { disabled: busy, onclick: () => void connect() }, [busy ? 'One moment…' : 'Connect']),
        el('p', { class: 'quiet' }, ['The line holds a key for this browser only. You can take it back on the web page at any time. The browser keeps it in your profile on this computer, where somebody who can use your account on this computer could read it. If the computer is lost, remove this browser under Devices.']),
      ]),
    c && !open && el('button', { class: 'plain', onclick: () => ((newLine = true), draw()) }, ['Paste a new line']),
    c && el('button', { class: 'plain', onclick: () => void disconnect() }, ['Disconnect']),
    answer('connect'),
  ]);
}

async function saveReminder(form: HTMLElement): Promise<void> {
  const value = (id: string) => form.querySelector<HTMLInputElement>(`#${id}`)!;
  const on = value('on').checked;
  try {
    const pages = readPages(value('pages').value);
    if (on && !pages.length) throw new Sorry('Write at least one page into the list.');
    if (on && !/^\d\d:\d\d$/.test(value('time').value)) throw new Sorry('Choose a time.');
    reminder = { on, day: Number(value('day').value), time: value('time').value || NO_REMINDER.time, pages };
    await chrome.storage.local.set({ reminder });
    await ask({ do: 'changed' });
    said.remind = { good: true, text: on ? `Saved. You are reminded on ${DAYS[reminder.day]}s at ${reminder.time}.` : 'Saved. There is no reminder.' };
    draw();
  } catch (err) {
    // What was typed stays in the fields.
    said.remind = { good: false, text: err instanceof Sorry ? err.message : 'That did not work.' };
    form.querySelector('.answer')?.remove();
    form.append(answer('remind')!);
  }
}

function remindPart(): HTMLElement {
  const pages = el('textarea', { id: 'pages', spellcheck: 'false', placeholder: 'https://www.example.com/my-profile' });
  pages.value = reminder.pages.join('\n');
  const on = el('input', { type: 'checkbox', id: 'on' });
  on.checked = reminder.on;
  const time = el('input', { type: 'time', id: 'time' });
  time.value = reminder.time;
  const day = el('select', { id: 'day' }, DAYS.map((d, i) => el('option', { value: String(i) }, [d])));
  day.value = String(reminder.day);
  const part = el('section', { id: 'remind' }, [
    el('h2', {}, ['Weekly reminder']),
    el('p', {}, ['The browser reminds you once a week and opens your own pages one after the other. On each one you click the button. Nothing is archived without your click.']),
    el('label', { class: 'check' }, [on, 'Remind me every week']),
    el('div', { class: 'row' }, [el('div', {}, [el('label', { for: 'day' }, ['Day']), day]), el('div', {}, [el('label', { for: 'time' }, ['Time']), time])]),
    el('label', { for: 'pages' }, ['My pages, one address in each line']),
    pages,
    el('button', { onclick: () => void saveReminder(part) }, ['Save']),
    reminder.pages.length > 0 && el('button', { class: 'plain', onclick: () => void ask({ do: 'round' }) }, ['Open them now']),
    answer('remind'),
  ]);
  return part;
}

function waitPart(): HTMLElement | undefined {
  if (!waiting.length) return undefined;
  const never = waiting.filter(({ w }) => w.refused).length;
  return el('section', { id: 'waiting' }, [
    el('h2', {}, ['Pages that wait', el('span', { class: 'mark todo' }, [String(waiting.length)])]),
    waiting.length > never && el('p', {}, ['Pages that wait are sent by themselves while the browser is open, and are deleted here as soon as the archive has them. They are encrypted, but the key lies in the same browser profile, so somebody who can use your account on this computer could read them.']),
    never > 0 && el('p', { class: 'problem' }, [`The archive did not take ${many(never, 'page')}. ${never === 1 ? 'It is' : 'They are'} not sent again by ${never === 1 ? 'itself' : 'themselves'}. Send now tries once more.`]),
    el(
      'ul',
      {},
      waiting.map(({ w, facts }) =>
        el('li', {}, [
          el('strong', {}, [facts?.title || facts?.url || 'A page that can\'t be read now']),
          `, ${when(w.at)}. ${w.refused ? 'Not taken by the archive: ' : ''}${w.why ?? 'It has not been sent yet.'} `,
          el('button', { class: 'link', onclick: () => void drop(w.id) }, [toRemove === w.id ? 'Delete it for good' : 'Delete']),
        ]),
      ),
    ),
    el('button', { disabled: busy, onclick: () => void sendNow() }, [busy ? 'One moment…' : 'Send now']),
    answer('wait'),
  ]);
}
async function drop(id: string): Promise<void> {
  if (toRemove !== id) {
    toRemove = id;
    return draw();
  }
  toRemove = '';
  await store.remove(id);
  await ask({ do: 'send' });
  await look();
}
async function sendNow(): Promise<void> {
  busy = true;
  draw();
  await ask({ do: 'send', again: true });
  busy = false;
  await look();
  if (waiting.length) said.wait = { good: false, text: 'Not all of them could be sent.' };
  else delete said.wait;
  draw();
}

function draw(): void {
  fill([
    connectPart(),
    waitPart(),
    remindPart(),
    el('section', {}, [
      el('h2', {}, ['What the button does']),
      el('ul', {}, [
        el('li', {}, ['It works only when you click it, on the page you have open. It can\'t read other pages.']),
        el('li', {}, ['It keeps a picture of the whole length of the page, its words, address, title and the time.']),
        el('li', {}, ['It never signs in for you and never clicks on anything in the page. It scrolls the page once and puts it back.']),
        el('li', {}, ['Archive only accounts that are yours or that you may archive.']),
      ]),
    ]),
  ]);
}

async function look(): Promise<void> {
  c = await store.connection();
  const kept = await chrome.storage.local.get(['refused', 'reminder']);
  refused = kept.refused === true && c !== undefined;
  reminder = { ...NO_REMINDER, ...(kept.reminder as Reminder | undefined) };
  waiting = await Promise.all((await store.waiting()).map(async (w) => ({ w, facts: await store.facts(w.id).catch(() => undefined) })));
  draw();
}

void (async () => {
  document.getElementById('version')!.textContent = `Version ${chrome.runtime.getManifest().version}.`;
  store = await Store.open();
  await look();
})();
