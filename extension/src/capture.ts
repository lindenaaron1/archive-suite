/** Makes the picture of a page: scrolls it, takes a picture of each screen, and joins them. Runs only after a click. */
import { joins, moved, rowMarks } from './join.js';
import { Sorry } from './line.js';
import type { PageAnswers, PageCall, Step } from './page.js';
import { LongPicture, type Drawn } from './picture.js';
import { NO_PAGE } from './state.js';

/** So much of a page is kept, in points of the page. About 50 screens. */
export const LONGEST = 50_000;
/** A page that goes on loading is given up after this time; what is there by then is kept. */
export const LOADING = 60_000;
/** So long pictures are taken. The browser ends a work of five minutes. */
const PICTURING = 180_000;
/** The browser allows two pictures of a screen in a second. */
const PACE = 520;

export interface Made {
  readonly url: string;
  readonly title: string;
  readonly takenAt: string;
  readonly text: string;
  readonly pictures: readonly Drawn[];
  readonly width: number;
  readonly rows: number;
  /** What is missing, in plain words, if not all of the page is there. */
  readonly cut?: string;
  /** Frames of other addresses stand in the picture, and their words aren't in `text`. */
  readonly frames: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const LEFT_THE_PAGE = 'The page was left while its picture was made, so nothing was kept. Stay on the page until it says "Kept", and click once more.';
export const OTHER_ADDRESS = 'The page changed its address while its picture was made, so nothing was kept: two pages could be mixed. Click once more. A page that changes its address by itself as it is scrolled can\'t be kept with the button.';
export const MOVED = 'The page moved or changed by itself while its picture was made. A part of it may be missing in the picture.';
const STUCK = 'The page can\'t be scrolled now, so only what the window shows is in the picture.';
const STOPPED = 'The page did not scroll on to its end. The rest is missing in the picture.';
const WORDS = 'The page has more words than the archive takes for one page. The rest of them stands in the picture only.';
/** The archive takes so many letters of a title. */
const TITLE = 2000;

/**
 * Whether the picture has clearly fewer rows than the page. Each step may be a row or two off, and a page changes a little
 * while its last pictures load.
 */
export const tooShort = (rows: number, page: number, scale: number): boolean => rows < page - 60 * scale - page / 200;

/** Addresses without the part that only says where to scroll to. Some programs keep the whole place in it, so then it stays. */
export function cleanAddress(href: string): string {
  const u = new URL(href);
  u.username = '';
  u.password = '';
  if (!/^#[!/]/.test(u.hash)) u.hash = '';
  return u.href;
}

let lastShot = 0;

export async function capturePage(tabId: number, say: (text: string) => void): Promise<Made> {
  const takenAt = new Date().toISOString();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url) throw new Sorry('Click the button of Archive Suite in the bar of the browser once more, then "Archive this page".');
  if (!/^https?:/.test(tab.url)) throw new Sorry(/^file:/.test(tab.url) ? 'This is a file on your computer. Put it into the archive with Upload on the web page.' : NO_PAGE);

  let documentId = '';
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, files: ['page.js'] });
    documentId = r.documentId;
  } catch {
    throw new Sorry(NO_PAGE);
  }
  let address: string | undefined;
  const ask = async <K extends PageCall>(call: K, input?: number): Promise<PageAnswers[K]> => {
    let r: { result?: { answer?: unknown; href: string } } | undefined;
    try {
      // The same document each time: if the page changed to another one, this fails and nothing is mixed.
      [r] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: async (c: string, i: number | null) => ({ answer: await (globalThis as unknown as { archiveSuitePage(c: string, i?: number): unknown }).archiveSuitePage(c, i ?? undefined), href: location.href }), args: [call, input ?? null] as [string, number | null] });
    } catch {
      throw new Sorry(LEFT_THE_PAGE);
    }
    const answer = r?.result?.answer;
    if (call !== 'end') {
      if (answer === undefined || answer === null) throw new Sorry(LEFT_THE_PAGE);
      // Programs on the web show another page without loading one: the document stays, and only the address says so.
      const now = cleanAddress(r!.result!.href);
      if (now !== (address ??= now)) throw new Sorry(OTHER_ADDRESS);
    }
    return answer as PageAnswers[K];
  };

  // Another tab must never get into the picture.
  let left = false;
  const watch = (i: { tabId: number; windowId: number }) => {
    if (i.windowId === tab.windowId && i.tabId !== tabId) left = true;
  };
  chrome.tabs.onActivated.addListener(watch);
  const here = async () => {
    const t = await chrome.tabs.get(tabId).catch(() => undefined);
    if (left || !t?.active || t.windowId !== tab.windowId) throw new Sorry(LEFT_THE_PAGE);
  };

  /** The screen. If the page doesn't keep still, it is put back and measured anew; `slipped` says that even that didn't help. */
  const shoot = async (): Promise<{ screen: ImageBitmap; step?: Step; slipped: boolean }> => {
    let step: Step | undefined;
    for (let tries = 0; ; tries++) {
      // If the clock was set back meanwhile, the last picture lies in the future.
      await sleep(Math.min(PACE, Math.max(0, lastShot + PACE - Date.now())));
      await here();
      lastShot = Date.now();
      let data: string;
      try {
        data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      } catch (err) {
        await here();
        if (tries >= 4) throw new Sorry('The browser gave no picture of this page. Make its window visible and click once more.', { cause: err });
        await sleep(600);
        continue;
      }
      await here();
      const held = await ask('held');
      if (held || tries >= 4) return { screen: await createImageBitmap(await (await fetch(data)).blob()), step, slipped: !held };
      step = await ask('back');
    }
  };

  try {
    const page = await ask('begin');
    if (page.problem === 'pdf') throw new Sorry('This is a PDF. Save it on your computer and put it into the archive with Upload on the web page.');
    if (page.problem === 'pinched') throw new Sorry('The page is enlarged with two fingers. Make it small again and click once more.');

    const extra: Drawn[] = [];
    if (page.bars) {
      // The long picture leaves these bars out, so the screen as it was is kept beside it.
      const { screen: s } = await shoot();
      const one = new LongPicture(s.width);
      await one.add(s, 0, s.width, 0, s.height);
      extra.push(...(await one.finish()).map((p) => ({ ...p, name: 'screen-as-it-was.png' })));
      s.close();
    }

    const box = await ask('prepare');
    const missing = new Set<string>(page.stuck ? [STUCK] : []);
    if (page.scrolls) {
      const until = Date.now() + LOADING;
      for (;;) {
        const l = await ask('load', LONGEST);
        await here();
        say('The page is loading as it is scrolled.');
        if (l.done) break;
        if (Date.now() > until) {
          missing.add('The page went on loading for more than a minute. What was there by then is kept.');
          break;
        }
      }
    }

    let step = await ask('first');
    let { screen, step: again, slipped } = await shoot();
    step = again ?? step;
    if (slipped) missing.add(MOVED);
    const width = screen.width;
    const scale = width / page.width;
    const px = (n: number) => Math.round(n * scale);
    const from = Math.min(px(box.x), width);
    const wide = Math.min(px(box.x + box.w), width) - from;
    const top = Math.min(px(box.y), screen.height);
    const bottom = Math.min(px(box.y + box.h), screen.height);
    const marksOf = (s: ImageBitmap): Uint32Array => {
      const c = new OffscreenCanvas(wide, bottom - top);
      const pen = c.getContext('2d', { alpha: false, willReadFrequently: true })!;
      pen.drawImage(s, from, top, wide, bottom - top, 0, 0, wide, bottom - top);
      return rowMarks(pen.getImageData(0, 0, wide, bottom - top).data, wide, bottom - top);
    };

    const long = new LongPicture(width);
    await long.add(screen, 0, width, 0, page.scrolls ? bottom : screen.height);
    if (page.scrolls) {
      let marks = marksOf(screen);
      const until = Date.now() + PICTURING;
      let still = 0;
      for (let n = 2; ; n++) {
        const have = long.rows / scale;
        say(`Picture ${n - 1} of about ${Math.max(n, Math.ceil(Math.min(step.high, LONGEST) / Math.max(1, box.h - 96)))}.`);
        step = await ask('next');
        if (step.end) break;
        if (have >= LONGEST || Date.now() > until) {
          missing.add(`${have >= LONGEST ? 'The page is very long.' : 'Its picture took longer than three minutes.'} Its first ${Math.round(have).toLocaleString('en-US')} points are kept.`);
          break;
        }
        const { screen: now, step: again, slipped } = await shoot();
        step = again ?? step;
        if (slipped) missing.add(MOVED);
        if (now.width !== width || now.height !== screen.height) {
          now.close();
          throw new Sorry('The window changed its size while the picture was made, so nothing was kept. Click once more.');
        }
        const after = marksOf(now);
        const m = moved(marks, after, step.moved.map((x) => x * scale), px(56));
        if (step.doubt && !joins(marks, after, m, px(56))) missing.add(MOVED);
        if (m > 0) await long.add(now, from, wide, bottom - m, m);
        still = m > 0 ? 0 : still + 1;
        marks = after;
        screen.close();
        screen = now;
        if (still > 2) {
          missing.add(STOPPED);
          break;
        }
      }
      // Below a part that scrolls by itself, the frame of the page goes on.
      if (bottom < screen.height) await long.add(screen, 0, width, bottom, screen.height - bottom);
      if (!missing.size && tooShort(long.rows, top + step.high * scale + screen.height - bottom, scale)) missing.add(MOVED);
    }
    screen.close();
    const words = await ask('text');
    if (words.full) missing.add(WORDS);
    return { url: cleanAddress(page.url), title: (words.title || page.title).slice(0, TITLE), takenAt, text: words.text, pictures: [...(await long.finish()), ...extra], width, rows: long.rows, cut: [...missing].join(' ') || undefined, frames: words.frames };
  } finally {
    chrome.tabs.onActivated.removeListener(watch);
    await ask('end').catch(() => undefined);
  }
}
