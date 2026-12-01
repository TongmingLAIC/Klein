// Demo-data seeding for THIS site. The plugin runs it (site.json.seedScript,
// default this file) at plugin load and again right before every
// workflow_start, throttled to 15 s. Must be:
//   - idempotent: only top up what is missing; never touch records it did not create
//   - exported:   `export async function seedDemo({ base, accounts, log })`
//   - honest:     return { ok: { <workflowKey>: boolean } } so the plugin can warn
//   - runnable:   `node sites/<site>/seed-demo.mjs [--base=…]` for a manual check
//
// What "demo data" means is entirely site-specific. For each workflow ask:
// "what must already exist for this workflow to reach its first gate?" and
// make sure of exactly that. Common shapes:
//   - a record in the right state for the workflow's first read
//   - a request waiting on the right desk
//   - an item the demo user owns / is allowed to act on

export async function seedDemo({ base, accounts, log = () => {} } = {}) {
  if (!base) throw new Error('seedDemo: base is required (the site targetUrl)');
  const api = async (path, { method = 'GET', token, body } = {}) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || j.message || r.status), { status: r.status, body: j });
    return j;
  };
  const login = async (a) => (await api('/api/auth/login', { method: 'POST', body: { email: a.email, password: a.password } })).token;
  const USER = await login(accounts.employee);
  const report = [];
  const note = (k, msg) => { report.push(`${k}: ${msg}`); log(`${k}: ${msg}`); };
  const attempt = async (fn) => { try { return await fn(); } catch (e) { return { __err: e.message }; } };

  // Example: the "example" workflow needs one record the user owns.
  let ready = false;
  const mine = await api('/api/items/mine', { token: USER }).catch(() => ({ items: [] }));
  if ((mine.items ?? []).length === 0) {
    const r = await attempt(() => api('/api/items', { method: 'POST', token: USER, body: { name: '[seed] demo item' } }));
    if (!r.__err) note('example', 'created one item');
  }
  ready = ((mine.items ?? []).length > 0);

  return { ok: { example: ready }, report };
}

// CLI entry: node sites/<site>/seed-demo.mjs
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const site = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'site.json'), 'utf8'));
  const base = (process.argv.find(a => a.startsWith('--base='))?.slice(7)) || site.targetUrl;
  console.log(`seeding ${base}`);
  const r = await seedDemo({ base, accounts: site.accounts, log: m => console.log('  ' + m) });
  for (const [k, v] of Object.entries(r.ok)) console.log(`  ${v ? '✅' : '❌'} ${k}`);
  process.exit(Object.values(r.ok).every(Boolean) ? 0 : 1);
}
