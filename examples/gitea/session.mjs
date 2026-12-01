import { readFile } from 'node:fs/promises';
export async function configuration() {
  const file=process.env.GITEA_CREDENTIALS_FILE??'.local/gitea.json';
  const config=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
  if(!config.username||!config.password)throw Error('GITEA_CREDENTIALS_REQUIRED');
  return config;
}
export async function openGitea(page) {
  const c=await configuration();
  await page.goto(c.origin+'/user/login');
  await page.locator('#user_name').fill(c.username);await page.locator('#password').fill(c.password);
  await page.locator('form button.primary').click();await page.waitForURL(u=>!u.pathname.includes('/login'));
  await page.goto(`${c.origin}/${c.owner}/${c.repository}/issues/new`);
  await page.waitForFunction(()=>!!document.querySelector('textarea[name=content]')?._giteaComboMarkdownEditor);
  return c;
}
