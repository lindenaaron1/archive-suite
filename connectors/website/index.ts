/**
 * Public web pages: a full-length picture, a PDF, the words and a WARC file, and a new copy only when a page changed. The
 * page is opened like an ordinary visitor does it. robots.txt is followed, and nothing is done against a sign-in or a block.
 */
import { gunzipSync } from 'node:zlib';
import { defineConnector, Problem, type Captured, type Ctx } from '../../core/contract.js';
import type { PagePicture } from '../../core/browser-page.js';
import { TIME_UP } from '../../core/http.js';
import { sha256 } from '../../core/ids.js';
import { checkPage, type PageState } from '../../core/page-check.js';
import { robotsAllow } from '../../core/robots.js';
import { openTags } from '../../core/text.js';

const MOST = 200;
/** Not pages: files and parts of pages. */
const FILES = /\.(pdf|jpe?g|png|gif|svg|webp|avif|ico|css|js|mjs|json|xml|txt|zip|gz|mp4|mp3|wav|woff2?|ttf|docx?|xlsx?|pptx?)$/i;

/** One way of writing for each address, or nothing if it isn't one. */
export function clean(address: string, base?: string): string | undefined {
  let u: URL;
  try {
    u = new URL(base ? address : /^[a-z][a-z0-9+.-]*:/i.test(address) ? address : `https://${address}`, base);
  } catch {
    return undefined;
  }
  // Only https: a page that opens with http:// alone can't be asked for its robots.txt in a safe way.
  if (u.protocol !== 'https:') return undefined;
  u.hash = '';
  u.username = '';
  u.password = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(k)) u.searchParams.delete(k);
  return u.toString();
}

/** A site with and without "www." is one site. */
const siteOf = (address: string): string => new URL(address).host.replace(/^www\./, '');
/** The same for two ways of writing one page: with and without "www." and a slash at the end. */
const twin = (address: string): string => siteOf(address) + new URL(address).pathname.replace(/\/$/, '') + new URL(address).search;

/** As much of a page's code as is looked through for links and pictures. */
const MOST_HTML = 3_000_000;

/** Pages of the same site that this page links to. */
export function linksOf(html: string, at: string): string[] {
  const out = new Set<string>();
  // Tag by tag, and the page has an end: a page built to be slow to read costs no more than its length.
  for (const tag of openTags(html.slice(0, MOST_HTML), 'a')) {
    const m = /^<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (!m) continue;
    const a = clean((m[1] ?? m[2]).replace(/&amp;/g, '&').trim(), at);
    if (!a) continue;
    if (siteOf(a) === siteOf(at) && !FILES.test(new URL(a).pathname)) out.add(a);
  }
  return [...out];
}

/** So many files of one site's sitemap are read, each within this time, and so many addresses out of them are looked at. */
const MAP_FILES = 6;
const MAP_TIME = 30_000;
const MAP_ADDRESSES = 2000;
/** The protocol allows no larger file. */
const MAP_BYTES = 50 * 1024 * 1024;

/** The addresses in one file of a sitemap. `index`: they are those of more files, and not of pages. */
export function readSitemap(xml: string): { index: boolean; addresses: string[] } {
  // Each address has an end, so a file built to be slow to read costs no more than its length.
  const addresses: string[] = [];
  for (const m of xml.matchAll(/<loc>\s{0,20}(?:<!\[CDATA\[)?([^<]{1,2100})/gi)) {
    addresses.push(m[1].replace(']]>', '').trim().replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    if (addresses.length > MAP_ADDRESSES) break; // one more than is looked at, so that the rest is told
  }
  return { index: /<sitemapindex[\s>]/i.test(xml.slice(0, 10_000)), addresses };
}

/** Stands for what a visitor sees: the words and the pictures. The code of a page often differs at every visit. */
export function fingerprint(p: PagePicture): string {
  const pictures = [...openTags(p.rendered.slice(0, MOST_HTML), 'img')].flatMap((tag) => /^<img\s[^>]*?src\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? []).map((src) => src.replace(/[?#].*$/, '')).filter((src) => !src.startsWith('data:'));
  return sha256(JSON.stringify([p.title.trim(), p.text.replace(/\s+/g, ' ').trim(), pictures])).slice(0, 32);
}

const WHY: Readonly<Record<Exclude<PageState, 'good' | 'gone'>, string>> = {
  'sign-in': 'asks for a sign-in',
  blocked: 'doesn\'t let automatic visitors in',
  fault: 'has a fault at the moment',
};
const INSTEAD = 'Use the browser button for this page, or upload a screenshot.';

/** `whole`: said of the connection. `part`: said of this one page beside others that work. */
type Trouble = { readonly page: string; readonly kind: Problem['kind']; readonly whole: string; readonly part: string };

interface Saved {
  /** Last seen of each page: its fingerprint, or "gone". */
  readonly pages: Readonly<Record<string, string>>;
  /** Sites whose sitemap could not be read in the last round. */
  readonly noMap?: readonly string[];
  /** Pages of sites that didn't answer. The next round looks at them again, also where no other page names them. */
  readonly waiting?: readonly string[];
  /** What is left of this round. */
  readonly left?: readonly string[];
  readonly found?: readonly string[];
  /** Sites whose sitemap was looked at in this round. */
  readonly mapped?: readonly string[];
  /** What has to be told at the end of this round. */
  readonly more?: boolean;
  readonly troubles?: readonly Trouble[];
  /** Sites that don't answer in this round, and why. */
  readonly down?: Readonly<Record<string, Trouble>>;
}

/** Answers that say there is no such file, or none for us. */
const NONE = [400, 401, 403, 404, 405, 410, 451];
const askRobots = async (ctx: Ctx, origin: string): Promise<string> => {
  const r = await ctx.http.send(`${origin}/robots.txt`, { also: NONE, timeout: MAP_TIME, maxBytes: 1024 * 1024 });
  return r.status < 300 ? Buffer.from(r.data).toString('utf8') : '';
};

/** robots.txt of a site, asked for once in a run. No file, or an answer that says there is none: everything is allowed. */
function robots(ctx: Ctx): { txt(address: string): Promise<string>; allowed(address: string): Promise<boolean> } {
  const seen = new Map<string, Promise<string>>();
  const txt = (address: string): Promise<string> => {
    const { origin } = new URL(address);
    if (!seen.has(origin)) seen.set(origin, askRobots(ctx, origin));
    return seen.get(origin)!;
  };
  return { txt, allowed: async (address) => robotsAllow(await txt(address), address) };
}

/** One file of a sitemap. It may lead on to another address of the same site, and nowhere else. */
async function mapFile(ctx: Ctx, address: string): Promise<string> {
  for (let at = address, hops = 0; hops < 5; hops++) {
    const r = await ctx.http.send(at, { also: [...NONE, 301, 302, 303, 307, 308], timeout: MAP_TIME, maxBytes: MAP_BYTES });
    if (r.status < 300) {
      const data = Buffer.from(r.data);
      if (data[0] !== 0x1f || data[1] !== 0x8b) return data.toString('utf8');
      try {
        return gunzipSync(data, { maxOutputLength: MAP_BYTES }).toString('utf8');
      } catch {
        throw new Problem('format', 'A packed file of it can\'t be opened.');
      }
    }
    const to = r.status < 400 ? clean(r.headers.get('location') ?? '', at) : undefined;
    if (!to || siteOf(to) !== siteOf(address)) return '';
    at = to;
  }
  return '';
}

/**
 * Gives each page that the site's own sitemap names to `take`, until that says there is no room. False: a part of the
 * sitemap was not read.
 */
async function fromSitemap(ctx: Ctx, own: string, { txt, allowed }: ReturnType<typeof robots>, take: (page: string) => Promise<boolean>): Promise<boolean> {
  const site = siteOf(own);
  // Old sitemaps still say http:// for pages that open with https://.
  const ofSite = (a: string): string | undefined => {
    const c = clean(a.replace(/^http:/i, 'https:'), own);
    return c && siteOf(c) === site ? c : undefined;
  };
  const named = [...(await txt(own)).matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)].map((m) => m[1]);
  const usual = `${new URL(own).origin}/sitemap.xml`;
  const files = new Set((named.length ? named : (await allowed(usual)) ? [usual] : []).map(ofSite).filter((a) => a !== undefined));
  let all = named.every((a) => ofSite(a) !== undefined);
  let read = 0;
  let looked = 0;
  for (const file of files) { // grows while it is read
    if (read++ === MAP_FILES) return false;
    const map = readSitemap(await mapFile(ctx, file));
    for (const a of map.addresses) {
      const address = ofSite(a);
      if (map.index) {
        if (address) files.add(address);
        else all = false;
        continue;
      }
      if (looked++ === MAP_ADDRESSES) return false;
      if (address && !FILES.test(new URL(address).pathname) && !(await take(address))) return all;
    }
  }
  return all;
}

const wanted = (ctx: Ctx): string[] => [...new Set(ctx.list('pages').map((p) => clean(p)).filter((p) => p !== undefined))].slice(0, MOST);

export default defineConnector({
  id: 'website',
  name: 'Website or public page',
  group: 'web',
  needs: ['browser'],
  everyMinutes: 24 * 60,
  quietDays: 0, // a page may stay the same for years
  fields: [
    {
      id: 'pages', label: 'Web addresses', kind: 'list', example: 'https://www.example.com/', help: 'One a line: your website, your blog, or a public profile.',
      check: (v) => {
        const all = v.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
        if (all.length > MOST) return `Up to ${MOST} addresses. Make another connection for the others.`;
        const bad = all.find((s) => !(clean(s) && new URL(clean(s)!).hostname.includes('.')));
        if (bad && /^http:\/\//i.test(bad)) return `"${bad.slice(0, 60)}" starts with http://. Write it with https://. A page that opens only with http:// can't be copied.`;
        return bad ? `"${bad.slice(0, 60)}" is not a web address.` : undefined;
      },
    },
    { id: 'follow', label: 'Which pages', kind: 'choice', start: 'only', choices: [{ value: 'only', label: 'Only these pages' }, { value: 'site', label: 'Also the other pages of the same site' }] },
    { id: 'most', label: 'At most this many pages', kind: 'number', start: '50', when: { field: 'follow', is: ['site'] }, check: (v) => (Number(v) >= 1 && Number(v) <= MOST ? undefined : `Between 1 and ${MOST}.`) },
  ],
  setup: [
    { text: 'Enter the addresses of the pages. They have to open without a sign-in: try it in a private window of your browser.' },
    { text: 'Once a day is enough for most pages. After adding, you can change "How often to look" on the page of the connection.' },
  ],

  async test(ctx) {
    const { allowed } = robots(ctx);
    const found: string[] = [];
    for (const page of wanted(ctx).slice(0, 5)) {
      if (!(await allowed(page))) return { ok: false, message: `${page} asks automatic visitors to stay away (robots.txt). ${INSTEAD}`, found };
      const r = await ctx.http.send(page, { also: [401, 403, 404, 410, 429, 451], once: true, timeout: 15_000 });
      const html = Buffer.from(r.data).toString('utf8');
      const state = checkPage(page, { address: page, status: r.status, title: '', text: 'x'.repeat(1000), rendered: html });
      if (state === 'gone') return { ok: false, message: `There is no page at ${page}. Check the address.`, found };
      if (state !== 'good') return { ok: false, message: `${page} ${WHY[state]}. ${INSTEAD}`, found };
      found.push(page);
    }
    return { ok: true, message: found.length === 1 ? 'Works. The page opens.' : `Works. ${found.length} pages open.`, found };
  },

  async *pull(ctx, cursor) {
    if (!ctx.browser) throw new Problem('setup', 'There is no browser on this computer for pictures of pages. Install Chrome, or set CHROME_PATH.');
    const start = wanted(ctx);
    const site = ctx.field('follow') === 'site';
    const most = site ? Math.max(start.length, Math.min(MOST, Number(ctx.field('most')) || 50)) : start.length;
    const saved = (cursor as unknown as Saved | null) ?? { pages: {} };
    const pages: Record<string, string> = { ...saved.pages };
    // A new round: the addresses of the person first, then pages known from earlier rounds, those that are gone last.
    const old = site ? Object.keys(pages).sort((a, b) => Number(pages[a] === 'gone') - Number(pages[b] === 'gone')) : [];
    const sites = new Set(start.map((p) => new URL(p).origin));
    const before = site && !saved.left ? (saved.waiting ?? []).filter((p) => sites.has(new URL(p).origin)) : [];
    const waiting = saved.left ? [...(saved.waiting ?? [])] : [];
    const known = [...new Set([...start, ...before, ...old])];
    let down: Record<string, Trouble> = { ...saved.down };
    const left = [...(saved.left ?? known.slice(0, most))];
    const all = new Set([...(saved.found ?? []), ...left]);
    const twins = new Set([...all].map(twin));
    const mapped = new Set(saved.mapped ?? []);
    const troubles: Trouble[] = [...(saved.troubles ?? [])];
    let more = saved.more ?? known.slice(most).some((p) => pages[p] !== 'gone');
    const rules = robots(ctx);
    const trouble = (page: string, kind: Problem['kind'], text: (subject: string) => string) => troubles.push({ page, kind, whole: text(page), part: text('This page') });
    const place = () => ({ pages, left: [...left], found: [...all], mapped: [...mapped], more, troubles: [...troubles], down: { ...down }, waiting: [...waiting], ...(saved.noMap ? { noMap: [...saved.noMap] } : {}) });
    /** Takes a page into this round. False: there is no room for it, so nothing more has to be looked through. */
    const take = async (page: string): Promise<boolean> => {
      if (twins.has(twin(page))) return true;
      try {
        if (!(await rules.allowed(page))) return true;
      } catch (err) {
        // The other way of writing the site, with or without "www.", need not open. That is no trouble of the site.
        if (err instanceof Problem && (err.kind === 'network' || err.kind === 'service')) return true;
        throw err;
      }
      if (all.size >= most) {
        if (pages[page] === 'gone') return true;
        const free = left.findLastIndex((p) => pages[p] === 'gone' && !start.includes(p));
        if (free < 0) {
          more = true;
          return false;
        }
        const [out] = left.splice(free, 1); // a page that is gone makes room
        all.delete(out);
        twins.delete(twin(out));
      }
      all.add(page);
      twins.add(twin(page));
      left.push(page);
      return true;
    };
    /** Puts the pages of a site that doesn't answer aside, so that the other sites have their turn. Gives the fault of the run if none of them answers. */
    const asleep = (page: string, err: unknown): { readonly fault?: Problem } => {
      if (!(err instanceof Problem) || err.more.code === TIME_UP) throw err;
      const { origin, host } = new URL(page);
      const there = `${host} doesn't answer as it should, so its pages are not copied now. They are looked at again in the next round. ${err.message}`;
      down[origin] = { page: host, kind: err.kind, whole: there, part: there };
      if ([...sites].every((s) => down[s])) {
        // Nothing is given up: the next run begins with all of them again.
        left.unshift(...waiting.splice(0));
        down = {};
        return { fault: sites.size === 1 || err.kind === 'limit' ? err : new Problem('network', `None of the ${sites.size} sites answers. ${err.message}`) };
      }
      const ofIt = left.filter((p) => new URL(p).origin === origin);
      waiting.push(...ofIt);
      left.splice(0, left.length, ...left.filter((p) => !ofIt.includes(p)));
      return {};
    };
    /** One address of each site whose sitemap still has to be looked at. */
    const unmapped = (): string[] => (site && !more ? start.filter((p, i) => !down[new URL(p).origin] && !mapped.has(siteOf(p)) && start.findIndex((q) => siteOf(q) === siteOf(p)) === i) : []);

    for (;;) {
      const page = left[0];
      if (page === undefined) {
        // Every page that others link to is done. The sitemap may name pages that none links to.
        const [own] = unmapped();
        if (!own) break;
        const name = `The sitemap of ${siteOf(own)}`;
        try {
          if (!(await fromSitemap(ctx, own, rules, take))) troubles.push({ page: name, kind: 'format', whole: '', part: `Not all of it was read: only ${MAP_FILES} files and ${MAP_ADDRESSES} addresses of the same site are. Pages that only the rest names are not copied.` });
        } catch (err) {
          if (!(err instanceof Problem) || err.kind === 'limit') throw err;
          troubles.push({ page: name, kind: err.kind, whole: siteOf(own), part: `It can't be read, so pages that only the sitemap names are missing. ${err.message}` });
        }
        mapped.add(siteOf(own));
        yield { cursor: place() };
        continue;
      }
      let state: PageState | 'robots' | 'stuck';
      let picture: PagePicture | undefined;
      let moved: Problem | undefined;
      let may = await rules.allowed(page).catch((err: unknown) => asleep(page, err));
      if (may === true) {
        try {
          picture = await ctx.browser.open(page);
        } catch (err) {
          if (!(err instanceof Problem) || err.kind !== 'network') throw err;
          moved = err;
          // This page alone, or the whole site?
          may = await askRobots(ctx, new URL(page).origin).then(() => true, (e: unknown) => asleep(page, e));
        }
      }
      if (typeof may === 'object') {
        yield { cursor: place() };
        if (may.fault) throw may.fault;
        continue;
      }
      state = picture ? checkPage(page, picture) : moved ? 'stuck' : 'robots';
      if (moved) trouble(page, 'network', (s) => `${moved.message.replace(`The page ${page.slice(0, 200)}`, s)} ${INSTEAD}`);
      const mine = start.includes(page);
      if (state === 'good' && picture) {
        const now = fingerprint(picture);
        if (pages[page] !== now) {
          // A page that went back to how it was before is a change too.
          const version = pages[page] && (await ctx.known({ account: new URL(page).host, sourceId: page, version: now })) ? `${now} ${ctx.now().toISOString()}` : now;
          yield item(ctx, page, picture, version);
          pages[page] = now;
        }
        if (site) for (const l of linksOf(picture.rendered, picture.address)) if (!(await take(l))) break;
      } else if (state === 'gone') {
        if (pages[page] && pages[page] !== 'gone') yield gone(ctx, page, picture!.status);
        else if (mine && !pages[page]) troubles.push({ page, kind: 'setup', whole: `There is no page at ${page}. Check the address.`, part: 'There is no page at this address. Check the address.' });
        if (pages[page]) pages[page] = 'gone';
      } else if (mine && state !== 'stuck') {
        if (state === 'robots') trouble(page, 'permission', (s) => `${s} asks automatic visitors to stay away (robots.txt). ${INSTEAD}`);
        else trouble(page, state === 'fault' ? 'service' : 'permission', (s) => `${s} ${WHY[state as keyof typeof WHY]}. ${state === 'fault' ? 'It is tried again by itself.' : INSTEAD}`);
      }
      left.shift();
      if (left.length || unmapped().length) yield { cursor: place() };
    }
    const maps = troubles.filter((t) => t.page.startsWith('The sitemap of '));
    const noMap = maps.map((t) => t.whole).filter(Boolean);
    yield { cursor: { pages, ...(noMap.length ? { noMap } : {}), ...(waiting.length ? { waiting } : {}) }, done: true };
    troubles.push(...Object.values(down));
    const own = troubles.filter((t) => start.includes(t.page) || Object.values(down).includes(t));
    // Some of the person's own pages can be copied: then the others are a problem of one part each, and no failure.
    if (start.some((p) => !waiting.includes(p) && !troubles.some((t) => t.page === p))) {
      // A sitemap that can't be read is a failure once, so that it is tried again soon. After that it is told beside the rest.
      const fault = maps.find((t) => t.whole && !saved.noMap?.includes(t.whole));
      if (fault) throw new Problem(fault.kind, `${fault.page} is in trouble. ${fault.part}`);
      for (const t of own) ctx.problemWith(t.page, new Problem(t.kind, t.part));
      if (more) ctx.problemWith('Pages beyond the limit', new Problem('setup', `There are more pages than the ${most} of this connection, and the others are not copied. ${most < MOST ? 'Raise the number, or make' : 'Make'} another connection with the addresses that are missing.`));
      for (const t of troubles) if (!own.includes(t)) ctx.problemWith(t.page, new Problem(t.kind, t.part));
      return;
    }
    if (own.length === 1) throw new Problem(own[0].kind, own[0].whole);
    if (own.length) throw new Problem(own[0].kind, `${start.length} pages can't be copied. ${own.slice(0, 3).map((t) => t.whole.replace(INSTEAD, '').trim()).join(' ')} ${INSTEAD}`);
  },
});

function item(ctx: Ctx, page: string, p: PagePicture, version: string): Captured {
  return {
    sourceId: page,
    version,
    kind: 'post',
    account: new URL(page).host,
    sentAt: ctx.now().toISOString(), // the time at which the page looked like this
    title: p.title || page,
    text: p.text,
    original: { name: 'page.html', type: 'text/html', data: p.html },
    attachments: [p.picture, p.pdf, p.warc],
    extra: { address: p.address, status: p.status, pagePicture: true, leftOut: p.blocked },
  };
}

function gone(ctx: Ctx, page: string, status: number): Captured {
  const at = ctx.now().toISOString();
  return { sourceId: page, version: `gone ${at}`, kind: 'deletion', account: new URL(page).host, sentAt: at, title: page, original: { name: 'gone.json', type: 'application/json', data: JSON.stringify({ address: page, status, lookedAt: at }) }, extra: { address: page, status } };
}
