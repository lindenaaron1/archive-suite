import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { five, sound, table } from './files';
import { addMadeUp, api, asPhone, choose, field, main, open, tick, untilFound } from './help';
import { likeInAws } from './signin-aws';

// Pictures of every page, for people to look at: SHOTS=<folder> npx playwright test --project=shots
const FOLDER = process.env.SHOTS ?? '';
const WIDTHS = (process.env.WIDTHS ?? '1440,1024,390').split(',').map(Number);
const ONLY = process.env.ONLY?.split(',');
type Before = (page: Page) => Promise<void>;
const press = (name: string | RegExp): Before => async (page) => { await main(page).getByRole('button', { name }).first().click(); };

let item = '';
let picture = '';
let connection = '';
let folder = '';
let letter = '';
const faults: string[] = [];
test.describe.configure({ mode: 'serial' });

/** The page as a person sees it who scrolls through it: the window gets as high as everything in it. */
async function shoot(page: Page, name: string, width: number): Promise<void> {
  mkdirSync(FOLDER, { recursive: true });
  // A window of the program is looked at as a person sees it, with its own scrolling.
  if (!(await page.getByRole('dialog').count())) {
    const height = await page.evaluate(() => { const m = document.getElementById('sf-main'); return m ? window.innerHeight - m.clientHeight + m.scrollHeight : document.documentElement.scrollHeight; });
    await page.setViewportSize({ width, height: Math.min(4000, Math.max(width < 700 ? 844 : 900, Math.ceil(height))) });
    await page.waitForTimeout(200);
  }
  await page.screenshot({ path: path.join(FOLDER, `${name}-${width}.png`) });
}

// An archive with nothing in it.
for (const [name, at] of [['connections', '/connections'], ['archive', '/archive'], ['work', '/archive/work'], ['devices', '/devices'], ['guide-list', '/guide?step=list']] as const) for (const width of WIDTHS) {
  if (!ONLY || ONLY.includes(`empty-${name}`)) test(`empty-${name} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
    await open(page, '/settings');
    await api(page, 'PUT', '/api/guide', { answers: {}, finished: false });
    await page.goto(at);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    await shoot(page, `empty-${name}`, width);
  });
}

test('something to look at', async ({ page }) => {
  test.setTimeout(300_000);
  await page.context().grantPermissions([]);
  await addMadeUp(page, 'Garden chat');
  connection = new URL(page.url()).pathname.split('/').pop()!;
  // The first copy has to be there before the message is changed, or the archive never sees two versions.
  await untilFound(page, '/archive?q=umbrella&service=example', page.getByText('1 item found'));
  await fetch('http://127.0.0.1:4661/control/edit', { method: 'POST', body: JSON.stringify({ id: 'm2', text: 'Please bring the green umbrella on Friday.' }) });
  await api(page, 'POST', `/api/connections/${connection}/run`);
  await api(page, 'POST', '/api/connections', { service: 'example', name: 'Kitchen chat', fields: { address: 'http://127.0.0.1:4661', key: 'a wrong key' }, allowed: true });
  await api(page, 'POST', '/api/connections', { service: 'website', name: 'My website', fields: { pages: 'https://example.com/' }, allowed: true });
  const phone = await api(page, 'POST', '/api/devices', { type: 'android', name: 'My phone', allowed: true });
  await api(page, 'PUT', `/api/devices/${phone.device.id}/left-out`, { number: '+1 555-555-0122', name: 'Dr. Sample', out: true });
  const text = (id: string, words: string, direction: string) => ({ id, account: '+15555550100', from: { address: '+15555550111', name: 'Robin Example' }, to: [{ address: '+15555550100' }], direction, sentAt: new Date(Date.now() - 86_400_000).toISOString(), text: words, conversation: { id: '+15555550111', name: 'Robin Example' } });
  await asPhone(phone.line, 'POST', '/device/v1/items', { items: [text('s1', 'Are you coming to the garden on Sunday?', 'in'), text('s2', 'Yes, at three. I bring the cake.', 'out')] });
  await asPhone(phone.line, 'POST', '/device/v1/report', { version: '1.0.0', os: 'Android 16', waiting: 0, problems: [] });
  await api(page, 'POST', '/api/devices', { type: 'iphone', name: 'Mac at home', allowed: true });
  await page.goto('/upload');
  await page.locator('input[type=file]').setInputFiles(await five(page, 'violin'));
  await choose(page, 'What it is', 'Text message');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await page.getByRole('button', { name: 'Keep', exact: true }).click({ timeout: 60_000 });
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 90_000 });
  await untilFound(page, '/archive?q="bring the violin"', page.getByText('1 item found'));
  picture = (await main(page).locator('.as-hit a').first().getAttribute('href'))!;
  letter = (await api<{ items: Array<{ id: string }> }>(page, 'GET', '/api/items?q=garden&kind=message&byHand=1&limit=1')).items[0]?.id ?? '';
  folder = (await api(page, 'POST', '/api/connections', { service: 'file-folder', name: 'Any folder', fields: { door: 's3' }, allowed: true })).id;
  await untilFound(page, '/archive?q=umbrella&service=example&kind=edit', page.getByText('1 item found'));
  item = (await main(page).locator('.as-hit a').first().getAttribute('href'))!;
  await api(page, 'POST', '/api/exports', { filters: {} });
  await api(page, 'POST', '/api/checks', { filters: {} });
  await api(page, 'PUT', '/api/guide', { answers: { names: [], email: ['Gmail'], text: ['Android messages'] }, finished: false });
});

const PAGES: ReadonlyArray<readonly [string, string | (() => string), Before?]> = [
  ['connections', '/connections'], ['connections-remove', '/connections', async (p) => { await p.getByRole('row', { name: /Garden chat/ }).getByRole('button').last().click(); await p.getByRole('menuitem', { name: 'Remove' }).click(); await p.getByRole('dialog').waitFor(); }],
  ['connection', () => `/connections/${connection}`], ['connection-folder', () => `/connections/${folder}`], ['service-gmail', '/connections/add/gmail'], ['service-no', '/connections/add/bell'], ['services', '/connections/add'], ['services-found', '/connections/add?q=mail'], ['services-not', '/connections/add?mark=not-possible'],
  ['service', '/connections/add/example'], ['service-leave', '/connections/add/example', async (p) => { await field(p, 'Key').fill('typed'); await p.locator('#sf-navigation').getByRole('link', { name: 'Archive' }).click(); await p.getByRole('dialog').waitFor(); }], ['service-missing', '/connections/add/example', press('Add the connection')], ['service-website', '/connections/add/website'], ['service-export', '/connections/add/instagram-export'], ['service-phone', '/connections/add/android-messages'], ['service-table', '/connections/add/file-folder'],
  ['guide', '/guide?step=choose'], ['guide-list', '/guide?step=choose', async (p) => { await api(p, 'PUT', '/api/guide', { answers: {}, finished: false }); await p.reload(); await p.getByRole('button', { name: 'Show my list' }).waitFor(); for (const n of [0, 1, 4, 6]) await tick(p, n); await p.getByRole('button', { name: 'Show my list' }).click(); }],
  ['archive', '/archive'], ['archive-found', '/archive?q=garden'], ['archive-more', '/archive', press('More choices')], ['archive-none', '/archive?q=nothinglikethis'], ['archive-chosen', '/archive', async (p) => { for (const n of [0, 1]) await main(p).locator('.as-hit .slds-checkbox_faux').nth(n).click(); await press('Check the 2 chosen')(p); await p.waitForTimeout(3000); }],
  ['work', '/archive/work'], ['item', () => item], ['item-check', () => item, async (p) => { await p.getByRole('button', { name: 'Check', exact: true }).click(); await p.waitForTimeout(800); }], ['item-picture', () => picture], ['item-view', () => picture, press('chat violin.png')],
  ['item-mail', () => `/archive/${letter}`, async (p) => { await p.getByRole('tab', { name: 'As it was formatted' }).click(); await p.getByRole('button', { name: /^Where its/ }).click(); await p.waitForTimeout(800); }],
  ['archive-days', '/archive?from=2026-03-02&to=2026-03-01'], ['archive-hand', '/archive?byHand=1'],
  ['uploading', '/upload', async (p) => { await p.route((u) => u.pathname === '/files', () => undefined); await p.locator('input[type=file]').setInputFiles(await five(p, 'cello')); await choose(p, 'What it is', 'Other'); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); await p.getByText(/^Leave this window|Leave this window/).waitFor(); await p.getByRole('link', { name: 'Connections', exact: true }).click(); await p.waitForTimeout(500); }],
  ['upload-gone', '/upload', async (p) => { const file = test.info().outputPath('changed letter.txt'); writeFileSync(file, 'one'); await p.locator('input[type=file]').setInputFiles([file]); await choose(p, 'What it is', 'Letter'); await p.waitForTimeout(1500); appendFileSync(file, 'two'); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); await p.getByText('The file can no longer be read.').waitFor(); }],
  ['upload-unsure', '/upload', async (p) => { await p.locator('input[type=file]').setInputFiles([{ name: 'strange.csv', mimeType: 'text/csv', buffer: table('trumpet') }, { name: 'call.wav', mimeType: 'audio/wav', buffer: sound() }]); await choose(p, 'What it is', 'Other'); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); await p.getByText(/^Yes, read it/).click({ timeout: 60_000 }); await p.getByRole('region', { name: 'First lines of the table' }).waitFor(); }],
  ['upload', '/upload'], ['upload-files', '/upload', async (p) => { await p.locator('input[type=file]').setInputFiles(await five(p, 'cello')); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); }],
  ['upload-offer', '/upload', async (p) => { await p.locator('input[type=file]').setInputFiles(await five(p, 'cello')); await choose(p, 'What it is', 'Other'); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); await p.getByRole('button', { name: 'Keep', exact: true }).waitFor({ timeout: 60_000 }); }],
  ['upload-stop', '/upload', async (p) => { await p.route((u) => u.pathname === '/files', () => undefined); await p.locator('input[type=file]').setInputFiles(await five(p, 'cello')); await choose(p, 'What it is', 'Other'); await p.getByRole('button', { name: 'Upload', exact: true }).last().click(); await main(p).getByRole('button', { name: 'Cancel', exact: true }).click(); await p.getByRole('dialog').waitFor(); }],
  ['upload-handed', '/upload', async (p) => { await p.evaluate(async () => { await (await caches.open('shared-files')).put('/shared/0', new Response('made up', { headers: { 'x-name': 'Letter.txt' } })); }); await p.goto('/upload?shared=1'); await p.getByText('Another app or web page').waitFor(); }],
  ['devices-held', '/devices?add=iphone', async (p) => { const d = p.getByRole('dialog'); await d.getByText('These messages are mine').click(); await d.getByRole('button', { name: 'Go on' }).click(); await d.getByLabel('Number or address').fill('555-0100'); await d.getByRole('button', { name: 'Go on' }).click(); await d.getByRole('alert').waitFor(); }],
  ['devices-again', '/devices', async (p) => { for (const b of await main(p).getByRole('button', { name: 'Details' }).all()) await b.click(); await p.getByRole('button', { name: 'Archive Dr. Sample again' }).last().click(); await p.getByRole('dialog').waitFor(); }],
  ['devices', '/devices'], ['devices-add', '/devices?add=android'], ['devices-key', '/devices?add=android', async (p) => { const d = p.getByRole('dialog'); await d.getByText('These messages are mine').click(); await d.getByRole('button', { name: 'Go on' }).click(); await d.getByText('Is there anybody').waitFor(); await p.waitForTimeout(300); await d.getByRole('button', { name: 'Go on' }).click(); await d.getByLabel('Line to paste', { exact: true }).waitFor(); }],
  ['devices-left-out', '/devices?add=iphone', async (p) => { const d = p.getByRole('dialog'); await d.getByText('These messages are mine').click(); await d.getByRole('button', { name: 'Go on' }).click(); await d.getByText('Is there anybody').waitFor(); }],
  ['settings', '/settings'], ['not-found', '/nowhere'], ['toast', '/settings', press('Send a test notice')],
  ['failed', '/archive', async (p) => { await p.route((u) => u.pathname === '/api/items', (r) => r.fulfill({ status: 500, body: '' })); await p.reload(); }],
];

for (const [name, at, before] of PAGES.filter(([n]) => !ONLY || ONLY.includes(n))) for (const width of WIDTHS) {
  test(`${name} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
    await open(page, typeof at === 'string' ? at : at());
    await page.waitForLoadState('networkidle');
    // One step that fails must not keep the other pictures from being taken; the last test names it.
    if (before) await before(page).catch((e: Error) => { faults.push(`${name} ${width}: ${e.message.slice(0, 300)}`); });
    await page.waitForTimeout(700);
    await shoot(page, name, width);
  });
}

for (const width of WIDTHS) if (!ONLY || ONLY.includes('signin')) test(`signin ${width}`, async ({ page }) => {
  mkdirSync(FOLDER, { recursive: true });
  const shot = async (name: string): Promise<void> => { await page.waitForTimeout(400); await page.screenshot({ path: path.join(FOLDER, `${name}-${width}.png`), fullPage: true }); };
  await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
  await likeInAws(page);
  await page.goto('/');
  await page.getByLabel('E-mail').fill('owner@example.com');
  await shot('signin');
  await field(page, 'Password').fill('Temporary-1234');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('New password').fill('My-own-made-up-1');
  await page.getByLabel('The same password again').fill('My-own-made-up-1');
  await shot('signin-new');
  await page.getByRole('button', { name: 'Save and go on' }).click();
  await page.getByLabel('Code from the app').waitFor();
  await shot('signin-app');
});

test('every page could be brought to what its picture shows', () => { expect(faults).toEqual([]); });

// The two pictures of the README, with made-up rows: DOCS=1 SHOTS=<folder> npx playwright test --project=shots -g README
if (process.env.DOCS) test('pictures for the README', async ({ page }) => {
  const docs = path.join(import.meta.dirname, '../docs');
  mkdirSync(docs, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/settings');
  const { services } = await api<{ services: Array<{ id: string; service: string; way: string; mark: string; group: string }> }>(page, 'GET', '/api/services');
  const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
  const rows: ReadonlyArray<readonly [string, string, number, number, number]> = [['gmail', 'Pat\'s mail', 18_204, 4, 0], ['android-messages', 'Pat\'s phone', 6_318, 11, 0], ['iphone-messages', 'Robin\'s iPhone', 9_770, 3, 0], ['slack', 'Garden club', 2_145, 2, 0], ['zoom', 'Meetings', 312, 14, 0], ['website', 'My website', 41, 380, 0], ['instagram-export', 'Garden pictures', 640, 5_000, 0]];
  const connections = rows.flatMap(([id, name, n, last], i) => { const s = services.find((x) => x.id === id); return s ? [{ id: `made-up-${i}`, name, service: id, serviceName: s.service, group: s.group, way: s.way, mark: s.mark, status: 'works', statusText: `Works. ${n.toLocaleString('en-US')} items copied.`, count: n, firstCopyAt: ago(60 * 24 * (90 - i * 9) + i * 217), lastCopyAt: ago(last), lastRunAt: ago(last), failures: 0, addresses: {}, running: false, pulls: true }] : []; });
  await page.route((u) => u.pathname === '/api/connections', (r) => r.fulfill({ json: { connections, sentence: `${connections.filter((c) => c.mark === 'automatic').length} of ${connections.length} connections are automatic.`, counts: { works: connections.length, failing: 0 } } }));
  await page.goto('/connections');
  await expect(page.getByText('Garden club')).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(docs, 'connections.png') });
  const hit = (n: number, o: object) => ({ id: String(n).repeat(64).slice(0, 64), kind: 'message', version: 1, files: 0, byHand: false, sentAt: ago(n * 700), sentAtKnown: true, ...o });
  const items = [
    hit(1, { service: 'Gmail (Google Workspace)', title: 'The \u0001garden\u0002 on Sunday', people: 'Pat Sample · Kim Muster', snippet: 'Shall we meet at the \u0001garden\u0002 gate at three? I bring the cake.', files: 2 }),
    hit(2, { service: 'Android phone: SMS and MMS', title: 'Robin Example', people: 'Robin Example · +15555550111', snippet: 'The \u0001garden\u0002 gate is open again.' }),
    hit(3, { service: 'Slack', title: '#planning', people: 'Kim Muster', snippet: 'New plan for the \u0001garden\u0002 party, with the blue umbrellas.', files: 1, version: 2, kind: 'edit' }),
    hit(4, { service: 'Uploaded by hand', title: 'chat with Robin.png', people: 'Robin Example', snippet: 'See you in the \u0001garden\u0002 tomorrow', files: 1, byHand: true, kind: 'file', readByComputer: true }),
    hit(5, { service: 'Zoom', title: 'Call about the \u0001garden\u0002 plan', people: 'Pat Sample · Robin Example', snippet: 'Recording, 12 minutes', files: 1, kind: 'recording' }),
  ];
  await page.route((u) => u.pathname === '/api/items', (r) => r.fulfill({ json: { items, total: items.length, notes: [] } }));
  await page.route((u) => u.pathname === '/api/items/counts', (r) => r.fulfill({ json: { total: 37_430, earliest: '2019-04-02T10:00:00Z', latest: ago(4), services: [] } }));
  await page.goto('/archive?q=garden');
  await expect(page.getByText('5 items found')).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(docs, 'archive.png') });
});
