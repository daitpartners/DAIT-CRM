import { expect, test } from '@playwright/test';
import { MAYA, signInAs } from './fixtures';

/** Owner request (1 Dec 2026): an Edit button at the end of every row of Leads, Companies and Contacts. */

test('the Leads row Edit button opens the lead with its edit dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await signInAs(page, MAYA);
  await page.goto('/leads');
  const row = page.locator('tbody tr').first();
  const edit = row.getByRole('button', { name: /^Edit LD-/ });
  await edit.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/list-edit-leads.png' });
  await edit.click();
  await expect(page).toHaveURL(/\/leads\/\d+$/);
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.screenshot({ path: 'test-results/list-edit-lead-dialog.png' });
});

test('the Companies row Edit button opens the company with Edit company profile', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await signInAs(page, MAYA);
  await page.goto('/companies');
  const edit = page.locator('tbody tr').first().getByRole('button', { name: /^Edit / });
  await page.screenshot({ path: 'test-results/list-edit-companies.png' });
  await edit.click();
  await expect(page).toHaveURL(/\/companies\/\d+$/);
  await expect(page.getByRole('dialog', { name: 'Edit company profile' })).toBeVisible();
  await page.screenshot({ path: 'test-results/list-edit-company-dialog.png' });
  // Closing it leaves the company page; a reload does not reopen it.
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Edit profile' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the Contacts row Edit button opens Edit contact on the list', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await signInAs(page, MAYA);
  await page.goto('/contacts');
  await page.getByRole('group', { name: 'Contacts view' }).getByRole('button', { name: 'All people' }).click();
  await page.getByRole('searchbox', { name: 'Search contacts' }).fill('okafor');
  const row = page.locator('tbody tr').filter({ hasText: 'Sarah Okafor' });
  await expect(row).toHaveCount(1);
  await page.screenshot({ path: 'test-results/list-edit-contacts.png' });
  await row.getByRole('button', { name: 'Edit Sarah Okafor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit contact' });
  await expect(dialog.getByLabel('First name')).toHaveValue('Sarah');
  await expect(page).toHaveURL(/\/contacts/);
  await page.screenshot({ path: 'test-results/list-edit-contact-dialog.png' });
});
