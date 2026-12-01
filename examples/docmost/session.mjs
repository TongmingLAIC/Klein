import { readFile } from 'node:fs/promises';

export async function openDocmost(page) {
  const secretPath = process.env.DOCMOST_CREDENTIALS_FILE;
  const secret = secretPath ? JSON.parse((await readFile(secretPath, 'utf8')).replace(/^\uFEFF/, '')) : process.env;
  const email = secret.DOCMOST_EMAIL, password = secret.DOCMOST_PASSWORD;
  if (!email || !password) throw Error('DOCMOST_CREDENTIALS_REQUIRED');
  const origin = new URL(process.env.DOCMOST_URL ?? 'http://127.0.0.1:18116').origin;
  await page.goto(origin + '/login');
  await page.locator('input[type=email]').fill(email);
  await page.locator('input[type=password]').fill(password);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 30000 });
  await page.goto(origin + '/settings/spaces');
  await page.getByRole('button', { name: 'Create space', exact: true }).click();
  await page.locator('#name').waitFor();
}
