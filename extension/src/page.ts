/**
 * What runs inside the page after the click: finds what scrolls, lets the page load as it is scrolled, keeps bars that
 * stay on the screen from being pictured again and again, and gathers the words. At the end the page is as it was.
 * It runs beside the page's own scripts, which can't see it, and it sends nothing anywhere.
 */
import { guesses } from './join.js';
import { Words } from './words.js';

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
export interface Begun {
  /** Why this page can't be pictured. */
  readonly problem?: 'pdf' | 'pinched' | 'busy';
  readonly url: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  /** The part of the window that scrolls: all of it on most pages. */
  readonly box: Box;
  readonly scrolls: boolean;
  /** There is more of the page than the window shows, but it can't be scrolled now, for example because something lies over it. */
  readonly stuck: boolean;
  /** Bars at the bottom edge cover a part of the page. They are left out of the long picture. */
  readonly bars: boolean;
}
export interface Loaded {
  readonly done: boolean;
  readonly high: number;
}
export interface Step {
  /** The end was on the screen already. */
  readonly end: boolean;
  /** Where the page should have gone since the last screen, in points of the page. The likeliest first. */
  readonly moved: readonly number[];
  readonly high: number;
  /** The things on the page don't say where the last screen is now, or that a part lies between the two. Only the pictures can prove that they join. */
  readonly doubt: boolean;
}
/** Where things near the lower edge of a screen were, and how far the page was scrolled and how high it was then. */
interface Marks {
  at: number;
  high: number;
  readonly tops: ReadonlyArray<{ readonly el: Element; readonly top: number }>;
}

export interface PageText {
  readonly text: string;
  readonly title: string;
  /** There were more words than the archive takes. */
  readonly full: boolean;
  /** Frames of other addresses are on the page. Their words can't be read from it. */
  readonly frames: boolean;
}

interface Styled {
  readonly el: HTMLElement;
  readonly had: boolean;
  readonly was: ReadonlyArray<readonly [string, string, string]>;
}

/** Without a word from the extension for this long the page is put back as it was. */
const FORGOTTEN = 30_000;
/** Both of two screens show at least this much. */
const OVERLAP = 96;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Waits until the browser has drawn. A page in the background never draws, so there is an end to the waiting. */
const drawn = () => Promise.race([new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))), sleep(400)]);

function shadowOf(el: Element): ShadowRoot | null {
  if (el.shadowRoot) return el.shadowRoot;
  if (!el.localName.includes('-') || !(el instanceof HTMLElement)) return null;
  try {
    return chrome.dom.openOrClosedShadowRoot(el);
  } catch {
    return null;
  }
}
function* everything(root: Document | ShadowRoot): Generator<Element> {
  for (const el of root.querySelectorAll('*')) {
    yield el;
    const inside = shadowOf(el);
    if (inside) yield* everything(inside);
  }
}
const parentOf = (el: Element): Element | null => el.parentElement ?? (el.getRootNode() instanceof ShadowRoot ? (el.getRootNode() as ShadowRoot).host : null);
function holds(outer: Element, inner: Element | null): boolean {
  for (let e = inner; e; e = parentOf(e)) if (e === outer) return true;
  return false;
}
function at(x: number, y: number): Element | null {
  let el = document.elementFromPoint(x, y);
  for (;;) {
    const deeper = el && shadowOf(el)?.elementFromPoint(x, y);
    if (!deeper || deeper === el) return el;
    el = deeper;
  }
}
/** An element with position "fixed" stays on the screen, unless something around it makes it scroll along. */
function staysOnScreen(el: Element): boolean {
  for (let e = parentOf(el); e; e = parentOf(e)) {
    const s = getComputedStyle(e);
    if (s.transform !== 'none' || s.translate !== 'none' || s.rotate !== 'none' || s.scale !== 'none' || s.perspective !== 'none' || s.filter !== 'none' || (s.backdropFilter && s.backdropFilter !== 'none')) return false;
    if (/paint|layout|strict|content/.test(s.contain) || /transform|translate|perspective|filter/.test(s.willChange) || (s.containerType && s.containerType !== 'normal')) return false;
  }
  return true;
}

class PageWork {
  private readonly styled: Styled[] = [];
  private readonly hidden = new Set<Element>();
  private readonly unstuck = new Set<Element>();
  private readonly words = new Words();
  private readonly stops: Array<() => void> = [];
  private scroller: HTMLElement;
  private whole = true;
  private box: Box;
  private readonly startAt: readonly [number, number];
  /** Where the page has to stay, and how high it was when it was put there. */
  private expected = 0;
  private highThen = 0;
  /** The marks of the screen before, and of the newest one. */
  private last: Marks | undefined;
  private marks: Marks | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private loadTop = 0;
  over = false;

  constructor() {
    this.scroller = (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
    this.box = this.findScroller();
    this.startAt = [this.scroller.scrollLeft, this.scroller.scrollTop];
    this.expected = this.scroller.scrollTop;
  }

  /** Called by each step, so that a page is never left changed if the extension is gone. */
  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end(), FORGOTTEN);
  }

  private findScroller(): Box {
    const w = innerWidth;
    const h = innerHeight;
    const all: Box = { x: 0, y: 0, w, h };
    const root = this.scroller;
    // A page that a person can't scroll (a window lies over it) isn't scrolled here either.
    const locked = [document.documentElement, document.body].some((e) => e && /hidden|clip/.test(getComputedStyle(e).overflowY));
    const pageScrolls = !locked && root.scrollHeight > h + 4;
    const seen = (el: Element): Box => {
      const r = el.getBoundingClientRect();
      const x = Math.max(0, r.left + el.clientLeft);
      const y = Math.max(0, r.top + el.clientTop);
      return { x, y, w: Math.min(w, r.left + el.clientLeft + el.clientWidth) - x, h: Math.min(h, r.top + el.clientTop + el.clientHeight) - y };
    };
    const share = (b: Box) => (b.w > 0 && b.h > 0 ? (b.w * b.h) / (w * h) : 0);
    // The body scrolls by itself only if the page around it doesn't take that over.
    const bodyToo = getComputedStyle(document.documentElement).overflowY !== 'visible';
    const canScroll = (el: Element): el is HTMLElement => el instanceof HTMLElement && el !== root && (el !== document.body || bodyToo) && el.scrollHeight > el.clientHeight + 4 && /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
    let found: HTMLElement | undefined;
    // First what lies in the middle of the window: a post or a chat that is open over the page.
    for (let el = at(w / 2, h / 2); el; el = parentOf(el)) {
      if (!canScroll(el)) continue;
      let over = false;
      for (let e: Element | null = el; e; e = parentOf(e)) if (getComputedStyle(e).position === 'fixed') over = true;
      if (share(seen(el)) >= (pageScrolls && !over ? 0.7 : 0.2)) {
        found = el;
        break;
      }
    }
    if (!found && !pageScrolls) {
      let most = 0.2;
      for (const el of everything(document)) {
        if (!canScroll(el) || share(seen(el)) <= most) continue;
        most = share(seen(el));
        found = el;
      }
    }
    if (!found) {
      this.scrolls = pageScrolls;
      this.stuck = locked && root.scrollHeight > h + 4;
      return all;
    }
    this.scroller = found;
    this.whole = false;
    this.scrolls = true;
    return seen(found);
  }
  private scrolls = false;
  private stuck = false;

  private style(el: HTMLElement, wanted: Readonly<Record<string, string>>): void {
    this.styled.push({ el, had: el.hasAttribute('style'), was: Object.keys(wanted).map((k) => [k, el.style.getPropertyValue(k), el.style.getPropertyPriority(k)] as const) });
    for (const [k, v] of Object.entries(wanted)) el.style.setProperty(k, v, 'important');
  }

  begin(): Begun {
    const facts = { url: location.href, title: document.title, width: innerWidth, height: innerHeight, box: this.box, scrolls: this.scrolls, stuck: this.stuck };
    if (document.contentType === 'application/pdf') return { ...facts, problem: 'pdf', bars: false };
    if (Math.abs((visualViewport?.scale ?? 1) - 1) > 0.01) return { ...facts, problem: 'pinched', bars: false };
    return { ...facts, bars: this.scrolls && this.fixed().some((el) => this.isLow(el)) };
  }

  /** Makes the page ready: no scroll bar in the picture, no gliding, and the person's own scrolling waits. */
  prepare(): Box {
    this.style(this.scroller, { 'scrollbar-width': 'none', 'scroll-behavior': 'auto', 'scroll-snap-type': 'none' });
    if (this.whole && document.body && document.body !== this.scroller) this.style(document.body, { 'scrollbar-width': 'none', 'scroll-behavior': 'auto', 'scroll-snap-type': 'none' });
    const hold = (e: Event) => e.preventDefault();
    const keys = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    // The browser tells of a scrolling before it draws, so a page that jumps by itself is back in its place before anybody sees it.
    const stay = () => this.stay();
    addEventListener('scroll', stay, { capture: true, passive: true });
    addEventListener('wheel', hold, { capture: true, passive: false });
    addEventListener('touchmove', hold, { capture: true, passive: false });
    addEventListener('keydown', keys, { capture: true });
    this.stops.push(
      () => removeEventListener('scroll', stay, { capture: true }),
      () => removeEventListener('wheel', hold, { capture: true }),
      () => removeEventListener('touchmove', hold, { capture: true }),
      () => removeEventListener('keydown', keys, { capture: true }),
    );
    if (!this.whole) {
      const r = this.scroller.getBoundingClientRect();
      const x = Math.max(0, r.left + this.scroller.clientLeft);
      const y = Math.max(0, r.top + this.scroller.clientTop);
      this.box = { x, y, w: Math.min(innerWidth, r.left + this.scroller.clientLeft + this.scroller.clientWidth) - x, h: Math.min(innerHeight, r.top + this.scroller.clientTop + this.scroller.clientHeight) - y };
    }
    return this.box;
  }

  private get high(): number {
    return this.scroller.scrollHeight;
  }
  private go(top: number): void {
    // A whole number of dots on the screen, so that the next picture goes on exactly where this one ends.
    this.scroller.scrollTo({ top: Math.round(top * devicePixelRatio) / devicePixelRatio, left: 0, behavior: 'instant' });
    this.expected = this.scroller.scrollTop;
    this.highThen = this.high;
  }
  /** Puts the page back if it moved by itself. */
  private stay(): void {
    const off = this.scroller.scrollTop - this.expected;
    if (this.over || Math.abs(off) <= 1) return;
    if (this.changedAbove(off)) {
      this.expected += off;
      this.highThen = this.high;
      // While a new screen is made ready both are the same.
      for (const m of new Set([this.last!, this.marks!])) {
        m.at += off;
        m.high += off;
      }
    } else this.scroller.scrollTo({ top: this.expected, left: 0, behavior: 'instant' });
  }
  /** Something above grew or went away, and the browser scrolled by as much, so that the same things stay on the screen. */
  private changedAbove(off: number): boolean {
    const grown = this.high - this.highThen;
    if (!this.last || !this.marks || (off > 0 ? grown < off - 1 : grown > off + 1)) return false;
    const went = this.expected - this.marks.at;
    return this.marks.tops.some(({ el, top }) => el.isConnected && Math.abs(el.getBoundingClientRect().top - (top - went)) <= 1);
  }
  private atEnd(): boolean {
    return this.expected + this.box.h >= this.high - 2;
  }

  /** One screen further, so that pictures and older posts load. `most`: how much of the page is wanted. */
  async load(most: number): Promise<Loaded> {
    this.go(this.loadTop);
    await sleep(120);
    this.stay();
    this.gather();
    if (this.expected + this.box.h >= most) return { done: true, high: this.high };
    if (this.atEnd()) {
      // More may come: a feed fetches its next posts when its end is reached.
      const before = this.high;
      for (let i = 0; i < 15 && this.high <= before; i++) await sleep(100);
      if (this.high <= before) {
        await this.pictures(5000);
        return { done: this.atEnd(), high: this.high };
      }
    }
    this.loadTop = this.expected + this.box.h * 0.9;
    return { done: false, high: this.high };
  }

  /** Waits for pictures that are on the screen or were asked for already. */
  private async pictures(most: number): Promise<void> {
    const end = Date.now() + most;
    const waits = () =>
      [...document.images].some((i) => {
        if (i.complete || !i.currentSrc) return false;
        const r = i.getBoundingClientRect();
        return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
      });
    while (waits() && Date.now() < end) await sleep(60);
  }

  /** The top of the page, ready for the first screen. */
  async first(): Promise<Step> {
    this.go(0);
    await sleep(60);
    if (this.scrolls) this.clear(true);
    await this.pictures(4000);
    await drawn();
    this.stay();
    this.gather();
    this.remember();
    return { end: false, moved: [0], high: this.high, doubt: false };
  }

  /** The next screen. */
  async next(): Promise<Step> {
    this.stay();
    if (!this.scrolls || this.atEnd()) return { end: true, moved: [0], high: this.high, doubt: false };
    this.last = this.marks;
    this.go(this.expected + this.room);
    return this.settle();
  }
  /** How far one step goes: both screens show a strip of the page. */
  private get room(): number {
    return Math.max(8, this.box.h - Math.min(OVERLAP, this.box.h / 3));
  }
  /** Waits until the screen is drawn, and measures how far the page went since the last one. */
  private async settle(): Promise<Step> {
    await sleep(80);
    this.clear(false);
    await this.pictures(4000);
    await drawn();
    let { moved, doubt } = this.movedBy();
    // Something above went away meanwhile, and a part of the page would be skipped: go back as far as that.
    for (let i = 0; i < 3 && moved[0] > this.room + 1; i++) {
      this.go(this.expected - (moved[0] - this.room));
      await drawn();
      ({ moved, doubt } = this.movedBy());
    }
    this.gather();
    this.remember();
    return { end: false, moved, high: this.high, doubt: doubt || moved[0] > this.room + 1 };
  }

  /** False if the page moved by itself, or the things on the screen did, after it was made ready. */
  held(): boolean {
    if (!this.scrolls) return true;
    if (Math.abs(this.scroller.scrollTop - this.expected) > 1) {
      this.stay();
      return false;
    }
    const m = this.marks;
    if (!m) return true;
    const off = m.tops.filter(({ el }) => el.isConnected).map(({ el, top }) => el.getBoundingClientRect().top - (top - (this.expected - m.at)));
    return !off.length || Math.abs(off[0]) <= 1 || off.some((o) => Math.abs(o - off[0]) > 1);
  }
  /** After `held` said no: the page goes back to its place and is measured anew, and the screen is taken once more. */
  async back(): Promise<Step> {
    this.go(this.expected);
    if (this.last) return this.settle();
    await this.pictures(4000);
    await drawn();
    if (this.marks) {
      this.gather();
      this.remember();
    }
    return { end: false, moved: [0], high: this.high, doubt: false };
  }

  /** Things near the lower edge. Where they are on the next screen says how far the page really went. */
  private remember(): void {
    const tops: Array<{ el: Element; top: number }> = [];
    const y = this.box.y + this.box.h - 3;
    for (const part of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      let el = at(this.box.x + this.box.w * part, y);
      for (let up = 0; el && up < 3 && tops.length < 12; up++, el = parentOf(el)) {
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.height < innerHeight * 2 && !tops.some((a) => a.el === el)) tops.push({ el, top: r.top });
      }
    }
    this.marks = { at: this.expected, high: this.high, tops };
  }
  private movedBy(): Pick<Step, 'moved' | 'doubt'> {
    this.stay();
    const scrolled = this.expected - (this.last?.at ?? this.expected);
    const votes = new Map<number, number>();
    let there = false;
    for (const a of this.last?.tops ?? []) {
      const r = a.el.isConnected ? a.el.getBoundingClientRect() : undefined;
      if (!r || r.height === 0) continue;
      there = true;
      const m = Math.round((a.top - r.top) * 4) / 4;
      if (m >= 0 && m <= this.box.h * 2) votes.set(m, (votes.get(m) ?? 0) + 1);
    }
    return guesses(scrolled, this.high - (this.last?.high ?? this.high), votes, there);
  }

  /** What stays on the screen while the page scrolls, and can be seen. */
  private fixed(): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const el of everything(document)) {
      if (!(el instanceof HTMLElement) || this.hidden.has(el)) continue;
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' || s.visibility === 'hidden' || s.opacity === '0' || holds(el, this.scroller) || !staysOnScreen(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth || this.isBackground(el, r)) continue;
      out.push(el);
    }
    return out;
  }
  private isLow(el: Element): boolean {
    const r = el.getBoundingClientRect();
    return r.top > innerHeight / 2;
  }
  /** A colour or picture behind the whole page. Without it light words would stand on white. */
  private isBackground(el: HTMLElement, r: DOMRect): boolean {
    return r.width * r.height >= innerWidth * innerHeight * 0.9 && !(Number(getComputedStyle(el).zIndex) > 0) && !el.innerText.trim();
  }

  /** Bars and buttons that stay on the screen are pictured once. Rows that stick to the edge go back to their own place. */
  private clear(first: boolean): void {
    for (const el of this.fixed()) {
      if (first && !this.isLow(el)) continue;
      this.hidden.add(el);
      // Not "visibility": what is hidden that way loses its words.
      this.style(el, { opacity: '0', transition: 'none', 'pointer-events': 'none' });
    }
    for (const el of everything(document)) {
      if (!(el instanceof HTMLElement) || this.unstuck.has(el) || getComputedStyle(el).position !== 'sticky') continue;
      this.unstuck.add(el);
      this.style(el, { position: 'relative', inset: 'auto', transition: 'none' });
    }
  }

  private gather(): void {
    const parts = [document.body?.innerText ?? ''];
    for (const el of everything(document)) {
      const inside = shadowOf(el);
      if (inside) for (const c of inside.children) if (c instanceof HTMLElement && !/^(style|script|template)$/.test(c.localName)) parts.push(c.innerText);
      if (el instanceof HTMLIFrameElement) {
        try {
          parts.push(el.contentDocument?.body?.innerText ?? '');
        } catch {
          // A frame of another address keeps its words to itself. It is in the picture.
        }
      }
    }
    this.words.add(parts.filter(Boolean).join('\n'));
  }
  text(): PageText {
    // Words in a frame of another address stand in the picture only.
    const frames = [...everything(document)].some((el) => {
      if (!(el instanceof HTMLIFrameElement) || el.contentDocument) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width >= 100 && r.height >= 40 && s.visibility !== 'hidden' && s.opacity !== '0';
    });
    return { text: this.words.all(), title: document.title, full: this.words.full, frames };
  }

  /** Everything back as it was. */
  end(): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.timer);
    for (const s of this.stops) s();
    for (const s of this.styled.reverse()) {
      for (const [k, v, p] of s.was) {
        if (v) s.el.style.setProperty(k, v, p);
        else s.el.style.removeProperty(k);
      }
      if (!s.had && !s.el.getAttribute('style')) s.el.removeAttribute('style');
    }
    this.scroller.scrollTo({ left: this.startAt[0], top: this.startAt[1], behavior: 'instant' });
  }
}

export type PageCall = 'begin' | 'prepare' | 'load' | 'first' | 'next' | 'held' | 'back' | 'text' | 'end';
export interface PageAnswers {
  begin: Begun;
  prepare: Box;
  load: Loaded;
  first: Step;
  next: Step;
  held: boolean;
  back: Step;
  text: PageText;
  end: void;
}

const place = globalThis as { archiveSuitePage?: (call: PageCall, input?: number) => unknown };
let work: PageWork | undefined;
place.archiveSuitePage = (call, input) => {
  if (call === 'begin') {
    work?.end();
    work = new PageWork();
  }
  if (!work || work.over) return undefined;
  work.touch();
  return call === 'load' ? work.load(input ?? 0) : work[call]();
};
