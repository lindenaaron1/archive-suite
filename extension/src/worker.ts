/** The part that works in the background, and only after a click in the button's window, at the time of the reminder, or to send what waits. */
import { Archive } from './archive.js';
import { capturePage, type Made } from './capture.js';
import { Sorry } from './line.js';
import { KEY_TAKEN, type Outcome, pauseAfter, sendAll, type Sent } from './queue.js';
import { nextTime, NO_REMINDER, type Reminder, type Round } from './round.js';
import { sha256 } from './sign.js';
import { clockWords, type Last, many, type Message, type Now } from './state.js';
import { OtherArchive, Store, type Waiting } from './store.js';

const ICON = 'icons/128.png';
const VERSION = chrome.runtime.getManifest().version;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let store: Promise<Store> | undefined;
const stored = () => (store ??= Store.open());

/** The browser puts this part to sleep after half a minute without a call. Work that takes longer keeps it awake. */
async function awake<T>(work: () => Promise<T>): Promise<T> {
  const t = setInterval(() => void chrome.runtime.getPlatformInfo(), 15_000);
  try {
    return await work();
  } finally {
    clearInterval(t);
  }
}

const show = (now: Omit<Now, 'at'>) => chrome.storage.session.set({ now: { ...now, at: new Date().toISOString() } satisfies Now });
const shown = async (): Promise<Now | undefined> => (await chrome.storage.session.get('now')).now as Now | undefined;

async function badge(): Promise<void> {
  const all = await (await stored()).waiting();
  const waiting = all.filter((w) => !w.refused).length;
  const now = await shown();
  const [text, color] = now?.state === 'working' ? ['...', '#0b5cab'] : waiting ? [String(waiting), '#8a6100'] : all.length || now?.state === 'problem' ? ['!', '#b42318'] : ['', '#0b5cab'];
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
}

/** A notice of the browser. If the person has switched notices off, the mark on the button is what is left. */
const notice = (id: string, title: string, message: string) => chrome.notifications.create(id, { type: 'basic', iconUrl: ICON, title, message }).catch(() => undefined);

/** If the button's window was closed meanwhile, the answer comes as a notice of the browser. */
async function answer(now: Omit<Now, 'at'>): Promise<void> {
  await show(now);
  await badge().catch(() => undefined);
  if ((await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })).length) return;
  await notice('answer', now.text, now.more ?? '');
}

// --- Sending -------------------------------------------------------------------------------------------------------------

/** The copy whose answer the click is waiting for. */
let working: string | undefined;
let sending: Promise<Sent> | undefined;
/** One at a time. Whoever asks while it runs waits for it and starts another run, so that a page added meanwhile goes too. */
async function send(again = false): Promise<Sent> {
  await begun;
  while (sending) await sending.catch(() => undefined);
  sending = (async () => {
    const s = await stored();
    const c = await s.connection();
    if (!c) return { outcomes: new Map<string, Outcome>(), asked: false, key: false, paused: false };
    if (again) for (const w of await s.waiting()) if (w.refused) await s.note(w.id, { refused: false });
    const archive = new Archive(c);
    const sent = await sendAll(archive, s, told);
    await (async () => {
      await plan();
      await badge();
      if (sent.asked) await keyTaken(sent.key);
      await report(archive, sent);
    })().catch(() => undefined);
    return sent;
  })();
  try {
    return await sending;
  } finally {
    sending = undefined;
  }
}

/** Every run tells here what became of a page, whoever began the run. */
async function told(w: Waiting, o: Outcome): Promise<void> {
  const now = await shown();
  if (now?.id === w.id) {
    await chrome.storage.session.set({ last: { id: w.id, outcome: o } satisfies Last });
    // The person was told that this page waits. That is over now, or it waits for another reason.
    if (working !== w.id) await show(words(o, now));
  }
  if (o.state === 'refused' && working !== w.id) await notice('refused', 'The archive did not take a page that waited', `${o.why} The page is still on this computer. Click here to see it.`);
}

/** Says once that the archive wants a new line. While a click is at work its own answer says it. */
async function keyTaken(taken: boolean): Promise<void> {
  const before = (await chrome.storage.local.get('refused')).refused === true;
  await chrome.storage.local.set({ refused: taken });
  if (taken && !before && !working) await notice('key', 'Pages wait: this browser needs a new line', KEY_TAKEN);
}

/** The next try, as long as something waits. */
async function plan(): Promise<void> {
  const waiting = (await (await stored()).waiting()).filter((w) => !w.refused);
  if (!waiting.length) return void (await chrome.alarms.clear('send'));
  await chrome.alarms.create('send', { delayInMinutes: waiting.some((w) => w.there) ? 1 : pauseAfter(Math.min(...waiting.map((w) => w.tries))) });
}

/** Twice a day at the most, and only when something was sent anyway: that this browser is connected, and whether pages wait. */
async function report(archive: Archive, sent: Sent): Promise<void> {
  const last = Number((await chrome.storage.local.get('reported')).reported ?? 0);
  if (sent.key || Date.now() - last < 12 * 3_600_000 || ![...sent.outcomes.values()].some((o) => o.state === 'kept')) return;
  await tellArchive(archive);
}
async function tellArchive(archive: Archive): Promise<void> {
  const { os } = await chrome.runtime.getPlatformInfo();
  await archive.report({ version: VERSION, os: { win: 'Windows', mac: 'macOS', linux: 'Linux', cros: 'ChromeOS' }[os] ?? os, waiting: (await (await stored()).waiting()).length, problems: [] });
  await chrome.storage.local.set({ reported: Date.now() });
}

// --- The click -----------------------------------------------------------------------------------------------------------

/** The click at work, until all of it is done. */
let busy: Promise<void> | undefined;

/** Stands on the disk while a picture is made: only a number and the time, and nothing about the page. If it is there when the browser starts, the work was broken off. */
interface AtWork {
  readonly id: string;
  readonly at: number;
}

async function keepOnDisk(id: string, to: string, made: Made): Promise<void> {
  const files: ArrayBuffer[] = [];
  const names = [];
  for (const p of made.pictures) {
    const data = await p.data.arrayBuffer();
    files.push(data);
    names.push({ name: p.name, type: 'image/png', sha256: await sha256(data), size: data.byteLength });
  }
  // "pagePicture": every word of the picture is in the text, so the archive need not read the picture.
  const extra = { address: made.url.slice(0, 2000), ...(made.text && !made.frames ? { pagePicture: true } : {}), pictures: made.pictures.length, width: made.width, height: made.rows, ...(made.cut ? { cut: made.cut } : {}) };
  try {
    await (await stored()).add(id, to, { url: made.url, title: made.title, takenAt: made.takenAt, text: made.text, files: names, extra }, files);
  } catch (err) {
    if (err instanceof OtherArchive) throw new Sorry('This browser was disconnected from the archive while the picture was made, so nothing was kept.');
    if ((err as { name?: string }).name === 'QuotaExceededError') throw new Sorry('This computer has no room left for the picture, so nothing was kept. Make room and click once more.');
    throw err;
  }
}

const waitingPage = async (id: string): Promise<Waiting | undefined> => (await (await stored()).waiting()).find((w) => w.id === id);

/** What became of a page that was put on this computer. Another run than the one asked may have sent it, and the person may have deleted it. */
async function outcomeOf(id: string, o?: Outcome): Promise<Outcome | undefined> {
  const last = (await chrome.storage.session.get('last')).last as Last | undefined;
  const end = o && o.state !== 'waits' ? o : last?.id === id ? last.outcome : undefined;
  if (end && end.state !== 'waits') return end;
  const w = await waitingPage(id);
  if (!w) return undefined;
  if (w.refused) return { state: 'refused', why: w.why ?? '' };
  return o ?? { state: 'waits', why: w.why ?? 'It has not been sent yet.', soon: w.there, key: w.why === KEY_TAKEN };
}

/** The answer in the button's window. `o` is empty if the page is neither here nor in the archive. */
function words(o: Outcome | undefined, now: Omit<Now, 'at'>): Omit<Now, 'at'> {
  const about = { tabId: now.tabId, url: now.url, id: now.id, stored: true, then: now.then };
  if (o?.state === 'kept') return { state: 'kept', text: now.then?.text ?? 'Kept', more: [now.then?.more, o.clock && clockWords(o.clock)].filter(Boolean).join(' '), part: now.then?.part, ...about };
  if (o?.state === 'refused') return { state: 'problem', text: 'Not kept', more: `${o.why} The picture is still on this computer. You find it in the settings of the button.`, ...about };
  if (o) return { state: 'waits', text: 'Not in the archive yet', more: `${o.why} ${o.key ? 'Until then the page waits on this computer.' : 'The page waits on this computer and is sent by itself while the browser is open.'}`, ...about };
  return { state: 'problem', text: 'Not kept', more: 'The page was deleted on this computer before the archive had it.', ...about };
}

async function archivePage(tabId: number): Promise<void> {
  await begun;
  const id = crypto.randomUUID();
  let now: Omit<Now, 'at'> = { state: 'working', text: 'One moment.', tabId, url: (await chrome.tabs.get(tabId).catch(() => undefined))?.url, id };
  const say = (text: string) => show((now = { ...now, text }));
  working = id;
  try {
    try {
      await say('One moment.');
      await chrome.storage.local.set({ atWork: { id, at: Date.now() } satisfies AtWork }).catch(() => undefined);
      // If the browser ends this part, the alarm starts it again, and then it says what became of the page.
      await chrome.alarms.create('watch', { periodInMinutes: 1 });
      await badge();
      const c = await (await stored()).connection();
      if (!c) throw new Sorry('Connect this browser with your archive first.');
      const made = await capturePage(tabId, (text) => void say(text));
      now = { ...now, then: { text: made.cut ? 'Kept, but not all of it' : 'Kept', more: made.cut ?? `${many(made.pictures.length, 'picture')} of the whole length, with the words, the address and the time.`, part: Boolean(made.cut) } };
      await say('The picture is made. It is being sent.');
      await keepOnDisk(id, c.address, made);
    } catch (err) {
      const o = await outcomeOf(id).catch(() => undefined);
      if (!o) return await answer({ ...now, state: 'problem', text: 'Not kept', more: err instanceof Sorry ? err.message : 'Something went wrong while the picture was made. Click once more.', then: undefined });
    }
    // From here on the page is on this computer, and nothing that goes wrong may be told as "Not kept".
    now = { ...now, stored: true };
    await show(now).catch(() => undefined);
    await chrome.storage.local.remove('atWork').catch(() => undefined);
    await plan().catch(() => undefined);
    let o: Outcome | undefined;
    // The archive answers "later" while it puts large pictures away. That takes seconds, so the answer is waited for.
    for (let tries = 0; tries < 20; tries++) {
      o = await outcomeOf(id, (await send().catch(() => undefined))?.outcomes.get(id));
      if (o?.state !== 'waits' || !o.soon) break;
      await say('The archive has the pictures and is putting them away.').catch(() => undefined);
      await sleep(3000);
    }
    const next = o?.state === 'kept' || o?.state === 'waits' ? await goesOn(tabId) : undefined;
    await answer({ ...words(o, now), next: next === 'more' });
    if (next) await openNext();
  } finally {
    working = undefined;
    await chrome.storage.local.remove('atWork').catch(() => undefined);
    await chrome.alarms.clear('watch').catch(() => undefined);
  }
}

// --- The weekly round ----------------------------------------------------------------------------------------------------

const reminder = async (): Promise<Reminder> => ({ ...NO_REMINDER, ...((await chrome.storage.local.get('reminder')).reminder as Reminder | undefined) });
const roundNow = async (): Promise<Round | undefined> => (await chrome.storage.session.get('round')).round as Round | undefined;

/** Sets the alarm, and says it now if the time came while the browser was closed. */
async function planReminder(changed: boolean): Promise<void> {
  const r = await reminder();
  if (!r.on || !r.pages.length) {
    await chrome.alarms.clear('reminder');
    await chrome.storage.local.remove('remindAt');
    return;
  }
  const at = Number((await chrome.storage.local.get('remindAt')).remindAt ?? 0);
  const due = !changed && at > 0 && at <= Date.now();
  if (due) await chrome.notifications.create('reminder', { type: 'basic', iconUrl: ICON, title: 'Time to archive your pages', message: `${many(r.pages.length, 'page')} on your list. They open one after the other, and you click on each.`, requireInteraction: true, buttons: [{ title: 'Start' }] });
  if (due || changed || !at) await chrome.storage.local.set({ remindAt: nextTime(new Date(), r.day, r.time).getTime() });
  await chrome.alarms.create('reminder', { when: Number((await chrome.storage.local.get('remindAt')).remindAt) });
}

async function startRound(): Promise<void> {
  await chrome.notifications.clear('reminder');
  const { pages } = await reminder();
  if (!pages.length) return;
  const tab = await chrome.tabs.create({ url: pages[0], active: true });
  await chrome.storage.session.set({ round: { pages, at: 0, tabId: tab.id! } satisfies Round });
}
/** Whether this page is one of the list, and whether another one follows. */
async function goesOn(tabId: number): Promise<'more' | 'last' | undefined> {
  const r = await roundNow();
  return r?.tabId === tabId ? (r.at + 1 < r.pages.length ? 'more' : 'last') : undefined;
}
async function openNext(): Promise<void> {
  const r = await roundNow();
  if (!r) return;
  if (r.at + 1 >= r.pages.length) {
    await chrome.storage.session.remove('round');
    await chrome.notifications.create('round', { type: 'basic', iconUrl: ICON, title: 'All pages of your list are done', message: (await reminder()).on ? 'You are reminded again next week.' : 'That was the last one.' });
    return;
  }
  await chrome.storage.session.set({ round: { ...r, at: r.at + 1 } satisfies Round });
  await sleep(1200);
  await chrome.tabs.update(r.tabId, { url: r.pages[r.at + 1] }).catch(() => chrome.storage.session.remove('round'));
}

// --- What happens ----------------------------------------------------------------------------------------------------------

/** Whether something was at work when this part was ended, and what became of it. Everything else waits for this. */
const begun: Promise<void> = (async () => {
  const now = await shown();
  const atWork = (await chrome.storage.local.get('atWork')).atWork as AtWork | undefined;
  if (now?.state === 'working') {
    const o = now.id ? await outcomeOf(now.id) : undefined;
    await answer(o || now.stored ? words(o, now) : { ...now, state: 'problem', text: 'Not kept', more: 'The browser ended the work before the picture was ready. Click once more.', then: undefined });
  } else if (atWork && !(await waitingPage(atWork.id))) {
    await notice('answer', 'Not kept', `The picture of a page was not finished (${new Date(atWork.at).toLocaleString()}), because the browser was closed. Nothing was kept of it. Open the page and click the button once more.`);
  }
  await chrome.storage.local.remove('atWork');
  await chrome.alarms.clear('watch');
  await badge();
  if (!(await chrome.alarms.get('send'))) await plan();
})().catch(() => undefined);

/** The person took the connection away. The store and the list are empty; what is left lies with the browser. */
async function disconnected(): Promise<void> {
  for (const a of ['reminder', 'send']) await chrome.alarms.clear(a);
  await chrome.notifications.clear('reminder');
  await chrome.storage.session.remove(['round', 'last', ...(busy ? [] : ['now'])]);
  await badge();
  // What is at work now still writes its answer down. That goes too as soon as it is done; nobody has to wait for it.
  const work = [busy, sending];
  void awake(async () => {
    await Promise.allSettled(work);
    // Connected again in the meantime: what stands there now belongs to the new connection.
    if (await (await stored()).connection()) return;
    await chrome.storage.session.remove(['now', 'last']);
    await chrome.storage.local.remove(['refused', 'reported']);
    await badge();
  }).catch(() => undefined);
}

async function connected(): Promise<void> {
  const c = await (await stored()).connection();
  if (!c) return;
  await tellArchive(new Archive(c)).catch(() => undefined);
  await send();
}

chrome.runtime.onMessage.addListener((m: Message, sender, reply) => {
  // Only the button's own window and its settings may ask for something. A web page has no say here.
  if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return;
  if (m.do === 'archive') {
    if (busy) return reply({ taken: false });
    busy = awake(() => archivePage(m.tabId)).finally(() => {
      busy = undefined;
      void badge();
    });
    reply({ taken: true });
    return;
  }
  const work = { send: () => send(m.do === 'send' && m.again), hello: () => begun, connected, disconnected, changed: () => planReminder(true).then(badge), round: startRound, skip: openNext, stop: () => chrome.storage.session.remove('round') }[m.do];
  if (!work) return;
  void awake(async () => {
    try {
      await work();
    } catch {
      // What waits is still there and is tried again.
    }
    reply({ taken: true });
  });
  return true;
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'send') void awake(() => send());
  if (a.name === 'reminder') void planReminder(false);
  // "watch" has done its work by starting this part.
});
const start = () => {
  void planReminder(false);
  void awake(() => send());
};
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener((d) => {
  start();
  if (d.reason === 'install') void chrome.runtime.openOptionsPage();
});
chrome.notifications.onClicked.addListener((id) => {
  if (id === 'reminder') return void startRound();
  void chrome.notifications.clear(id);
  if (id === 'key' || id === 'refused') void chrome.runtime.openOptionsPage();
});
chrome.notifications.onButtonClicked.addListener((id) => {
  if (id === 'reminder') void startRound();
});
