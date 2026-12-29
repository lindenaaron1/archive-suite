import { appendFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { messages } from './files';
import { choose, field, main, open, PASSWORD, untilFound, watch } from './help';

// What stays while a person moves around, waits, or has to sign in again.
let errors: string[] = [];
test.beforeEach(({ page }) => { errors = watch(page); });
test.afterEach(() => expect(errors).toEqual([]));

const isFile = (u: URL): boolean => u.pathname === '/files';
/** Holds back every file that is being sent until `go` is called. */
async function hold(page: Page): Promise<{ go: () => void; readonly sent: string[] }> {
  let go = (): void => undefined;
  const wait = new Promise<void>((done) => { go = done; });
  const sent: string[] = [];
  await page.route(isFile, async (r) => { if (r.request().method() === 'PUT') { sent.push(r.request().url()); await wait; } await r.continue().catch(() => undefined); });
  return { go, sent };
}
async function send(page: Page, files: Parameters<ReturnType<Page['locator']>['setInputFiles']>[0]): Promise<void> {
  await page.locator('input[type=file]').setInputFiles(files);
  await choose(page, 'What it is', 'Letter');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
}
const note = (name: string): { name: string; mimeType: string; buffer: Buffer } => ({ name, mimeType: 'text/plain', buffer: Buffer.from(`Made-up words of ${name}.`) });
const signInAgain = async (page: Page): Promise<void> => {
  await expect(page.getByText('Your sign-in has ended. Sign in again to go on where you were.')).toBeVisible();
  await field(page, 'Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toHaveCount(0);
};

test('an upload goes on while the person looks at other pages, and asks before it would be lost', async ({ page }) => {
  await open(page, '/upload');
  const held = await hold(page);
  await send(page, [note('first.txt')]);
  await expect(page.getByText('Leave this window open until everything is sent.')).toBeVisible();
  await page.getByRole('link', { name: 'Connections', exact: true }).click();
  await expect(page.getByText('Sending one file, 0 %.')).toBeVisible();

  // Closing the window asks. The answer here is no.
  const asked = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  // So does signing out.
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  const question = page.getByRole('dialog');
  await expect(question).toContainText('Stop the upload and sign out?');
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  // And so does the page itself.
  await page.getByRole('link', { name: 'Upload', exact: true }).click();
  await main(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(question).toContainText('Nothing of it is kept, and the files would have to be sent again.');
  await question.getByRole('button', { name: 'Go on', exact: true }).click();
  await page.getByRole('link', { name: 'Connections', exact: true }).click();

  held.go();
  await expect(page.getByText('The upload is finished.')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Open the upload' }).click();
  await expect(page.getByText('Kept in the archive')).toBeVisible();
  expect(held.sent).toHaveLength(1);
  // Once it was seen, nothing tells it any more.
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('The upload is finished.')).toHaveCount(0);
  await page.getByRole('link', { name: 'Upload', exact: true }).click();
  await page.getByRole('button', { name: 'Upload more' }).click();
  await expect(page.getByText('Choose files')).toBeVisible();
});

test('while "Stop this upload?" stands nothing is kept, and the next upload begins without it', async ({ page }) => {
  await open(page, '/upload');
  const held = await hold(page);
  const kept: string[] = [];
  page.on('request', (r) => { if (/^\/api\/uploads\/[^/]+\/keep$/.test(new URL(r.url()).pathname)) kept.push(r.url()); });
  await send(page, [note('wrong one.txt')]);
  await main(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  const question = page.getByRole('dialog', { name: 'Stop this upload?' });
  await expect(question).toBeVisible();
  // The last file arrives while the person is reading.
  const looked = page.waitForResponse((r) => /^\/api\/uploads\/[^/]+\/look$/.test(new URL(r.url()).pathname));
  held.go();
  await looked;
  await page.waitForTimeout(2500);
  await expect(question).toBeVisible();
  expect(kept).toEqual([]);
  await question.getByRole('button', { name: 'Stop the upload' }).click();
  await expect(page.getByText('Choose files')).toBeVisible();
  await expect(question).toHaveCount(0);

  // The files still stand there. The next upload is kept by itself, and nobody is asked.
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await expect(question).toHaveCount(0);
  expect(kept).toHaveLength(1);
});

test('"Go on" keeps the files, and Cancel beside Keep stops', async ({ page }) => {
  await open(page, '/upload');
  const held = await hold(page);
  await send(page, [note('right one.txt')]);
  await main(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  const question = page.getByRole('dialog', { name: 'Stop this upload?' });
  held.go();
  await page.waitForTimeout(1500);
  await question.getByRole('button', { name: 'Go on', exact: true }).click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });

  // Two files of one service: the account of one is offered for the other.
  await page.getByRole('button', { name: 'Upload more' }).click();
  await send(page, ['tuba', 'viola'].map((w) => ({ name: `${w}.csv`, mimeType: 'text/csv', buffer: messages(w) })));
  const accounts = main(page).getByLabel('Account', { exact: true });
  await expect(accounts).toHaveCount(2, { timeout: 60_000 });
  const forAll = page.getByRole('button', { name: 'Use this account for all files of this kind' });
  await expect(forAll).toHaveCount(0);
  await accounts.first().fill('pat@example.com');
  await forAll.click();
  await expect(accounts.nth(1)).toHaveValue('pat@example.com');
  await expect(forAll).toHaveCount(0);
  await expect(accounts.first()).toBeFocused();
  await main(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await question.getByRole('button', { name: 'Stop the upload' }).click();
  await expect(page.getByText('Choose files')).toBeVisible();
});

test('typed values are not lost by the strip, by "Back" or by a link without a question', async ({ page }) => {
  await open(page, '/connections/add');
  await page.getByRole('searchbox').last().fill('Made-up Messages');
  await main(page).getByRole('listitem').filter({ has: page.getByRole('heading', { name: /^Made-up Messages/ }) }).getByRole('link').first().click();
  await field(page, 'Key').fill('typed');
  const question = page.getByRole('dialog', { name: 'Discard what you typed?' });
  await page.getByRole('link', { name: 'Archive', exact: true }).click();
  await expect(question.getByRole('button', { name: 'Keep typing' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  await page.goBack();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(/\/connections\/add\/example/);
  await question.getByRole('button', { name: 'Keep typing' }).click();
  await expect(field(page, 'Key')).toHaveValue('typed');
  await page.goBack();
  await question.getByRole('button', { name: 'Discard' }).click();
  await expect(page).toHaveURL(/\/connections\/add(\?.*)?$/);
  // Nothing typed, nothing asked.
  await page.goForward();
  await expect(field(page, 'Key')).toHaveValue('');
  await page.getByRole('link', { name: 'Archive', exact: true }).click();
  await expect(page).toHaveURL(/\/archive$/);
  await expect(question).toHaveCount(0);
});

test('a sign-in that ends during an upload is asked for over the page, and the upload goes on', async ({ page }) => {
  await open(page, '/upload');
  let ended = true;
  await page.route((u) => /^\/api\/uploads\/[^/]+\/finish$/.test(u.pathname), (r) => (ended ? r.fulfill({ status: 401, json: { error: 'Sign in first.' } }) : r.continue()));
  const held = await hold(page);
  held.go();
  await send(page, [note('second.txt'), note('third.txt')]);
  await expect(page.getByText('Your sign-in has ended.')).toBeVisible();
  ended = false;
  await signInAgain(page);
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  // No file was sent a second time.
  expect(held.sent).toHaveLength(2);
});

test('what was typed is still there after signing in again', async ({ page }) => {
  await open(page, '/connections/add/example');
  await field(page, 'Key').fill('typed before');
  await page.route((u) => u.pathname === '/api/connections/try', (r) => r.fulfill({ status: 401, json: { error: 'Sign in first.' } }));
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await signInAgain(page);
  await expect(field(page, 'Key')).toHaveValue('typed before');
  await expect(page).toHaveTitle(/^Made-up Messages/);
});

test('a file that was changed after it was chosen is named, and can be chosen again', async ({ page }) => {
  await open(page, '/upload');
  const file = test.info().outputPath('changed.txt');
  writeFileSync(file, 'The first words.');
  await page.locator('input[type=file]').setInputFiles([file]);
  await choose(page, 'What it is', 'Letter');
  // The browser tells a change by the time of the file, in whole seconds.
  await page.waitForTimeout(1500);
  appendFileSync(file, ' And more of them.');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('The file can no longer be read. Was it moved or changed?')).toBeVisible();
  await expect(page.getByText('Archive Suite isn\'t running on this computer.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await main(page).locator('input[type=file]').setInputFiles([file]);
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
});

test('a link that is too old is replaced by a new one', async ({ page }) => {
  await open(page, '/upload');
  const used: string[] = [];
  const asked: unknown[] = [];
  page.on('request', (r) => { if (/^\/api\/uploads\/[^/]+\/parts$/.test(new URL(r.url()).pathname)) asked.push(r.postDataJSON()); });
  await page.route(isFile, (r) => {
    if (r.request().method() !== 'PUT') return r.continue();
    used.push(r.request().url());
    return used.length === 1 ? r.fulfill({ status: 403, body: 'Request has expired' }) : r.continue();
  });
  await send(page, [note('old link.txt')]);
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  expect(used).toHaveLength(2);
  expect(asked).toEqual([{ file: 0, parts: [1] }]);
});

test('an archive that answers slowly is asked one thing at a time, and its answers count', async ({ page }) => {
  await open(page, '/settings');
  let now = 0;
  let most = 0;
  let answers = 0;
  const connection = (status: string) => ({ id: 'aaaaaaaaaa', name: 'Slow chat', service: 'example', serviceName: 'Made-up Messages', group: 'chat', way: 'Direct connection', mark: 'automatic', status, statusText: status, count: 1, failures: 0, addresses: {}, running: false, pulls: true });
  await page.route((u) => u.pathname === '/api/connections', async (r) => {
    now += 1;
    most = Math.max(most, now);
    if (answers > 0) await new Promise((done) => setTimeout(done, 7000)); // longer than the 5 seconds after which the page asks again
    answers += 1;
    now -= 1;
    await r.fulfill({ json: { connections: [connection(answers === 1 ? 'copying' : 'works')], sentence: '1 of 1 connection is automatic.', counts: { works: 1, failing: 0 } } }).catch(() => undefined);
  });
  await page.getByRole('link', { name: 'Connections', exact: true }).click();
  const row = page.getByRole('row', { name: /Slow chat/ });
  await expect(row).toContainText('Copying');
  await expect(row).toContainText('Works', { timeout: 25_000 });
  expect(most).toBe(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('back from an item: the same rows, ticks and place in the list', async ({ page }) => {
  test.setTimeout(150_000);
  await open(page, '/upload');
  const lines = Array.from({ length: 120 }, (_, i) => `2026-01-${String(1 + (i % 28)).padStart(2, '0')} 10:${String(i % 60).padStart(2, '0')},Kim,Pat,Row ${i} about the pianoforte`);
  await send(page, [{ name: 'long.csv', mimeType: 'text/csv', buffer: Buffer.from(`date,from,to,message\n${lines.join('\n')}\n`) }]);
  await page.getByRole('button', { name: 'Keep', exact: true }).click({ timeout: 60_000 });
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=pianoforte&kind=message', page.getByText('120 items found'));

  const rows = main(page).locator('.as-hit');
  await page.getByRole('button', { name: 'Show more (50 of 120)' }).click();
  await expect(rows).toHaveCount(100);
  for (const n of [60, 61]) await rows.nth(n).locator('.slds-checkbox_faux').click();
  await expect(page.getByRole('button', { name: 'Check the 2 chosen' })).toBeAttached();
  const far = (): Promise<number> => page.evaluate(() => document.getElementById('sf-main')!.scrollTop);
  const asked: string[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/items') asked.push(r.url()); });
  const link = rows.nth(70).getByRole('link');
  await link.scrollIntoViewIfNeeded();
  expect(await far()).toBeGreaterThan(2000);
  // Where the row stands in the window, as a person sees it, once the line above the search is there.
  const status = page.getByText(/^\d+ items, from /);
  await expect(status).toBeAttached();
  const top = (): Promise<number> => link.evaluate((e) => e.getBoundingClientRect().top);
  const before = await top();

  for (const back of ['link', 'browser'] as const) {
    await link.click();
    await expect(page.getByRole('heading', { name: 'Details' })).toBeVisible();
    expect(await far()).toBe(0);
    if (back === 'link') await page.getByRole('link', { name: 'Back to the results' }).click(); else await page.goBack();
    await expect(rows, back).toHaveCount(100);
    await expect(page.getByRole('button', { name: 'Check the 2 chosen' }), back).toBeAttached();
    await expect(status).toBeAttached();
    expect(Math.abs((await top()) - before), back).toBeLessThan(5);
  }
  expect(asked).toEqual([]);

  // A new search starts new. An item that was opened by its address leads to the archive, not to another page.
  await page.getByRole('link', { name: 'Archive', exact: true }).click();
  await expect(rows).toHaveCount(50);
  const item = (await rows.first().getByRole('link').getAttribute('href'))!;
  await page.goto('/settings');
  await page.goto(item);
  await page.getByRole('link', { name: 'Go to the archive' }).click();
  await expect(page).toHaveURL(/\/archive$/);
});

test('while a new search loads, nothing can be done with the rows of the last one', async ({ page }) => {
  await open(page, '/archive');
  const all = main(page).getByRole('button', { name: /^Download all .* as a ZIP$/ });
  await expect(all).toBeEnabled();
  let go = (): void => undefined;
  const wait = new Promise<void>((done) => { go = done; });
  await page.route((u) => u.pathname === '/api/items' && u.searchParams.get('q') === 'made', async (r) => { await wait; await r.continue(); });
  const find = page.getByRole('searchbox', { name: 'Words' });
  await find.fill('made');
  await find.press('Enter');
  await expect(all).toBeDisabled();
  await expect(main(page).getByRole('button', { name: /^Check all/ })).toBeDisabled();
  await expect(main(page).locator('.as-hits')).toHaveAttribute('inert', '');
  go();
  await expect(all).toBeEnabled();
});

test('a day "From" after the day "To" is told', async ({ page }) => {
  await open(page, '/archive?from=2026-03-02&to=2026-03-01');
  await expect(page.getByText('This day is before the one under From.')).toBeVisible();
  await expect(page.getByText('The day under From is after the day under To. Change one of them.')).toBeVisible();
});

test('the keyboard goes along to a new page, and to a part of a page', async ({ page }) => {
  await open(page, '/connections');
  await page.getByRole('link', { name: 'Settings', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/settings$/);
  await expect(main(page)).toBeFocused();
  // The only link over the header leads there too.
  await expect(page.locator('a[href="#sf-main"], a[href="#sf-navigation"]')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Pages' })).toBeVisible();
});

test('a window that opens together with a new page keeps the keyboard', async ({ page }) => {
  for (const [service, button, label] of [['android-messages', 'Add a phone', 'Add a phone'], ['saved-pages', 'Add a browser', 'Add a browser']] as const) {
    await open(page, `/connections/add/${service}`);
    await main(page).getByRole('button', { name: button }).first().focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: label });
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await page.waitForTimeout(500);
    await page.keyboard.type('Kitchen');
    await expect(dialog.getByLabel('Name')).toHaveValue('Kitchen');
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.closest('[role=dialog]') !== null), `${service}, Tab ${i + 1}`).toBe(true);
    }
  }
});

test('signing out takes away what the phone shared', async ({ page }) => {
  await open(page, '/settings');
  await page.evaluate(async () => { await (await caches.open('shared-files')).put('/shared/0', new Response('made up')); });
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(await page.evaluate(() => caches.has('shared-files'))).toBe(false);
});
