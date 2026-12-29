import { expect, test, type Page } from '@playwright/test';
import { field, main, open } from './help';

// What a person sees when something is wrong. The answers are the real ones of the program, with one thing changed.
const faults = (page: Page): string[] => { const all: string[] = []; page.on('pageerror', (e) => all.push(String(e))); return all; };
const PAGES = ['/connections', '/connections/add', '/archive', '/archive/work', '/devices', '/guide'];

test('every page says a failed answer in a plain sentence and goes on after "Try again"', async ({ page }) => {
  const all = faults(page);
  await open(page, '/settings');
  let broken = true;
  const settings = (url: URL): boolean => url.pathname.startsWith('/api/') && url.pathname !== '/api/settings';
  await page.route(settings, (r) => (broken ? r.fulfill({ status: 500, contentType: 'text/html', body: '<html>Internal Server Error</html>' }) : r.continue()));
  for (const path of PAGES) {
    broken = true;
    await page.goto(path);
    const again = main(page).getByRole('button', { name: 'Try again' }).first();
    await expect(again, path).toBeVisible();
    await expect(main(page), path).toContainText('Something went wrong inside the archive. Try it once more.');
    await expect(main(page), path).not.toContainText(/Internal Server Error|undefined|\[object|NaN/);
    broken = false;
    await again.click();
    await expect(main(page).getByText('Something went wrong inside the archive.').first(), path).toBeHidden();
  }
  expect(all).toEqual([]);
});

test('a lost connection is said in a sentence, and what is typed stays', async ({ page, context }) => {
  const all = faults(page);
  await open(page, '/connections/add/example');
  await page.getByLabel('Address of the service').fill('http://127.0.0.1:4661');
  await field(page, 'Key').fill('made-up-key-1234');
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByText('Archive Suite isn\'t running on this computer. Start it again with "npm run local", then try again.')).toBeVisible();
  await expect(field(page, 'Key')).toHaveValue('made-up-key-1234');
  // Another page would lose it, so the page asks.
  await page.getByRole('link', { name: 'Archive', exact: true }).click();
  await page.getByRole('dialog', { name: 'Discard what you typed?' }).getByRole('button', { name: 'Discard' }).click();
  await expect(main(page).getByText('Archive Suite isn\'t running on this computer.').first()).toBeVisible();
  await context.setOffline(false);
  await main(page).getByRole('button', { name: 'Try again' }).first().click();
  await expect(main(page).getByText('Archive Suite isn\'t running on this computer.')).toHaveCount(0);
  expect(all).toEqual([]);
});

test('missing and wrong values blank nothing', async ({ page }) => {
  await open(page, '/connections');
  const change = (path: string, how: (body: any) => unknown) => page.route((u) => u.pathname === path, async (r) => { const a = await r.fetch(); await r.fulfill({ response: a, json: how(await a.json()) }); });
  const empty = { id: 'aaaaaaaaaa', name: '', service: 'gone-service', serviceName: '', group: 'strange', way: '', mark: 'strange', status: 'strange', statusText: '', count: null, failures: 0 };
  await change('/api/connections', (b) => ({ ...b, connections: [...b.connections, empty] }));
  await page.reload();
  await expect(page.getByRole('link', { name: 'No name' })).toBeVisible();
  await expect(main(page)).toContainText('Not known');
  await expect(main(page)).not.toContainText(/undefined|NaN|\[object|null/);

  // One entry that can't be drawn at all leaves the others on the page.
  await change('/api/items', (b) => ({ ...b, total: 2, notes: [], items: [{ id: 'bad', title: { strange: true } }, { id: 'a'.repeat(64), title: 'A whole item', kind: 'message', service: 'Garden Mail', people: '', sentAt: 'not a day', snippet: null, files: 0, version: 1 }] }));
  await page.goto('/archive');
  await expect(page.getByText('This item can\'t be shown in the list.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'A whole item' })).toBeVisible();
  await expect(main(page).getByText('Not known').first()).toBeVisible();
  // A page whose answer is something else altogether says so, and the strip on the left still works.
  await page.route((u) => u.pathname === '/api/devices', (r) => r.fulfill({ json: { devices: 'none' } }));
  await page.getByRole('link', { name: 'Devices', exact: true }).click();
  await expect(page.getByText('Something went wrong on this page')).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('Notices').first()).toBeVisible();
});

test('addresses that lead nowhere', async ({ page }) => {
  const all = faults(page);
  await open(page, '/nowhere');
  await expect(page.getByText('There is no such page')).toBeVisible();
  await page.goto('/connections/aaaaaaaaaa');
  await expect(page.getByText('There is no such connection')).toBeVisible();
  await page.goto(`/archive/${'a'.repeat(64)}`);
  await expect(page.getByText('There is no such item')).toBeVisible();
  await page.goto('/connections/add/not-there');
  await expect(page.getByText(/There is no such/)).toBeVisible();
  expect(all).toEqual([]);
});

test('an upload that breaks off goes on with "Try again"', async ({ page }) => {
  await open(page, '/upload');
  let broken = true;
  await page.route((u) => u.pathname === '/files', (r) => (broken && r.request().method() === 'PUT' ? r.abort('connectionreset') : r.continue()));
  await page.locator('input[type=file]').setInputFiles([{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('A note about the cello.') }]);
  await page.getByRole('combobox', { name: 'What it is' }).click();
  await page.getByRole('option', { name: 'Letter' }).click();
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('One file wasn\'t sent.')).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText('Archive Suite isn\'t running on this computer.').first()).toBeVisible();
  broken = false;
  await page.getByRole('button', { name: 'Try again' }).last().click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
});

test('a large file goes in parts, and one lost part is sent again', async ({ page }) => {
  await open(page, '/upload');
  let lost = 0;
  let sent = 0;
  await page.route((u) => u.pathname === '/files', (r) => { if (r.request().method() !== 'PUT') return r.continue(); sent += 1; if (sent === 2) { lost += 1; return r.abort('connectionreset'); } return r.continue(); });
  await page.locator('input[type=file]').setInputFiles([{ name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(40 * 1024 * 1024, 'made up ') }]);
  await page.getByRole('combobox', { name: 'What it is' }).click();
  await page.getByRole('option', { name: 'Other' }).click();
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 80_000 });
  expect(lost).toBe(1);
  expect(sent).toBe(4);
});
