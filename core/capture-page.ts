/**
 * Opens a public page in Chromium like an ordinary visitor, without a sign-in, and takes all of it: a full-length picture,
 * a PDF, the page as sent, its words, and a WARC file with everything the browser got.
 */
import { existsSync } from 'node:fs';
import type { Browser, CDPSession, HTTPRequest, Page, Target } from 'puppeteer-core';
import type { BrowserPages, PagePicture } from './browser-page.js';
import { Problem } from './contract.js';
import type { Lookup } from './net.js';
import { countsVisitors, leadsInside, unsafeAddress } from './page-check.js';
import { openGate, type Gate } from './page-gate.js';
import { joinPng } from './png.js';
import { ROBOT_NAME } from './robots.js';
import { makeWarc, type Exchange } from './warc.js';

export interface BrowserStart {
  readonly executablePath: string;
  readonly args: readonly string[];
  /** Tests: also pages on this computer. */
  readonly allowLocal?: boolean;
  /** Tests: how a name is looked up, which answers count as inside, and smaller limits. */
  readonly lookup?: Lookup;
  readonly inside?: (address: string) => boolean;
  readonly limits?: Partial<Limits>;
}

interface Limits {
  /** The most one answer may weigh to be kept in the WARC file. */
  readonly oneBody: number;
  /** The most all kept answers may weigh together. */
  readonly allBodies: number;
  /** The most a page may bring in over the network before its way out is shut. */
  readonly traffic: number;
}

const WIDTH = 1280;
/** Chromium draws at most 16,384 dots at once, so a long page is taken in strips. */
const STRIP = 6000;
/** Longer pages are cut here; the words and the WARC file still have everything. */
const TALLEST = 60_000;
const LIMITS: Limits = { oneBody: 50 * 1024 * 1024, allBodies: 200 * 1024 * 1024, traffic: 400 * 1024 * 1024 };
const HOME = 'https://github.com/lindenaaron1/archive-suite';

/** No window but the one that was asked for, and no call between two browsers by a way of its own. */
const OWN_ARGS = ['--block-new-web-contents', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
const NOT_WANTED = ['--disable-popup-blocking'];
/**
 * Down to the end and back, so that pictures load that wait to be seen. It is a text on purpose: the tool that runs this
 * program from its source writes a helper of its own into functions, and inside the page there is no such helper.
 */
const SCROLL_THROUGH = `(async () => {
  const height = () => Math.max(document.body?.scrollHeight ?? 0, document.documentElement.scrollHeight);
  for (let y = 0; y < Math.min(height(), 60000); y += 700) {
    window.scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 80));
  }
  window.scrollTo(0, 0);
})()`;

/** Runs in every document before its own scripts: what could send something past the gate is taken away. */
const BEFORE_THE_PAGE = "for (const n of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) { try { delete globalThis[n]; } catch (e) {} }";

declare const document: { body: { scrollHeight: number; innerText: string } | null; documentElement: { scrollHeight: number } };
declare const window: { scrollTo(x: number, y: number): void };

/** What the browser says when the page went on to another one while it was being looked at. */
const LEFT = /context was destroyed|cannot find context|navigated or closed/i;

/** So long a browser has to close by itself. */
const CLOSING = 10_000;

/** Closes a browser, and ends it if it doesn't close by itself. */
async function shut(browser: Browser): Promise<void> {
  const alone = browser.process();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([browser.close().catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, CLOSING)))]);
  clearTimeout(timer);
  if (alone && alone.exitCode === null && alone.signalCode === null) alone.kill('SIGKILL');
}

/**
 * Each page gets a browser of its own, which is closed afterwards. So nothing of one page is there for the next, and the
 * way out is given to the browser at its start: the Chromium for Lambda runs as a single process, in which a second
 * profile with a way out of its own breaks the browser.
 */
export class ChromePages implements BrowserPages {
  private readonly browsers = new Set<Browser>();
  constructor(private readonly start: () => Promise<BrowserStart>, private readonly now: () => Date = () => new Date()) {}

  /** No way out but the gate, also for addresses on this computer. */
  private async launch(s: BrowserStart, gate: Gate): Promise<Browser> {
    const { default: puppeteer } = await import('puppeteer-core');
    const args = (await puppeteer.defaultArgs({ args: [...s.args, ...OWN_ARGS, `--proxy-server=${gate.address}`, '--proxy-bypass-list=<-loopback>'], headless: 'shell' })).filter((a) => !NOT_WANTED.includes(a));
    const browser = await puppeteer.launch({ executablePath: s.executablePath, args, ignoreDefaultArgs: NOT_WANTED, headless: 'shell', defaultViewport: { width: WIDTH, height: 900, deviceScaleFactor: 1 } });
    this.browsers.add(browser);
    return browser;
  }

  async open(address: string): Promise<PagePicture> {
    const start = await this.start();
    const inside = start.allowLocal ? () => false : start.inside;
    const refuse = (a: string): boolean => (start.allowLocal ? !/^(https?|data|blob):/.test(a) : unsafeAddress(a));
    const no = (): Problem => new Problem('setup', `The address ${address.slice(0, 200)} can't be opened. It has to be a page on the public internet.`);
    if (refuse(address) || (!start.allowLocal && (await leadsInside(new URL(address).hostname, start.lookup, inside)))) throw no();
    // The check above is for a clear answer before the browser starts. What holds is the gate: it checks every connection.
    const gate = await openGate({ lookup: start.lookup, inside, most: start.limits?.traffic ?? LIMITS.traffic });
    try {
      const browser = await this.launch(start, gate);
      try {
        return await this.take(await browser.newPage(), address, refuse, (await browser.version()).replace(/^[^/]*\//, ''), gate, { ...LIMITS, ...start.limits }, no);
      } catch (err) {
        if (err instanceof Problem) throw err;
        if (gate.refused.has(hostOf(address))) throw no();
        const text = String((err as Error).message);
        if (/net::ERR_(?!ABORTED|BLOCKED|INSUFFICIENT|FAILED)/.test(text)) throw new Problem('network', `The page ${address.slice(0, 200)} can't be reached. Check the address.`);
        if (/timeout/i.test(text)) throw new Problem('network', `The page ${address.slice(0, 200)} took too long to load.`);
        if (LEFT.test(text)) throw new Problem('network', `The page ${address.slice(0, 200)} goes on to another page by itself before it can be kept.`);
        throw err; // the browser itself broke down; the next page gets a new one
      } finally {
        this.browsers.delete(browser);
        await shut(browser);
      }
    } finally {
      await gate.close();
    }
  }

  private async take(page: Page, address: string, refuse: (a: string) => boolean, version: string, gate: Gate, limits: Limits, no: () => Problem): Promise<PagePicture> {
    const site = new URL(address).hostname;
    await page.setUserAgent({ userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36 ${ROBOT_NAME}/1.0 (+${HOME})` });
    const exchanges: Exchange[] = [];
    const pending: Promise<void>[] = [];
    let bytes = 0;
    let blocked = 0;
    let html: Uint8Array | undefined;
    await page.evaluateOnNewDocument(BEFORE_THE_PAGE);
    // A window that the page opens by itself would be outside all of this. It is shut at once.
    page.browserContext().on('targetcreated', (t: Target) => {
      if (t.type() === 'page') void t.page().then((other) => (other && other !== page ? other.close() : undefined)).catch(() => undefined);
    });
    // What each answer really weighs, counted from its first byte. The header can say anything, and a packed answer is
    // small on its way and large when it is opened. It is counted on the request's own line to the browser: there every
    // piece is told before the end of the answer, on a second line it may come after it.
    const weights = new Map<string, number>();
    const weighed = new Set<CDPSession>();
    const weigh = (line: CDPSession): void => {
      if (weighed.has(line)) return;
      weighed.add(line);
      line.on('Network.responseReceived', (e) => void weights.set(e.requestId, 0));
      line.on('Network.dataReceived', (e) => {
        const before = weights.get(e.requestId);
        if (before !== undefined) weights.set(e.requestId, before + e.dataLength);
      });
    };
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      weigh(r.client);
      void (async () => {
        const isPage = r.isNavigationRequest() && r.frame() === page.mainFrame();
        if (refuse(r.url())) return r.abort('blockedbyclient');
        if (!isPage && /^https?:/.test(r.url()) && countsVisitors(r.url(), site)) {
          blocked += 1;
          return r.abort('blockedbyclient');
        }
        return r.continue();
      })().catch(() => undefined); // the page went on without waiting for this one
    });
    const waiting = new Map<HTTPRequest, { readonly at: Date; readonly done: () => void }>();
    page.on('response', (r) => {
      pending.push(new Promise<void>((done) => waiting.set(r.request(), { at: this.now(), done })));
    });
    const finish = (q: HTTPRequest): void => {
      const w = waiting.get(q);
      const r = q.response();
      if (!w || !r) return;
      waiting.delete(q);
      void (async () => {
        const told = r.headers()['content-encoding'] ? Number.NaN : Number(r.headers()['content-length'] ?? Number.NaN);
        const weight = weights.get(numberOf(q)) ?? told;
        let body: Uint8Array = new Uint8Array();
        // Only an answer of a known weight is read; one that is too heavy is left out, the rest of the page is kept.
        if (weight <= limits.oneBody && bytes + weight <= limits.allBodies) {
          bytes += weight;
          body = await r.buffer().catch(() => new Uint8Array()); // a redirect has none
          bytes += body.length - weight;
        }
        exchanges.push({ url: r.url(), method: q.method(), requestHeaders: q.headers(), status: r.status(), statusText: r.statusText(), responseHeaders: r.headers(), body, at: w.at });
        if (q.isNavigationRequest() && q.frame() === page.mainFrame() && body.length) html = body;
      })()
        .catch(() => undefined)
        .finally(w.done);
    };
    page.on('requestfinished', finish);
    page.on('requestfailed', finish);
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));

    // The page's own name led inside, at once or after its first answer: nothing of it is kept.
    const wentInside = (): boolean => gate.refused.has(hostOf(address)) || gate.refused.has(hostOf(page.url()));
    const nav = await page.goto(address, { waitUntil: 'load', timeout: 60_000 });
    if (wentInside()) throw no();
    await page.waitForNetworkIdle({ idleTime: 500, concurrency: 2, timeout: 15_000 }).catch(() => undefined); // some pages never rest
    // Down once and up again: pictures that load only when they are seen.
    await page.evaluate(SCROLL_THROUGH);
    await page.waitForNetworkIdle({ idleTime: 500, concurrency: 1, timeout: 10_000 }).catch(() => undefined);
    await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 10_000))]);

    const rendered = await page.content();
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    const title = await page.title();
    const height = Math.min(TALLEST, Math.max(900, await page.evaluate(() => Math.max(document.body?.scrollHeight ?? 0, document.documentElement.scrollHeight))));
    const strips = async function* () {
      for (let y = 0; y < height; y += STRIP) yield await page.screenshot({ type: 'png', captureBeyondViewport: true, clip: { x: 0, y, width: WIDTH, height: Math.min(STRIP, height - y) } });
    };
    const picture = (await joinPng(strips())).data;
    const pdf = await page.pdf({ format: 'letter', printBackground: true, margin: { top: '0.5in', bottom: '0.5in', left: '0.5in', right: '0.5in' }, timeout: 60_000 });
    if (wentInside()) throw no();
    const all = [...exchanges].sort((a, b) => a.at.getTime() - b.at.getTime());
    const warc = await makeWarc('page.warc.gz', { software: `${ROBOT_NAME}/1.0 with Chromium ${version}`, format: 'WARC File Format 1.1', 'page-url': address }, all);
    return {
      address: page.url(),
      status: nav?.status() ?? 0,
      title,
      text,
      html: html ?? Buffer.from(rendered),
      rendered,
      picture: { name: 'page.png', type: 'image/png', data: picture },
      pdf: { name: 'page.pdf', type: 'application/pdf', data: pdf },
      warc: { name: 'page.warc.gz', type: 'application/warc', data: warc },
      blocked,
    };
  }

  /** Ends what is still at work on a page. */
  async close(): Promise<void> {
    const open = [...this.browsers];
    this.browsers.clear();
    await Promise.all(open.map(shut));
  }
}

const hostOf = (address: string): string => {
  try {
    return new URL(address).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

/** The browser's own number of a request, the one its weights are counted under. Without it the weight counts as unknown. */
const numberOf = (q: HTTPRequest): string => {
  const id = (q as unknown as { readonly id?: unknown }).id;
  return typeof id === 'string' ? id : '';
};

/** Chrome, Edge or Chromium on this computer, for the local mode. CHROME_PATH comes first. */
export function findBrowser(): string | undefined {
  const { CHROME_PATH, PROGRAMFILES = 'C:\\Program Files', LOCALAPPDATA = '' } = process.env;
  const x86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
  const places =
    process.platform === 'win32'
      ? [`${PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`, `${x86}\\Microsoft\\Edge\\Application\\msedge.exe`, `${PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  return [CHROME_PATH, ...places].find((p) => p && existsSync(p));
}

/** Pages for the local mode; undefined if no browser is installed. */
export function localPages(options: { readonly allowLocal?: boolean } = {}): ChromePages | undefined {
  const executablePath = findBrowser();
  return executablePath ? new ChromePages(async () => ({ executablePath, args: process.env.CI ? ['--no-sandbox'] : [], allowLocal: options.allowLocal })) : undefined;
}
