import { expect, test } from '@playwright/test';
import { api, main, open, PASSWORD, tick, watch } from './help';

// Not the time zone of the server, whatever computer this runs on.
test.use({ timezoneId: 'Pacific/Auckland' });

test('the first visit: a password, then the guide that picks the most automatic way', async ({ page }) => {
  const errors = watch(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Choose a password' })).toBeVisible();
  await page.getByLabel('New password').fill('short');
  await page.getByLabel('The same password again').fill('short');
  await page.getByRole('button', { name: 'Save and go on' }).click();
  await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
  await page.getByLabel('New password').fill(PASSWORD);
  await page.getByLabel('The same password again').fill('another password');
  await page.getByRole('button', { name: 'Save and go on' }).click();
  await expect(page.getByText('The two passwords are not the same.')).toBeVisible();
  await page.getByLabel('The same password again').fill(PASSWORD);
  await page.getByRole('button', { name: 'Save and go on' }).click();

  await expect(page.getByRole('heading', { name: 'Set up your archive' })).toBeVisible();
  expect(page.url()).toContain('/guide');
  await expect(page.getByRole('button', { name: 'Show my list' })).toBeDisabled();
  const names = [await tick(page, 0), await tick(page, 1), await tick(page, 3)];
  await expect(main(page).getByText('3 chosen')).toBeVisible();
  await page.getByRole('button', { name: 'Show my list' }).click();
  for (const name of names) await expect(main(page).getByText(name, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/0 of 3 are set up/)).toBeVisible();

  // The answers are kept, also after the page is opened again.
  await page.goto('/');
  await expect(page.getByText(/0 of 3 are set up/)).toBeVisible();
  await page.getByRole('button', { name: 'Finish later' }).click();
  await expect(page).toHaveURL(/\/connections$/);
  await expect(page.getByText('Nothing is connected yet')).toBeVisible();
  await page.goto('/archive');
  await expect(page.getByText('The archive is empty')).toBeVisible();
  // The days are those of the person from the first visit on.
  expect(await api(page, 'GET', '/api/settings')).toMatchObject({ timeZone: 'Pacific/Auckland', timeZoneSet: true });
  await api(page, 'PUT', '/api/settings', { timeZone: 'America/New_York' });
  expect(errors).toEqual([]);
});

test('a time zone that can\'t be saved is said, with the way to choose it', async ({ page }) => {
  await open(page, '/connections');
  await page.route((u) => u.pathname === '/api/settings', async (r) => {
    if (r.request().method() !== 'GET') return r.fulfill({ status: 500, json: { error: 'Something went wrong.' } });
    const a = await r.fetch();
    return r.fulfill({ response: a, json: { ...(await a.json()), timeZone: 'UTC', timeZoneSet: false } });
  });
  await page.reload();
  await expect(page.getByText('Your time zone couldn\'t be saved, so times are shown in UTC.')).toBeVisible();
  await page.getByRole('link', { name: 'Choose it under Settings' }).click();
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeVisible();
});
