import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import type { PagePicture } from '../../core/browser-page.js';
import { Problem } from '../../core/contract.js';
import type { FakeAnswer, FakeRequest, World } from '../../core/fake.js';
import { htmlToText } from '../../core/text.js';
import { Bench, describeConnector, fixture } from '../../core/testkit.js';
import connector, { clean, fingerprint, linksOf, readSitemap } from './index.js';

const home = fixture(import.meta.dirname, 'home.html').toString();
const SITE = 'https://garden.example.com';

/** A small made-up site with a made-up browser. */
class Site implements World {
  now = new Date('2026-03-02T12:00:00Z');
  robots = 'User-agent: *\nDisallow: /private\n';
  /** Other files of the site: its sitemap. */
  readonly files = new Map<string, FakeAnswer>();
  readonly pages = new Map<string, { html: string; status?: number; to?: string; moves?: boolean }>([
    ['/', { html: home }],
    ['/visit', { html: '<title>Visit</title><p>The gate is on the left.</p><a href="/">Home</a><a href="/private/plan">Plan</a>' }],
    ['/news', { html: '<title>News</title><p>The plums are ripe.</p>' }],
  ]);
  answer(r: FakeRequest): FakeAnswer {
    if (r.path === '/robots.txt') return { status: 200, body: this.robots };
    const file = this.files.get(r.path);
    if (file) return file;
    const p = this.pages.get(r.path);
    return { status: p ? (p.status ?? 200) : 404, headers: { 'content-type': 'text/html' }, body: p?.html ?? '' };
  }
  readonly browser = {
    open: async (address: string): Promise<PagePicture> => {
      const u = new URL(address);
      const p = this.pages.get(u.pathname) ?? { html: 'Not found', status: 404 };
      if (p.moves) throw new Problem('network', `The page ${address} goes on to another page by itself before it can be kept.`);
      const file = (name: string, type: string) => ({ name, type, data: Buffer.from(`${type} of ${address}: ${p.html}`) });
      return { address: p.to ?? address, status: p.status ?? 200, title: /<title>(.*?)</.exec(p.html)?.[1] ?? '', text: htmlToText(p.html), html: Buffer.from(p.html), rendered: `${p.html}<!-- ${Math.random()} -->`, picture: file('page.png', 'image/png'), pdf: file('page.pdf', 'application/pdf'), warc: file('page.warc.gz', 'application/warc'), blocked: 2 };
    },
  };
}
const fields = { pages: `${SITE}/`, follow: 'site', most: '20' };

describeConnector(import.meta.dirname, {
  connector,
  fields,
  world: () => new Site(),
  browser: (w) => w.browser,
  items: [`${SITE}/`, `${SITE}/visit`, `${SITE}/news`],
  addNew: (w) => {
    w.pages.set('/new', { html: '<title>New</title><p>Sunflowers.</p>' });
    // The link to it changes no words of the page that holds it.
    w.pages.set('/news', { html: `${w.pages.get('/news')!.html}<a href="/new"></a>` });
    return `${SITE}/new`;
  },
  edit: (w) => (w.pages.set('/visit', { html: '<title>Visit</title><p>The gate is on the right.</p>' }), `${SITE}/visit`),
  remove: (w) => (w.pages.delete('/news'), `${SITE}/news`),
  real: { none: 'A website has no list that comes in pages. Every address is opened by itself, and the place is saved after each one.' },
  attachment: { item: `${SITE}/visit`, name: 'page.png', data: `image/png of ${SITE}/visit: <title>Visit</title><p>The gate is on the left.</p><a href="/">Home</a><a href="/private/plan">Plan</a>` },
  look: (items) => {
    expect(items.get(`${SITE}/`)).toMatchObject({ title: 'Pat\'s garden', account: 'garden.example.com', extra: { status: 200, pagePicture: true, leftOut: 2 } });
    expect(items.get(`${SITE}/`)!.text).toContain('Open on Fridays');
    expect(items.get(`${SITE}/`)!.files.map((f) => f.name)).toEqual(['page.html', 'page.png', 'page.pdf', 'page.warc.gz']);
  },
});

const bench = (f: Record<string, string> = {}) => {
  const w = new Site();
  return new Bench({ connector, fields: { ...fields, ...f }, browser: (x: Site) => x.browser }, w);
};
const day = 86_400_000;

describe('public pages', () => {
  it('are cleaned to one address each', () => {
    expect(clean('garden.example.com')).toBe('https://garden.example.com/');
    expect(clean('mailto:pat@example.com')).toBeUndefined();
    expect(linksOf(home, `${SITE}/`)).toEqual([`${SITE}/visit`, `${SITE}/news`]);
    expect(connector.fields[0].check!('https://example.com\nnonsense')).toContain('nonsense');
    // A page with http:// alone is refused when it is typed, in plain words, and a link to one is not followed.
    expect(connector.fields[0].check!('https://example.com\nhttp://old.example.com/')).toBe('"http://old.example.com/" starts with http://. Write it with https://. A page that opens only with http:// can\'t be copied.');
    expect(connector.fields[0].check!('https://example.com\nwww.example.com')).toBeUndefined();
    expect(clean('http://garden.example.com/')).toBeUndefined();
    expect(linksOf(`<a href="http://garden.example.com/old">old</a><a href="/new">new</a>`, `${SITE}/`)).toEqual([`${SITE}/new`]);
  });
  it('a page built to be slow to look through costs no more than its length', () => {
    // 240,000 signs of half-written links took 11 seconds, 400,000 of half-written pictures 20.
    const began = Date.now();
    expect(linksOf('<a '.repeat(300_000), `${SITE}/`)).toEqual([]);
    expect(linksOf(`${'<a x '.repeat(100_000)}<a class="y" href = '/visit'>`, `${SITE}/`)).toEqual([`${SITE}/visit`]);
    const picture = { address: `${SITE}/`, status: 200, title: 'T', text: 'words', rendered: `${'<img '.repeat(200_000)}<img alt="a" src="/a.png?v=2">` } as PagePicture;
    expect(fingerprint(picture)).toBe(fingerprint({ ...picture, rendered: '<img src="/a.png?v=3">' }));
    expect(fingerprint(picture)).not.toBe(fingerprint({ ...picture, rendered: '<img src="/b.png">' }));
    expect(Date.now() - began).toBeLessThan(5000);
  });
  it('are copied again when a page goes back to how it was', async () => {
    const b = bench({ follow: 'only' });
    const c = await b.connect();
    await b.runToEnd(c.id);
    const first = b.world.pages.get('/')!;
    for (const html of ['<title>x</title>Closed today', first.html, first.html]) {
      b.world.pages.set('/', { html });
      b.pass(day);
      await b.runToEnd(c.id);
    }
    expect(b.items().map((i) => i.versionNumber).sort()).toEqual([1, 2, 3]);
  });
  it('are left alone when robots.txt says so, and the owner is told what to do instead', async () => {
    const b = bench({ pages: `${SITE}/\n${SITE}/private/plan`, follow: 'only' });
    b.world.pages.set('/private/plan', { html: 'secret garden' });
    const c = await b.connect();
    expect(await b.test(c.id)).toMatchObject({ ok: false, message: expect.stringContaining('robots.txt') });
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 1 });
    // The other page is copied all the same, so this is a problem of one part and no failure.
    const after = await b.connection(c.id);
    expect(after.partError).toMatchObject({ kind: 'permission', part: `${SITE}/private/plan`, message: expect.stringContaining('browser button') });
    expect(after.partError!.message).toContain('robots.txt');
    expect(after.lastError).toBeUndefined();
    expect(after.failures ?? 0).toBe(0);
    expect(b.items().map((i) => i.sourceId)).toEqual([`${SITE}/`]);
  });
  it('fail as a whole when none of the pages may be copied', async () => {
    const b = bench({ pages: `${SITE}/private/plan\n${SITE}/private/other`, follow: 'only' });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('failed');
    expect((await b.connection(c.id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringMatching(/2 pages can't be copied.*browser button/) });
    expect(b.items()).toHaveLength(0);
  });
  it('report a sign-in wall, a block and a wrong address, and keep nothing of them', async () => {
    for (const [page, words] of [
      [{ html: '<title>Sign in</title><form><input type="password"></form>' }, 'asks for a sign-in'],
      [{ html: 'x', to: `${SITE}/login?next=/` }, 'asks for a sign-in'],
      [{ html: 'no', status: 403 }, 'automatic visitors'],
      [{ html: 'no', status: 404 }, 'no page at'],
      [{ html: 'no', status: 502 }, 'fault'],
    ] as const) {
      const b = bench({ follow: 'only' });
      b.world.pages.set('/', page);
      const c = await b.connect();
      expect((await b.run(c.id)).state).toBe('failed');
      expect((await b.connection(c.id)).lastError?.message).toContain(words);
      expect(b.items()).toHaveLength(0);
    }
  });
});

describe('all pages of a site', () => {
  const map = (...paths: string[]) => `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>${p.startsWith('http') ? p : SITE + p}</loc><image:image><image:loc>${SITE}/a.png</image:loc></image:image></url>`).join('')}</urlset>`;
  const index = (...paths: string[]) => `<sitemapindex>${paths.map((p) => `<sitemap><loc>${p.startsWith('http') ? p : SITE + p}</loc></sitemap>`).join('')}</sitemapindex>`;
  const ok = (body: string | Uint8Array): FakeAnswer => ({ status: 200, body });
  const copied = (b: Bench<Site>) => b.items().map((i) => i.sourceId.replace(SITE, '')).sort();
  const lone = (b: Bench<Site>, ...paths: string[]) => { for (const p of paths) b.world.pages.set(p, { html: `<title>${p}</title><p>Words of ${p}</p>` }); };
  /** What was told of parts, with the name of the first in front. */
  const told = async (b: Bench<Site>, id: string) => (await b.connection(id)).partError?.message ?? '';

  it('come from the sitemap too, where no page links to them', async () => {
    const b = bench();
    lone(b, '/alone', '/old');
    b.world.files.set('/sitemap.xml', ok(map('/', '/visit/', '/alone', 'http://garden.example.com/old', '/plan.pdf', '/private/plan', 'https://other.example.com/x')));
    const c = await b.connect();
    expect(await b.runToEnd(c.id)).toMatchObject({ stored: 5 });
    // /visit/ and /visit are one page, and files, other sites and what robots.txt keeps out are left alone.
    expect(copied(b)).toEqual(['/', '/alone', '/news', '/old', '/visit']);
    expect(await told(b, c.id)).toBe('');
    expect(b.requests.filter((r) => r.includes('other.example.com'))).toEqual([]);
  });
  it('come from the sitemaps that robots.txt names, packed ones and those of an index too', async () => {
    const b = bench();
    lone(b, '/one', '/two');
    b.world.robots += `Sitemap: ${SITE}/maps/all.xml\n`;
    b.world.files.set('/maps/all.xml', ok(index('/maps/1.xml', '/maps/2.xml.gz')));
    b.world.files.set('/maps/1.xml', { status: 301, headers: { location: '/maps/one.xml' }, body: '' });
    b.world.files.set('/maps/one.xml', ok(map('/one')));
    b.world.files.set('/maps/2.xml.gz', ok(gzipSync(map('/two'))));
    const c = await b.connect();
    await b.runToEnd(c.id);
    expect(copied(b)).toEqual(['/', '/news', '/one', '/two', '/visit']);
    expect(await told(b, c.id)).toBe('');
    expect(b.requests.some((r) => r.endsWith('/sitemap.xml'))).toBe(false);
  });
  it('are not looked for elsewhere: a sitemap that leads to another site is not read', async () => {
    const b = bench();
    b.world.robots += `Sitemap: ${SITE}/map.xml\n`;
    b.world.files.set('/map.xml', ok(index('https://other.example.com/map.xml', '/moved.xml')));
    b.world.files.set('/moved.xml', { status: 302, headers: { location: 'https://other.example.com/map.xml' }, body: '' });
    const c = await b.connect();
    await b.runToEnd(c.id);
    expect(copied(b)).toEqual(['/', '/news', '/visit']);
    expect(b.requests.filter((r) => r.includes('other.example.com'))).toEqual([]);
    expect(await told(b, c.id)).toContain('The sitemap of garden.example.com: Not all of it was read');
  });
  it('are read out of six files at most, and the rest is told', async () => {
    const b = bench();
    b.world.files.set('/sitemap.xml', ok(index(...Array.from({ length: 9 }, (_, i) => `/m${i}.xml`))));
    for (let i = 0; i < 9; i++) b.world.files.set(`/m${i}.xml`, ok(map(`/p${i}`))), lone(b, `/p${i}`);
    const c = await b.connect();
    await b.runToEnd(c.id);
    expect(b.requests.filter((r) => r.endsWith('.xml'))).toHaveLength(6);
    expect(copied(b)).toEqual(['/', '/news', '/p0', '/p1', '/p2', '/p3', '/p4', '/visit']);
    expect(await told(b, c.id)).toContain('only 6 files');
  });
  it('that are more than the number allowed are told, and exactly as many are not', async () => {
    for (const [most, sitemap, says] of [['2', false, true], ['3', false, false], ['3', true, true], ['4', true, false]] as const) {
      const b = bench({ most });
      lone(b, '/alone');
      if (sitemap) b.world.files.set('/sitemap.xml', ok(map('/', '/alone')));
      const c = await b.connect();
      expect((await b.run(c.id)).state).toBe('done');
      expect(copied(b)).toHaveLength(Number(most));
      expect(await told(b, c.id)).toBe(says ? `Pages beyond the limit: There are more pages than the ${most} of this connection, and the others are not copied. Raise the number, or make another connection with the addresses that are missing.` : '');
      expect((await b.connection(c.id)).lastError).toBeUndefined();
    }
  });
  it('that are gone make room for new ones', async () => {
    const b = bench({ most: '3' });
    const c = await b.connect();
    await b.runToEnd(c.id);
    b.world.pages.delete('/news');
    b.pass(day);
    await b.runToEnd(c.id);
    lone(b, '/new');
    b.world.pages.set('/visit', { html: `${b.world.pages.get('/visit')!.html}<a href="/new"></a>` });
    b.pass(day);
    await b.runToEnd(c.id);
    expect(new Set(copied(b))).toEqual(new Set(['/', '/visit', '/news', '/new']));
    expect(await told(b, c.id)).toBe('');
  });
  it('are copied when the sitemap is broken: that is a failure once, and told beside the rest after that', async () => {
    const b = bench();
    b.world.files.set('/sitemap.xml', { status: 500, body: '' });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('failed');
    expect((await b.connection(c.id)).lastError?.message).toContain('The sitemap of garden.example.com is in trouble');
    expect(copied(b)).toEqual(['/', '/news', '/visit']);
    b.pass(day);
    expect((await b.run(c.id)).state).toBe('done');
    expect(await told(b, c.id)).toContain("The sitemap of garden.example.com: It can't be read");
    lone(b, '/alone');
    b.world.files.set('/sitemap.xml', ok(map('/alone')));
    b.pass(day);
    await b.runToEnd(c.id);
    expect(copied(b)).toEqual(['/', '/alone', '/news', '/visit']);
    expect(await told(b, c.id)).toBe('');
  });
  it('are copied although one page always goes on to another one', async () => {
    const b = bench();
    b.world.pages.set('/visit', { html: '', moves: true });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('done');
    expect(copied(b)).toEqual(['/', '/news']);
    expect(await told(b, c.id)).toBe(`${SITE}/visit: This page goes on to another page by itself before it can be kept. Use the browser button for this page, or upload a screenshot.`);
  });
  it('wait when the whole site stops answering, and go on from the same page', async () => {
    const b = bench();
    const visit = b.world.pages.get('/visit')!;
    b.world.pages.set('/visit', { html: '', moves: true });
    // robots.txt was read at the beginning; from then on nothing answers.
    b.disturb = (_r, n) => (n > 0 ? { status: 503, body: '' } : undefined);
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('failed');
    expect(copied(b)).toEqual(['/']);
    b.disturb = undefined;
    b.world.pages.set('/visit', visit);
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(copied(b)).toEqual(['/', '/news', '/visit']);
  });
  it('and what has to be told are remembered over several runs', async () => {
    const b = bench({ pages: `${SITE}/private/plan\n${SITE}/`, most: '3' });
    const c = await b.connect();
    const open = b.world.browser.open;
    b.world.browser.open = async (a) => (b.pass(60_000), open(a));
    const r = await b.runToEnd(c.id, 70_000);
    expect(r.runs).toBeGreaterThan(1);
    expect(await told(b, c.id)).toMatch(/private\/plan: .*robots\.txt.*Also: "Pages beyond the limit"/);
  });
  describe('of several sites', () => {
    const three = ['https://one.example.com', 'https://two.example.com', 'https://three.example.com'];
    /** Three sites with the same pages. Those in `dead` don't answer at all. */
    const several = (...dead: string[]) => {
      const b = bench({ pages: three.join('\n') });
      const down = new Set(dead);
      const answer = b.world.answer.bind(b.world);
      b.world.answer = (r) => {
        if (down.has(r.url.origin)) throw new TypeError('fetch failed');
        return answer(r);
      };
      const open = b.world.browser.open;
      b.world.browser.open = async (a) => {
        if (down.has(new URL(a).origin)) throw new Problem('network', `The page ${a} can't be reached. Check the address.`);
        return open(a);
      };
      return { b, down, of: (site: string) => b.items().filter((i) => i.sourceId.startsWith(site)).map((i) => i.sourceId.slice(site.length)).sort() };
    };
    it('one that is down keeps no other from being copied, and is tried again in every round', async () => {
      const { b, down, of } = several(three[0]);
      const c = await b.connect();
      for (let round = 1; round <= 3; round++) {
        const paths = ['/', '/news', '/visit', ...Array.from({ length: round - 1 }, (_, i) => `/new${i + 1}`)];
        b.requests.length = 0;
        expect((await b.run(c.id)).state).toBe('done');
        expect(b.requests.some((r) => r.includes('one.example.com'))).toBe(true);
        expect([of(three[0]), of(three[1]), of(three[2])]).toEqual([[], [...paths].sort(), [...paths].sort()]);
        const after = await b.connection(c.id);
        expect(after.partError).toMatchObject({ kind: 'network', part: 'one.example.com', message: expect.stringContaining("one.example.com doesn't answer") });
        expect(after.lastError).toBeUndefined();
        lone(b, `/new${round}`);
        b.world.pages.set('/news', { html: `${b.world.pages.get('/news')!.html}<a href="/new${round}"></a>` });
        b.pass(day);
      }
      down.clear();
      await b.runToEnd(c.id);
      for (const site of three) expect(of(site)).toEqual(['/', '/new1', '/new2', '/new3', '/news', '/visit']);
      expect(await told(b, c.id)).toBe('');
    });
    it('the pages one still had open when it went down are copied in a later round, also when nothing links to them any more', async () => {
      const { b, down, of } = several();
      const open = b.world.browser.open;
      b.world.browser.open = async (a) => (a === `${three[0]}/visit` && b.deps.now().getTime() < Date.parse('2026-03-03T00:00:00Z') && down.add(three[0]), open(a));
      const c = await b.connect();
      expect((await b.run(c.id)).state).toBe('done');
      expect([of(three[0]), of(three[1]), of(three[2])]).toEqual([['/'], ['/', '/news', '/visit'], ['/', '/news', '/visit']]);
      b.world.pages.set('/', { html: '<title>Pat</title><p>No links any more.</p>' });
      down.clear();
      b.pass(day);
      await b.runToEnd(c.id);
      expect(new Set(of(three[0]))).toEqual(new Set(['/', '/news', '/visit']));
      expect(await told(b, c.id)).toBe('');
    });
    it('the run fails only when none answers, and then nothing is skipped', async () => {
      const { b, down, of } = several(...three);
      const c = await b.connect();
      expect((await b.run(c.id)).state).toBe('failed');
      expect((await b.connection(c.id)).lastError).toMatchObject({ kind: 'network', message: expect.stringContaining('None of the 3 sites answers') });
      down.clear();
      b.pass(3_600_000);
      await b.runToEnd(c.id);
      for (const site of three) expect(of(site)).toEqual(['/', '/news', '/visit']);
    });
  });
  it('fail with the plain reason when the only page always goes on', async () => {
    const b = bench({ follow: 'only' });
    b.world.pages.set('/', { html: '', moves: true });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('failed');
    expect((await b.connection(c.id)).lastError?.message).toContain(`${SITE}/ goes on to another page by itself`);
  });
  it('are read out of a sitemap in every usual form, and one built to be slow costs no more than its length', () => {
    expect(readSitemap(`<urlset><url>\n<loc>\n  ${SITE}/a?x=1&amp;y=2 \n</loc></url><url><loc><![CDATA[${SITE}/b]]></loc></url></urlset>`)).toEqual({ index: false, addresses: [`${SITE}/a?x=1&y=2`, `${SITE}/b`] });
    expect(readSitemap(index('/m.xml'))).toEqual({ index: true, addresses: [`${SITE}/m.xml`] });
    const began = Date.now();
    readSitemap('<loc>'.repeat(400_000));
    readSitemap(`<loc>${' '.repeat(2_000_000)}`);
    expect(Date.now() - began).toBeLessThan(5000);
  });
  it('more addresses than one connection takes are refused when they are typed', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `${SITE}/${i}`).join('\n');
    expect(connector.fields[0].check!(many(200))).toBeUndefined();
    expect(connector.fields[0].check!(many(201))).toBe('Up to 200 addresses. Make another connection for the others.');
  });
});
