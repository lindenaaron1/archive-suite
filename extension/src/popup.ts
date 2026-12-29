/** The window that opens under the button: one click to archive the page, and the answer. */
import type { Connection } from './archive.js';
import { el, fill, main } from './dom.js';
import type { Round } from './round.js';
import { many, type Message, NO_PAGE, type Now } from './state.js';
import { Store, type Waiting } from './store.js';

const ask = (m: Message) => chrome.runtime.sendMessage(m) as Promise<{ taken: boolean } | undefined>;
const settings = () => void chrome.runtime.openOptionsPage().then(() => close());

let tabId: number | undefined;
/** The click on the button lets it see this one page. On pages where the browser allows no button it sees nothing even then. */
let allowed = false;
let url: string | undefined;
let clicked = false;
let c: Connection | undefined;
let waiting: Waiting[] = [];
/** The archive wants a new line. */
let refused = false;

async function draw(): Promise<void> {
  const { now, round } = (await chrome.storage.session.get(['now', 'round'])) as { now?: Now; round?: Round };
  if (!c) {
    main().replaceChildren(el('p', {}, ['Connect this browser with your archive first. It takes a minute.']), el('button', { class: 'big', onclick: settings }, ['Connect']));
    return;
  }
  const working = now?.state === 'working';
  // An answer belongs to the page it was given for, and to the time this window is open.
  const gone = now?.state === 'waits' && !waiting.some((w) => w.id === now.id);
  const about = now && !gone && (working || (now.tabId === tabId && now.url === url && (clicked || Date.now() - Date.parse(now.at) < 5 * 60_000))) ? now : undefined;
  const inRound = round && round.tabId === tabId ? round : undefined;
  const later = waiting.filter((w) => !w.refused);
  const never = waiting.length - later.length;
  const why = later.find((w) => w.why)?.why;
  fill([
    inRound && el('p', { class: 'quiet' }, [`Page ${inRound.at + 1} of ${inRound.pages.length} of your weekly list. Wait until it shows what you want to keep.`]),
    el('button', { class: 'big', id: 'archive', disabled: working || !allowed, onclick: archive }, [working ? 'Working…' : about?.state === 'kept' ? 'Archive this page again' : 'Archive this page']),
    !allowed && !working && el('p', { id: 'no' }, [NO_PAGE]),
    about && el('div', { role: 'status' }, [el('p', { class: `answer ${about.part ? 'part' : about.state}`, id: 'answer' }, [about.text]), about.more ? el('p', { class: 'quiet', id: 'more' }, [about.more]) : undefined, about.next ? el('p', { class: 'quiet' }, ['The next page of your list opens now.']) : undefined]),
    working && el('p', { class: 'quiet' }, ['Stay on this page until it is done. The page scrolls by itself.']),
    !working &&
      waiting.length > 0 &&
      el('div', { class: 'box', id: 'waiting' }, [
        later.length > 0 && el('p', {}, [`${many(later.length, 'page waits', 'pages wait')} for the archive.`]),
        // The answer above says the reason already if it is about a page that waits.
        later.length > 0 && !refused && why && about?.state !== 'waits' && el('p', { class: 'quiet' }, [why]),
        refused && el('p', { class: 'problem' }, ['Needs a new line. The archive doesn\'t take the key of this browser any more. On the web page of your archive press Add a browser, and paste the new line into the settings.']),
        never > 0 && el('p', { class: 'problem' }, [`The archive did not take ${many(never, 'page')}. The settings say why.`]),
        later.length > 0 && !refused ? el('button', { class: 'plain', onclick: () => void ask({ do: 'send' }).then(look) }, ['Send now']) : el('button', { class: 'plain', onclick: settings }, ['Open the settings']),
      ]),
    inRound && !working && el('p', {}, [el('button', { class: 'link', onclick: () => void ask({ do: 'skip' }).then(() => close()) }, ['Skip this page']), el('button', { class: 'link', onclick: () => void ask({ do: 'stop' }) }, ['Stop the list'])]),
    el('p', { class: 'quiet' }, [el('a', { href: c.address, target: '_blank', rel: 'noopener' }, ['Open my archive']), ' · ', el('button', { class: 'link', onclick: settings }, ['Settings'])]),
  ]);
}

async function look(): Promise<void> {
  const store = await Store.open();
  c = await store.connection();
  waiting = await store.waiting();
  refused = (await chrome.storage.local.get('refused')).refused === true;
  await draw();
}

async function archive(): Promise<void> {
  if (tabId === undefined || !allowed) return;
  clicked = true;
  (document.getElementById('archive') as HTMLButtonElement).disabled = true;
  await ask({ do: 'archive', tabId });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  void look();
  const now = changes.now?.newValue as Now | undefined;
  // The next page needs a click on the button of its own, so this window makes room.
  if (now?.next) setTimeout(() => close(), 1000);
});

void (async () => {
  const seen = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    url = tab?.url;
    allowed = Boolean(url);
  };
  await seen();
  await look();
  // The browser gives the right to see the page with the click, but on a busy computer sometimes a moment after this window is open.
  for (let i = 0; i < 20 && !allowed; i++) {
    await new Promise((r) => setTimeout(r, 100));
    await seen();
    if (allowed) await draw();
  }
  // If the browser ended the part in the background, this starts it, and it says what became of the work.
  await ask({ do: 'hello' }).catch(() => undefined);
  setInterval(() => void ask({ do: 'hello' }).catch(() => undefined), 10_000);
  // The mark on the button has done its work once the answer can be read.
  if (waiting.length === 0 && !(document.getElementById('archive') as HTMLButtonElement | null)?.disabled) await chrome.action.setBadgeText({ text: '' });
  document.getElementById('archive')?.focus();
})();
