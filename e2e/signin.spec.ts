import { expect, test } from '@playwright/test';
import { field, main, open, PASSWORD, watch } from './help';
import { likeInAws } from './signin-aws';

test('a wrong password, signing out, and a sign-in that ended', async ({ page }) => {
  await page.goto('/devices');
  await field(page, 'Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('The password is wrong.')).toBeVisible();
  await field(page, 'Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // Where the person wanted to go.
  await expect(page).toHaveURL(/\/devices$/);
  await expect(main(page).getByText('Add a device')).toBeVisible();
  await page.route((u) => u.pathname === '/api/connections', (r) => r.fulfill({ status: 401, json: { error: 'Sign in first.' } }));
  await page.getByRole('link', { name: 'Connections', exact: true }).click();
  await expect(page.getByText('Your sign-in has ended. Sign in again to go on where you were.')).toBeVisible();
  await page.unrouteAll();
  await field(page, 'Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('"Stay signed in" holds in a new window, and without it nothing stays', async ({ page, context }) => {
  await open(page, '/settings');
  const other = await context.newPage();
  await other.goto('/settings');
  await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await other.getByText('Stay signed in on this device').click();
  await field(other, 'Password').fill(PASSWORD);
  await other.getByRole('button', { name: 'Sign in' }).click();
  await expect(main(other)).toBeVisible();
  const third = await context.newPage();
  await third.goto('/settings');
  await expect(main(third)).toBeVisible();
});

test('the sign-in of AWS: first password, authenticator app, forgotten password', async ({ page }) => {
  const errors = watch(page);
  await likeInAws(page);
  await page.goto('/');
  const send = async (): Promise<void> => { await page.getByLabel('E-mail').fill('owner@example.com'); await field(page, 'Password').fill('Temporary-1234'); await page.getByRole('button', { name: 'Sign in' }).click(); };

  await page.getByRole('button', { name: 'Forgot password' }).click();
  await page.getByLabel('E-mail').fill('owner@example.com');
  await page.getByRole('button', { name: 'Send the code' }).click();
  await expect(page.getByText('A code was sent to owner@example.com')).toBeVisible();
  await page.getByLabel('Code from the e-mail').fill('999999');
  await page.getByLabel('New password').fill('Another-made-up-1');
  await page.getByLabel('The same password again').fill('Another-made-up-1');
  await page.getByRole('button', { name: 'Save the new password' }).click();
  await expect(page.getByText('This code is wrong.')).toBeVisible();
  await page.getByLabel('Code from the e-mail').fill('111222');
  await page.getByRole('button', { name: 'Save the new password' }).click();
  await expect(page.getByText('The new password is saved. Sign in with it.')).toBeVisible();

  await send();
  await expect(page.getByRole('heading', { name: 'Choose your own password' })).toBeVisible();
  await page.getByLabel('New password').fill('My-own-made-up-1');
  await page.getByLabel('The same password again').fill('My-own-made-up-1');
  await page.getByRole('button', { name: 'Save and go on' }).click();
  await expect(page.getByRole('heading', { name: 'Set up the authenticator app' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Code for the authenticator app' })).toBeVisible();
  await expect(page.getByLabel('Key for the authenticator app', { exact: true })).toHaveText('MADEUPSECRETMADEUPSECRET');
  await page.getByLabel('Code from the app').fill('000000');
  await page.getByRole('button', { name: 'Go on' }).click();
  await expect(page.getByText('This code is wrong. Wait for the next one and try again.')).toBeVisible();
  await page.getByLabel('Code from the app').fill('123456');
  await page.route((u) => u.pathname === '/api/settings', (r) => r.fulfill({ status: 503, json: {} }));
  await page.getByRole('button', { name: 'Go on' }).click();
  // Signed in. The local program doesn't know this made-up sign-in, so the archive itself is not reached.
  await expect(page.getByText('The archive is busy right now. Try again in a minute.')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await send();
  await expect(page.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
  expect(errors).toEqual([]);
});
