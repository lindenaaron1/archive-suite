import { expect, test, type Page } from '@playwright/test';
import { five, mail } from './files';
import { api, asPhone, choose, field, main, open, untilFound, watch } from './help';

// 390 points wide, with a finger instead of a mouse.
const PAGES = ['/connections', '/connections/add', '/connections/add/example', '/archive', '/archive/work', '/upload', '/devices', '/settings', '/guide'];

test('no page is wider than the phone, and the strip leads everywhere', async ({ page }) => {
  const errors = watch(page);
  await open(page, '/connections');
  for (const path of PAGES) {
    await page.goto(path);
    await expect(main(page).locator('h1, h2, .slds-card, article').first(), path).toBeVisible();
    await page.waitForTimeout(300);
    const wide = await page.evaluate(() => { const m = document.getElementById('sf-main')!; return [document.documentElement.scrollWidth, m.scrollWidth - m.clientWidth]; });
    expect(wide, path).toEqual([390, 0]);
  }
  for (const [name, path] of [['Connections', '/connections'], ['Archive', '/archive'], ['Upload', '/upload'], ['Devices', '/devices'], ['Settings', '/settings']] as const) {
    await page.locator('#sf-navigation').getByRole('link', { name }).tap();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  }
  expect(errors).toEqual([]);
});

test('the list of connections says also on a phone how each one works', async ({ page }) => {
  await open(page, '/connections');
  const row = main(page).locator('tbody tr').first();
  await expect(row).toContainText('Automatic');
  await expect(main(page).getByText('In a wider window you also see')).not.toContainText('How');
});

/** Letters about as wide as any phone shows them, put in as a style sheet of its own because the pages refuse styles in the page. */
const wideLetters = (page: Page): Promise<void> => page.evaluate(async () => {
  const s = new CSSStyleSheet();
  s.replaceSync('* { font-family: Verdana, "DejaVu Sans", sans-serif !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, s];
  await document.fonts.ready;
});
/** What sticks out of the page to the right, and what is cut off in a card. Boxes that scroll sideways on purpose don't count. */
const sticksOut = (page: Page): Promise<string[]> => page.evaluate(() => {
  const out: string[] = [];
  const root = document.getElementById('sf-main') ?? document.body;
  if (document.documentElement.scrollWidth > window.innerWidth) out.push(`the window: ${document.documentElement.scrollWidth}`);
  if (root.scrollWidth > root.clientWidth) out.push(`the content: ${root.scrollWidth} in ${root.clientWidth}`);
  const scrolls = (e: Element | null): boolean => { for (let x = e; x && x !== root; x = x.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(x).overflowX)) return true; return false; };
  for (const e of [...root.querySelectorAll('*'), ...document.querySelectorAll('#sf-navigation *, .sf-global-header *, [role=dialog] *')]) {
    const b = e.getBoundingClientRect();
    if (b.width > 1 && b.height > 1 && b.right > window.innerWidth + 1 && !scrolls(e.parentElement)) out.push(`${e.tagName.toLowerCase()}.${e.getAttribute('class') ?? ''} ends at ${Math.round(b.right)}: ${(e.textContent ?? '').trim().slice(0, 40)}`);
  }
  return out.slice(0, 10);
});
test('every page fits a phone also with wide letters', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await wideLetters(page);
  expect(await sticksOut(page), 'the sign-in').toEqual([]);
  await open(page, '/connections');
  const c = await api(page, 'POST', '/api/connections', { service: 'file-folder', name: 'A folder with a rather long name for a phone', fields: { door: 's3' }, allowed: true });
  await api(page, 'POST', '/api/devices', { type: 'iphone', name: 'The computer in the study upstairs', allowed: true });
  await page.goto('/upload');
  await page.locator('input[type=file]').setInputFiles([{ name: 'a_name_without_any_space_in_it_that_goes_on_and_on.eml', mimeType: 'message/rfc822', buffer: mail('About the bassoon', 'The bassoon is in the cellar.') }]);
  await choose(page, 'What it is', 'E-mail');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().tap();
  await page.getByRole('button', { name: 'Keep', exact: true }).waitFor({ timeout: 60_000 });
  await wideLetters(page);
  expect(await sticksOut(page), 'the question about a file').toEqual([]);
  await page.getByRole('button', { name: 'Keep', exact: true }).tap();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  expect(await sticksOut(page), 'the end of an upload').toEqual([]);
  await untilFound(page, '/archive?q=bassoon&kind=message', main(page).locator('.as-hit a').first());
  const item = (await main(page).locator('.as-hit a').first().getAttribute('href'))!;
  await api(page, 'POST', '/api/exports', { filters: { q: 'bassoon' } });
  for (const path of [...PAGES, '/guide?step=choose', '/guide?step=list', '/connections/add/gmail', '/connections/add/instagram-export', '/connections/add?mark=not-possible', `/connections/${c.id}`, '/archive?q=bassoon', '/archive?q=nothinglikethis', item, '/devices?add=android', '/nowhere']) {
    await page.goto(path);
    await expect(main(page).locator('h1, h2, .slds-card, article').first(), path).toBeVisible();
    await wideLetters(page);
    await page.waitForTimeout(400);
    expect(await sticksOut(page), path).toEqual([]);
  }
  await api(page, 'DELETE', `/api/connections/${c.id}`);
});

test('every page and the windows with a question fit a phone of 360 points', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, '/connections');
  const c = await api(page, 'POST', '/api/connections', { service: 'file-folder', name: 'A folder with a long name of its own', fields: { door: 's3' }, allowed: true });
  const { device, line } = await api(page, 'POST', '/api/devices', { type: 'iphone', name: 'The computer in the kitchen with a long name', allowed: true });
  await api(page, 'PUT', `/api/devices/${device.id}/left-out`, { number: '+15555550161', name: 'Dr. Alexandria Montgomery-Featherstonehaugh', out: true });
  await asPhone(line, 'POST', '/device/v1/report', { version: '1.0.0' });
  for (const path of [...PAGES, '/guide?step=choose', '/guide?step=list', `/connections/${c.id}`, '/connections/add/gmail', '/archive?q=nothinglikethis', '/nowhere', `/devices?open=${device.id}`]) {
    await page.goto(path);
    await expect(main(page).locator('h1, h2, .slds-card, article').first(), path).toBeVisible();
    await page.waitForTimeout(400);
    expect(await sticksOut(page), path).toEqual([]);
  }
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: /^Archive Dr\. Alexandria/ }).tap();
  await expect(dialog).toContainText('are copied from now on');
  expect(await sticksOut(page), 'archive again').toEqual([]);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

  await page.goto('/devices?add=android');
  await dialog.getByText('These messages are mine').tap();
  await dialog.getByRole('button', { name: 'Go on' }).tap();
  await dialog.getByLabel('Number or address').fill('555-0100');
  await dialog.getByRole('button', { name: 'Go on' }).tap();
  await expect(dialog.getByRole('alert')).toBeInViewport();
  expect(await sticksOut(page), 'somebody to leave out').toEqual([]);
  // Also when the person looked at the top again and presses once more.
  await dialog.getByRole('alert').evaluate((e) => { for (let p = e.parentElement; p; p = p.parentElement) p.scrollTop = 0; });
  await expect(dialog.getByRole('alert')).not.toBeInViewport({ ratio: 0.9 });
  await dialog.getByRole('button', { name: 'Go on' }).tap();
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 0.9 });

  await page.goto('/connections/add/example');
  await field(page, 'Key').fill('typed');
  await page.locator('#sf-navigation').getByRole('link', { name: 'Archive' }).tap();
  await expect(dialog).toContainText('Discard what you typed?');
  expect(await sticksOut(page), 'typed values').toEqual([]);
  await dialog.getByRole('button', { name: 'Discard' }).tap();

  await page.goto('/upload');
  await page.route((u) => u.pathname === '/files', () => undefined);
  await page.locator('input[type=file]').setInputFiles([{ name: 'a_name_without_any_space_in_it_that_goes_on_and_on.txt', mimeType: 'text/plain', buffer: Buffer.from('made up') }]);
  await choose(page, 'What it is', 'Letter');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().tap();
  await main(page).getByRole('button', { name: 'Cancel', exact: true }).tap();
  await expect(dialog).toContainText('Stop this upload?');
  expect(await sticksOut(page), 'stop an upload').toEqual([]);
  await dialog.getByRole('button', { name: 'Stop the upload' }).tap();
  await expect(page.getByText('Choose files')).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  for (const d of (await api(page, 'GET', '/api/devices')).devices) await api(page, 'DELETE', `/api/devices/${d.id}`);
  await api(page, 'DELETE', `/api/connections/${c.id}`);
});

test('on a narrow phone the whole table of connections is seen, with the menu of each', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, '/connections');
  const c = await api(page, 'POST', '/api/connections', { service: 'file-folder', name: 'A folder with a long name of its own', fields: { door: 's3' }, allowed: true });
  await page.reload();
  const menu = main(page).getByRole('row', { name: /A folder with a long name/ }).getByRole('button').last();
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(348);
  expect(await main(page).locator('.sf-table-box').first().evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
  await api(page, 'DELETE', `/api/connections/${c.id}`);
});

test('the strip at the bottom says in words where it leads', async ({ page }) => {
  await open(page, '/connections');
  for (const name of ['Connections', 'Archive', 'Upload', 'Devices', 'Settings']) {
    const box = (await page.locator('#sf-navigation').getByText(name, { exact: true }).boundingBox())!;
    expect(box.width, name).toBeGreaterThan(20);
    expect(box.y + box.height, name).toBeLessThanOrEqual(844);
  }
});

test('a message at the top and long titles can be read whole', async ({ page }) => {
  await open(page, '/settings');
  await page.getByRole('button', { name: 'Send a test notice' }).tap();
  const toast = page.locator('.slds-notify_toast').first();
  await expect(toast).toBeVisible();
  const box = (await toast.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await toast.getByRole('button', { name: 'Close' }).tap();
  await expect(toast).toHaveCount(0);
  for (const at of ['/connections', '/guide?step=choose', '/connections/add/android-messages']) {
    await page.goto(at);
    await expect(main(page).locator('h1').first()).toBeVisible();
    await page.waitForTimeout(300);
    const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#sf-main h1 .slds-truncate, #sf-main h2 .slds-truncate')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
    expect(cut, at).toEqual([]);
  }
});

test('upload five files of different kinds from the phone, and find a word in the screenshot', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles(await five(page, 'saxophone'));
  await expect(page.getByText('5 files,')).toBeVisible();
  await choose(page, 'What it is', 'Text message');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().tap();
  await page.getByRole('button', { name: 'Keep', exact: true }).tap({ timeout: 60_000 });
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 90_000 });
  await untilFound(page, '/archive?q="bring the saxophone"', page.getByText('1 item found'));
  await main(page).locator('.as-hit a').first().tap();
  await expect(page.getByText('Words in chat saxophone.png')).toBeVisible();
  expect(await page.evaluate(() => { const m = document.getElementById('sf-main')!; return m.scrollWidth - m.clientWidth; })).toBe(0);
});

test.describe('the worker of the installed app', () => {
test.use({ serviceWorkers: 'allow' });

test('it can be installed, and what the Share menu sends lands in Upload', async ({ page }) => {
  await open(page, '/upload');
  const manifest = await page.evaluate(async () => (await fetch(document.querySelector<HTMLLinkElement>('link[rel=manifest]')!.href)).json());
  expect(manifest.share_target).toMatchObject({ action: '/upload/shared', method: 'POST', enctype: 'multipart/form-data' });
  for (const icon of manifest.icons as Array<{ src: string; sizes: string; type: string }>) {
    const size = await page.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return `${i.naturalWidth}x${i.naturalHeight}`; }, icon.src);
    expect(size, icon.src).toBe(icon.sizes);
  }
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload(); // from now on the worker answers
  await expect(page.getByText('Choose files')).toBeVisible();
  // As Android does it: a form with files, sent to the address of the manifest.
  await page.evaluate(({ action, name }) => {
    const f = document.createElement('form');
    f.method = 'post'; f.action = action; f.enctype = 'multipart/form-data';
    const i = document.createElement('input');
    i.type = 'file'; i.name = name; i.multiple = true;
    const d = new DataTransfer();
    d.items.add(new File(['made up'], 'Screenshot für Pat.png', { type: 'image/png' }));
    i.files = d.files;
    f.append(i); document.body.append(f); f.submit();
  }, { action: manifest.share_target.action as string, name: manifest.share_target.params.files[0].name as string });
  await expect(page.getByText('Screenshot für Pat.png', { exact: true })).toBeVisible();
  await expect(page.getByText('Another app or web page handed these over. Take out what isn\'t yours.')).toBeVisible();
  await expect(page).toHaveURL(/\/upload$/);
  // Taken once: they don't come again.
  await page.reload();
  await expect(page.getByText('Choose files')).toBeVisible();
  await expect(page.getByText('Screenshot für Pat.png', { exact: true })).toHaveCount(0);
});

test('without a connection the installed app says so in plain words', async ({ page, context }) => {
  await open(page, '/archive');
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  await expect(main(page)).toBeVisible();
  await context.setOffline(true);
  await page.goto('/connections');
  await expect(page.getByRole('heading', { name: 'Archive Suite isn\'t running' })).toBeVisible();
  await context.setOffline(false);
});
});
