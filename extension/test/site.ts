/** Made-up web pages for the browser test. Each has a height that is known, and marks that show where each part of it went. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';

/** Colours of the marks. Nothing else on the pages has them. */
export const HEADER = [10, 20, 200] as const;
export const END = [250, 0, 0] as const;
export const COOKIES = [0, 200, 200] as const;
export const SIDE = [90, 0, 120] as const;
export const FOOTER = [0, 90, 60] as const;
const css = (c: readonly number[]) => `rgb(${c.join(',')})`;

/** The colour of block `n`: no two of the first 256 are the same. */
export const blockColour = (n: number): readonly [number, number, number] => [n, 255 - n, 128];
const block = (n: number, height: number, inside = '') => `<div style="height:${height}px;background:${css(blockColour(n))};overflow:hidden">${inside || `<p style="margin:8px 30px">Block number ${n}</p>`}</div>`;
const blocks = (n: number, height: number) => Array.from({ length: n }, (_, i) => block(i + 1, height)).join('\n');
const end = `<div id="end" style="height:20px;background:${css(END)}"></div>`;
const page = (title: string, body: string, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>*{box-sizing:border-box}html,body{margin:0;font:16px sans-serif}${head}</style></head><body>${body}</body></html>`;

const picture = (n: number, width: number, height: number): Buffer => {
  const p = new PNG({ width, height });
  for (let i = 0; i < p.data.length; i += 4) p.data.set([...blockColour(n), 255], i);
  return PNG.sync.write(p);
};
/** A picture that can't be packed, so that the archive has a lot to do. */
const noise = (width: number, height: number): Buffer => {
  const p = new PNG({ width, height });
  let s = 12345;
  for (let i = 0; i < p.data.length; i++) p.data[i] = i % 4 === 3 ? 255 : (s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 24;
  return PNG.sync.write(p, { deflateLevel: 1 });
};

/** Runs `what` once, when the page is scrolled past `from` for the second time: while the pictures are taken, not while the page loads. */
const secondTime = (from: number, what: string): string =>
  `<script>let end=false,done=false;addEventListener('scroll',()=>{if(scrollY+innerHeight>document.documentElement.scrollHeight-5)end=true;if(end&&scrollY<5)window.again=true;if(window.again&&!done&&scrollY>${from}){done=true;${what}}})</script>`;

const PAGES: Record<string, (() => string) | undefined> = {
  '/short': () => page('A short page', '<h1>Everything fits</h1><p>The kingfisher came back.</p>'),
  // A header that sticks, a bar about cookies and a button that stay on the screen, and pictures that load only when they are near.
  '/long': () =>
    page(
      'A long page',
      `<header id="head">Pat's page</header>
      <div id="chat">Chat</div><div id="cookies">This page uses cookies</div>
      ${Array.from({ length: 12 }, (_, i) => block(i + 1, 330) + `<img loading="lazy" src="/picture/${i + 101}" style="display:block;width:100%" alt="">`).join('\n')}
      <p style="margin:0;height:40px">The last words: heron at the pond</p>${end}`,
      `body>p,#head{padding-left:30px}#head{position:sticky;top:0;height:60px;background:${css(HEADER)};color:#fff;z-index:5}#chat{position:fixed;right:20px;bottom:90px;width:70px;height:70px;background:${css(COOKIES)}}#cookies{position:fixed;left:0;right:0;bottom:0;height:80px;background:${css(COOKIES)}}`,
    ),
  // The header is out of the flow, smooth scrolling is on, and a "back to top" button comes only after scrolling.
  '/fixed': () =>
    page(
      'A page with a fixed header',
      `<header id="head">Fixed</header><button id="top" hidden>Top</button>${blocks(20, 217)}${end}<script>addEventListener('scroll',()=>{document.getElementById('top').hidden=scrollY<50})</script>`,
      `html{scroll-behavior:smooth}body{padding-top:60px}#head{padding-left:30px;position:fixed;top:0;left:0;right:0;height:60px;background:${css(HEADER)}!important;opacity:1!important}#top{position:fixed;right:10px;top:300px;width:50px;height:50px;background:${css(COOKIES)};border:0}`,
    ),
  // The window itself doesn't scroll: a program with a list in the middle.
  '/program': () =>
    page(
      'A program',
      `<header id="head">Program</header><div id="mid"><nav id="side">Menu</nav><main id="list">${blocks(16, 180)}${end}</main></div><footer id="foot">Write a message</footer>`,
      `html,body{height:100%;overflow:hidden}#head,#side,#foot{padding-left:30px}#head{height:50px;background:${css(HEADER)}}#mid{display:flex;height:calc(100vh - 90px)}#side{flex:none;width:150px;background:${css(SIDE)}}#list{flex:1;overflow-y:auto}#foot{height:40px;background:${css(FOOTER)}}`,
    ),
  // The body scrolls inside the page, as some programs do it.
  '/body': () => page('A body that scrolls', `${blocks(12, 251)}${end}`, 'html{height:100%;overflow:hidden}body{height:100%;overflow:auto}'),
  // Six more parts come when the end is reached; the first is there from the start.
  '/feed': () =>
    page('A feed', `<main id="m">${block(1, 1100)}</main><script>let n=1;addEventListener('scroll',()=>{if(n<7&&!window.busy&&scrollY+innerHeight>document.documentElement.scrollHeight-20){busy=true;setTimeout(()=>{n++;const d=document.createElement('div');d.style.cssText='height:1100px;background:rgb('+n+','+(255-n)+',128)';d.textContent='Post number '+n;m.append(d);busy=false},250)}})</script>`),
  '/endless': () => page('A page without an end', `<main id="m"></main><script>let n=0;function more(){n++;const d=document.createElement('div');d.style.cssText='height:3000px;background:rgb('+(n%256)+','+(255-n%256)+',128)';d.textContent='Post number '+n;m.append(d)}more();more();addEventListener('scroll',()=>{if(scrollY+innerHeight>document.documentElement.scrollHeight-1500)more()})</script>`),
  '/large': () => page('Large pictures', `<img src="/noise" style="display:block;width:100%" alt="">${end}`),
  // Pages that move by themselves. In the address: "once" to the end while the pictures are taken, "every" so many ms, or each time the browser draws.
  '/restless': () =>
    page(
      'A page that moves',
      `${blocks(20, 400)}${end}<script>const q=new URLSearchParams(location.search);const jump=()=>scrollTo(0,q.get('to')==='end'?1e6:0);if(q.has('every'))setInterval(jump,Number(q.get('every')));if(q.has('draw'))(function f(){jump();requestAnimationFrame(f)})()</script>${secondTime(1500, "if(q.has('once'))setTimeout(jump,150)")}`,
    ),
  // A large letter in each part moves up and down by itself: by a jump at each scrolling, or with "always" without a rest.
  '/floats': () =>
    page(
      'A page with letters that float',
      `${Array.from({ length: 14 }, (_, i) => block(i + 1, 300, `<div class="letter">${'SGBRQ'[i % 5]}</div>`)).join('\n')}${end}<script>const always=location.search==='?always';document.body.className=always?'always':'';let up=false;if(!always)addEventListener('scroll',()=>{up=!up;document.body.style.setProperty('--at',up?'0px':'50px')})</script>`,
      '.letter{margin-left:30px;height:250px;font:bold 300px/250px sans-serif;text-align:center;transform:translateY(var(--at,50px))}.always .letter{animation:f 1.7s ease-in-out infinite alternate}@keyframes f{from{transform:translateY(0)}to{transform:translateY(50px)}}',
    ),
  // A list that has only four rows and uses them again and again for what is on the screen.
  '/again': () =>
    page(
      'A list that uses its rows again',
      `<main id="m" style="position:relative;height:8000px"></main>${end}<script>const rows=Array.from({length:4},()=>m.appendChild(document.createElement('div')));function draw(){const first=Math.min(16,Math.floor(scrollY/400));rows.forEach((r,i)=>{const n=first+i+1;r.style.cssText='position:absolute;left:0;right:0;padding:8px 30px;height:400px;top:'+(n-1)*400+'px;background:rgb('+n+','+(255-n)+',128)';r.textContent='Row number '+n})}draw();addEventListener('scroll',draw)</script>`,
    ),
  // Something above the screen goes away while the pictures are taken, and the browser doesn't make up for it.
  '/shrinks': () => page('A page that shrinks', `<div id="b" style="height:300px;background:${css(COOKIES)}"></div>${blocks(12, 400)}${end}${secondTime(700, "document.getElementById('b').remove()")}`, 'html{overflow-anchor:none}'),
  // Something above the screen opens, and the browser scrolls by as much.
  '/grows': () => page('A page that grows', `${block(1, 400)}<div id="b" style="height:200px;background:${css(COOKIES)}" hidden></div>${Array.from({ length: 11 }, (_, i) => block(i + 2, 400)).join('')}${end}${secondTime(900, "document.getElementById('b').hidden=false")}`),
  // A program that shows another person without loading a page.
  '/person': () => page('Pat', `<main id="m">${blocks(12, 400)}</main>${secondTime(1500, "history.pushState('','','/person/kim');document.title='Kim';m.textContent='Kim, somebody else'")}`),
  // A window lies over the page, and the page behind it can't be scrolled.
  '/covered': () => page('A covered page', `${blocks(10, 400)}${end}<div style="position:fixed;left:200px;top:100px;width:300px;height:200px;background:#fff;z-index:9">Do you like cookies?</div>`, 'body{overflow:hidden}'),
  '/words': () => page('T'.repeat(5000), `<div style="height:300px;overflow:hidden">${Array.from({ length: 100_000 }, (_, i) => `word ${i}`).join(' ')}</div>${end}`),
  '/frame': () => page('A page with a frame', `<p>Around the frame</p><iframe id="f" style="width:400px;height:200px"></iframe><script>f.src='http://frames.example.com:'+location.port+'/short'</script>`),
  '/other': () => page('Another page', '<p>Something the person looks at meanwhile</p>'),
  '/one': () => page('Page one', '<p>One</p>'),
  '/two': () => page('Page two', '<p>Two</p>'),
};

export interface Site {
  readonly port: number;
  /** Every request, in order: "GET /path". */
  readonly asked: string[];
  close(): Promise<void>;
}

export async function startSite(): Promise<Site> {
  const asked: string[] = [];
  const loud = noise(1000, 5200);
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://site');
    asked.push(`${req.method} ${url.pathname}`);
    const html = (status: number, body: string, headers = {}) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);
    const signedIn = /(^|; )visitor=pat(;|$)/.test(req.headers.cookie ?? '');
    if (url.pathname === '/signin' && req.method === 'POST') return html(303, '', { location: '/private', 'set-cookie': 'visitor=pat; Path=/; HttpOnly; SameSite=Lax' });
    if (url.pathname === '/signin') return html(200, page('Sign in', '<form method="post"><button id="go">Sign in as Pat</button></form>'));
    if (url.pathname === '/private') return signedIn ? html(200, page('Pat, private', `<p>Only Pat sees this: otter in the reeds</p>${blocks(6, 300)}${end}`)) : html(302, '', { location: '/signin' });
    if (url.pathname === '/noise') return void res.writeHead(200, { 'content-type': 'image/png' }).end(loud);
    if (url.pathname === '/file.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    const p = /^\/picture\/(\d+)$/.exec(url.pathname);
    if (p) return void setTimeout(() => res.writeHead(200, { 'content-type': 'image/png' }).end(picture(Number(p[1]), 400, 100)), 120);
    const made = PAGES[url.pathname];
    return html(made ? 200 : 404, made ? made() : 'Nothing here');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    port: (server.address() as AddressInfo).port,
    asked,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
