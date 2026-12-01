/**
 * dsh-host-klein — Klein workflow runtime as a dsh plugin.
 * Site-pack model: vendors ship a directory (site.json + bundles + adapter.js);
 * end users drop it under sites/ and use their own browser via the Chrome
 * extension. No source code, no node_modules, no port config on the user side.
 *
 * Three chat tools: workflow_list / workflow_start / workflow_status.
 * workflow_start forks runtime/bridge.mjs (upstream, zero modification)
 * with the bundle's own targetUrl; the extension pairs against exactly that URL.
 *
 * @module dsh-host-klein
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire as __moduleRequire } from 'node:module'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolvePath(PLUGIN_ROOT, '..', '..')
const ENGINE_DIR = REPO_ROOT
const SITES_DIR = join(PLUGIN_ROOT, 'sites')

const PANEL_NOTE =
  '工作流启动时全自动：弹出带扩展的浏览器、登录目标站点、面板停靠到 Chrome 右侧、自动开始执行。用户什么都不用点——AI 缺业务值时会自动停下并把网页交给用户，用户直接在网页里填好，点面板上的「交还继续」即可。不要让用户手动开浏览器、输配对码或点开始。'

export const name = 'klein'

export const inject = ['tools']

export const Config = z.object({
  dshPort: z.number().default(3080).description('dsh Web 服务端口的兜底值；插件优先读 webServer 实际监听的端口，通常不用配'),
  site: z.string().description('启用 sites/ 下的哪个 site-pack 目录（必填，模板见 sites.example/）'),
  engineDir: z.string().default('').description('Klein 引擎目录（留空 = 同仓库根目录）'),
  bridgePort: z.number().default(4319).description('bridge WebSocket 起始端口（每个会话自动分配一个空闲端口）'),
  autoLaunch: z.boolean().default(true).description('自动弹出带扩展的浏览器、登录、配对（false = 用户手动）'),
  autoSeed: z.boolean().default(true).description('自动补齐演示数据（插件启动时 + 每次启动工作流前）'),
  cdpPort: z.number().default(9333).description('浏览器 CDP 起始端口（每个会话自动分配一个空闲端口）'),
  idleTimeoutMs: z.number().default(10 * 60 * 1000).description('会话空闲多久自动收尾（毫秒；COMPLETED/WAITING_USER 无交互计时）'),
  chromePath: z.string().default('').description('浏览器可执行文件（留空 = Playwright Chromium；Google Chrome 137+ 忽略 --load-extension）'),
})

export function apply(ctx, config) {
  const dataDir = join(PLUGIN_ROOT, '.local')
  if (!config.site) throw new Error('klein: 配置缺少 site（plugins/dsh/sites/ 下的 site-pack 目录名，模板见 sites.example/）')
  const engineDir = config.engineDir ? resolvePath(config.engineDir) : ENGINE_DIR
  const log = ctx.logger ?? console
  // One runtime per dsh session. sessionKey = exec.agent.session.id. Each
  // session owns its own browser (own profile + CDP port) and bridge (own
  // WebSocket port); nothing is shared, so closing one never touches another.
  const sessions = new Map()
  // Where the running dsh instance really listens; filled in once the optional
  // webServer service is available (see the panel routes below).
  let pluginOriginActual = ''
  const pluginOrigin = () => pluginOriginActual || `http://127.0.0.1:${config.dshPort ?? 3080}`
  const portBase = { cdp: config.cdpPort ?? 9333, bridge: config.bridgePort ?? 4319 }
  const usedPorts = new Set()
  function allocPort(kind) {
    let p = portBase[kind]
    while (usedPorts.has(kind + p)) p++
    usedPorts.add(kind + p)
    return p
  }
  function getSession(key) {
    if (!sessions.has(key)) sessions.set(key, { key, runtime: null, browser: null, busy: null, lastTouch: Date.now(), idleTimer: null, launchError: null })
    return sessions.get(key)
  }
  function touch(s) { s.lastTouch = Date.now() }
  function freeSession(s) {
    if (s.idleTimer) { clearInterval(s.idleTimer); s.idleTimer = null }
    if (s.browser?.cdpPort) usedPorts.delete('cdp' + s.browser.cdpPort)
    if (s.runtime?.bridgePort) usedPorts.delete('bridge' + s.runtime.bridgePort)
    sessions.delete(s.key)
  }
  // Idle watchdog: a visitor may just walk away (browser left open, session
  // left mid-gate). After idleTimeoutMs with no state change, tear the
  // session down. Activity = state change on the bridge, or a workflow_start.
  function armIdleWatch(s) {
    if (s.idleTimer) clearInterval(s.idleTimer)
    let lastSig = ''
    s.idleTimer = setInterval(async () => {
      if (!s.runtime) { if (s.idleTimer) { clearInterval(s.idleTimer); s.idleTimer = null } return }
      let sig = ''
      try { const st = await fetch('http://127.0.0.1:' + s.runtime.bridgePort + '/api/state', { signal: AbortSignal.timeout(1500) }).then(r => r.json()); sig = (st.state_version ?? 0) + ':' + st.state } catch { sig = 'down' }
      if (sig !== lastSig) { lastSig = sig; touch(s); return }
      if (Date.now() - s.lastTouch > (config.idleTimeoutMs ?? 600000)) {
        log.info('klein[' + s.key.slice(0, 8) + ']: idle timeout, tearing down')
        await teardownSession(s, 'idle')
      }
    }, 30000)
    s.idleTimer.unref?.()
  }

  const siteDir = join(SITES_DIR, config.site)
  const siteJson = readSiteJson(siteDir)
  // The mount row's targetUrl overrides site.json's: the same site-pack can be
  // served from a different port without editing
  // the pack. Strip a trailing slash so new URL('/x', base) behaves.
  const siteTargetUrl = String(config.targetUrl || siteJson.targetUrl || '').replace(/\/+$/, '')
  // Credentials: a role's email/password may be given inline (demo, private
  // machine) or by reference to an environment variable:
  //   "employee": { "email": "a@b.c", "passwordEnv": "KLEIN_EMPLOYEE_PASSWORD" }
  //   "admin":    { "emailEnv": "KLEIN_ADMIN_EMAIL", "passwordEnv": "KLEIN_ADMIN_PASSWORD" }
  // Resolve the references once so nothing downstream has to know. A missing
  // variable fails loud at load — a workflow that silently cannot log in is
  // worse than a startup error.
  for (const [role, acct] of Object.entries(siteJson.accounts ?? {})) {
    for (const k of ['email', 'password']) {
      const ref = acct[`${k}Env`]
      if (!ref) continue
      const v = process.env[ref]
      if (!v) throw new Error(`klein: site.json accounts.${role}.${k}Env=${ref} 但环境变量 ${ref} 未设置`)
      acct[k] = v
    }
  }
  if (!siteTargetUrl) throw new Error(`klein: site.json 缺少 targetUrl（${siteDir}）`)

  function readSiteJson(dir) {
    const file = join(dir, 'site.json')
    if (!existsSync(file)) {
      const avail = readdirSyncSafe(SITES_DIR).join(', ') || '（空）'
      throw new Error(`klein: site-pack 不存在或缺少 site.json：${file}（sites/ 下现有：${avail}）`)
    }
    try { return JSON.parse(readFileSync(file, 'utf8')) }
    catch (e) { throw new Error(`klein: site.json 解析失败: ${String(e)}`) }
  }
  function readdirSyncSafe(dir) { try { return readdirSync(dir) } catch { return [] } }

  // ------------------------------------------------------- demo data (auto)
  // The demo site's seed data does not satisfy the workflows' preconditions
  // (assets ship `assigned`, claims land on `pending_manager`, no return
  // tickets). Top them up automatically — at plugin load, and again right
  // before each start so back-to-back demos never run dry. Idempotent and
  // cheap when nothing is missing (a handful of GETs).
  let seedInFlight = null, lastSeedAt = 0
  async function ensureDemoData(reason) {
    if (config.autoSeed === false) return
    if (seedInFlight) return seedInFlight
    if (Date.now() - lastSeedAt < 15000) return
    seedInFlight = (async () => {
      try {
        // Site-specific by design: what "demo data" means depends entirely on the
        // system. The site-pack ships its own seed script (site.json.seedScript,
        // default ./seed-demo.mjs) exporting seedDemo({ base, accounts, log }).
        const seedScript = join(siteDir, siteJson.seedScript ?? 'seed-demo.mjs')
        if (!existsSync(seedScript)) { lastSeedAt = Date.now(); return null }
        const { seedDemo } = await import(pathToFileURL(seedScript).href)
        const r = await seedDemo({ base: siteTargetUrl, accounts: siteJson.accounts, log: m => log.info('klein-seed[' + reason + ']: ' + m) })
        lastSeedAt = Date.now()
        const bad = Object.entries(r.ok).filter(([, v]) => !v).map(([k]) => k)
        if (bad.length) log.warn(`klein-seed: 演示数据仍缺: ${bad.join(', ')}`)
        else log.info(`klein-seed[${reason}]: 演示数据就绪`)
        return r
      } catch (e) {
        log.warn(`klein-seed[${reason}]: ${String(e.message ?? e).slice(0, 160)}`)
        return null
      } finally { seedInFlight = null }
    })()
    return seedInFlight
  }

  function scanBundles() {
    const out = []
    for (const file of readdirSyncSafe(siteDir)) {
      if (!file.endsWith('.content.json')) continue
      try {
        const c = JSON.parse(readFileSync(join(siteDir, file), 'utf8'))
        out.push({
          id: c.plan.id,
          description: c.plan.description ?? '',
          file: file.replace(/\.content\.json$/, '.bundle.json'),
          content: c
        })
      } catch (e) { log.warn(`klein: bad bundle ${file}: ${String(e)}`) }
    }
    return out
  }

  /** bridge.mjs pairs against exactly targetUrl: derive it from the bundle's first
   *  form page, resolving {placeholders} from the run's input. */
  function bundleTargetUrl(content, input = {}) {
    const nodes = content?.bindings?.nodes ?? {}
    for (const node of Object.values(nodes)) {
      if (node?.page?.path) {
        const path = node.page.path.replace(/\{([^}]+)\}/g, (_, k) => encodeURIComponent(input[k] ?? ''))
        return new URL(path, siteTargetUrl).toString()
      }
    }
    return new URL(siteTargetUrl).toString()
  }

  /** Evaluate one autoPick rule against the live site.
   *  rule: { get, as, filter?, sortBy?, take?, value }  — GET `get` as role `as`,
   *        keep items whose every `filter` key matches, sort by `sortBy` (asc),
   *        take the `take`-th (default first), return its `value` field.
   *  Strings may reference the plan: "{plan.id}" → workflow id. */
  async function autopickOne(rule, plan) {
    try {
      const interp = s => typeof s === 'string' ? s.replace('{plan.id}', plan?.id ?? '') : s
      const acct = siteJson.accounts?.[rule.as]
      const tok = acct ? await siteLogin(acct) : null
      if (!tok) return undefined
      const res = await siteGet(interp(rule.get), tok)
      const items = Array.isArray(res) ? res : (res?.items ?? res?.data ?? [])
      const filter = rule.filter ?? {}
      // filter values are exact matches; { contains: 'x' } matches a substring.
      // `contains` lets a site-pack tag records it created (e.g. the lifecycle
      // demo's repair ticket for one specific machine) and have autoPick find
      // exactly those, regardless of what else is on the desk.
      const matches = (it, v) => typeof v === 'object' && v && 'contains' in v
        ? String(it ?? '').includes(v.contains)
        : it === v
      let hits = items.filter(it => Object.entries(filter).every(([k, v]) => matches(it?.[k], v)))
      if (rule.sortBy) {
        const dir = rule.order === 'desc' ? -1 : 1
        hits = [...hits].sort((a, b) => dir * String(a?.[rule.sortBy] ?? '').localeCompare(String(b?.[rule.sortBy] ?? '')))
      }
      const pick = hits[rule.take ?? 0]
      const v = pick?.[rule.value ?? 'id']
      return v
    } catch { return undefined }
  }

  /** Log in to the target site as an account from site.json; returns a bearer token. */
  async function siteLogin(acct) {
    const r = await fetch(new URL(siteJson.loginPath ?? '/api/auth/login', siteTargetUrl), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: acct.email, password: acct.password }), signal: AbortSignal.timeout(5000) })
    const j = await r.json().catch(() => ({}))
    return j.token ?? null
  }
  async function siteGet(path, token) {
    const r = await fetch(new URL(path, siteTargetUrl), { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) })
    return await r.json()
  }

  // ------------------------------------------------------------- browser
  const CHROME_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ]
  let playwright = null
  function loadPlaywright() {
    if (playwright) return playwright
    const req = __moduleRequire(join(engineDir, 'package.json'))
    playwright = req('playwright')
    return playwright
  }
  const EXT_DIR = join(PLUGIN_ROOT, 'extension', 'chrome')

  /** Launch a headed Chromium with the extension, log in, land on targetUrl,
   *  open the extension's side panel as a tab, and pair it with the bridge —
   *  all without the user touching anything. Returns { proc, context, page, panel }. */
  async function launchBrowserAndLogin(s, targetUrl, role, input) {
    const pw = loadPlaywright()
    const acct = (siteJson.accounts ?? {})[role] ?? Object.values(siteJson.accounts ?? {})[0]
    const profile = join(dataDir, 'browser-profiles', s.key.replace(/[^a-zA-Z0-9_-]/g, '_'))
    const dbgPort = allocPort('cdp')
    // Real Google Chrome so the side panel has a real dock. Chrome 137+ ignores
    // --load-extension, so the extension is loaded after launch through the
    // browser-level CDP method Extensions.loadUnpacked (needs the flag below).
    // Fall back to Playwright Chromium if Chrome is not installed (panel then
    // stays as a tab — Playwright's build has no side-panel chrome).
    const chromeExe = config.chromePath || CHROME_CANDIDATES.find(p => existsSync(p))
    const exe = chromeExe || pw.chromium.executablePath()
    const args = [
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble',
      '--start-maximized',
      '--enable-unsafe-extension-debugging',
      'about:blank'
    ]
    const proc = spawn(exe, args, { stdio: 'ignore', detached: false })
    // The visitor may close the window at any time: treat that as session end
    // for the runtime side (the bridge cannot drive a dead tab).
    // The debug port belongs to this process: it is free again once the process
    // is really gone, not when the session record drops it.
    proc.on('exit', code => { usedPorts.delete('cdp' + dbgPort); log.info('klein[' + s.key.slice(0, 8) + ']: browser exited (' + code + ')'); if (s.browser?.proc === proc) { s.browser = null; void stopRuntime(s) } })
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      try { if ((await fetch(`http://127.0.0.1:${dbgPort}/json/version`)).ok) break } catch {}
      await new Promise(d => setTimeout(d, 300))
    }
    const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${dbgPort}`)
    const context = browser.contexts()[0]
    // Load our extension. loadUnpacked is browser-level and returns the id.
    let extId = null
    try {
      const cdp = await browser.newBrowserCDPSession()
      const r = await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR })
      extId = r.id
      log.info(`klein-browser: extension loaded via CDP (${extId})`)
    } catch (e) {
      log.warn(`klein-browser: Extensions.loadUnpacked failed (${String(e).slice(0, 120)}); falling back to --load-extension detection`)
      const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()
      const ids = [...new Set(targets.map(t => (t.url.match(/^chrome-extension:\/\/([a-p]{32})/) || [])[1]).filter(Boolean))]
      for (const id of ids) {
        const probe = await context.newPage()
        const ok = await probe.goto(`chrome-extension://${id}/sidepanel.html`).then(() => true).catch(() => false)
        await probe.close()
        if (ok) { extId = id; break }
      }
    }
    if (!extId) throw new Error('klein: extension did not load')
    // Login: call the site's own API from inside the page so the token lands in
    // the right origin's localStorage — identical to a human logging in.
    const page = await context.newPage()
    await page.goto(new URL(siteJson.loginPage ?? '/login.html', siteTargetUrl).toString(), { waitUntil: 'domcontentloaded' })
    const auth = await page.evaluate(async ({ a, path }) => {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) })
      return await r.json()
    }, { a: acct, path: siteJson.loginPath ?? '/api/auth/login' })
    if (!auth?.token) throw new Error(`klein: login failed for ${role}: ${JSON.stringify(auth).slice(0, 120)}`)
    await page.evaluate((s) => { localStorage.setItem(s.tokenKey, s.token); localStorage.setItem(s.userKey, JSON.stringify(s.user)) }, { ...auth, tokenKey: siteJson.tokenKey ?? 'authToken', userKey: siteJson.userKey ?? 'user' })
    log.info(`klein-browser: logged in as ${auth.user?.name} (${auth.user?.role})`)
    // Land on the workflow's target page. The site may rewrite the URL on load
    // (e.g. append ?tab=home); bridge.mjs pairs against the SETTLED url, so
    // report it back and start the bridge with exactly that.
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(800)
    const settledUrl = page.url()
    await page.bringToFront()
    // Drop the initial about:blank so the user sees only the site tab.
    for (const p of context.pages()) if (p.url() === 'about:blank') await p.close().catch(() => {})
    return { proc, browser, context, page, extId, settledUrl, cdpPort: dbgPort }
  }

  /** Dock the panel beside the site and have it pair + start by itself.
   *  No panel tab is ever visible: pairing instructions go through the
   *  extension's session storage, and a hidden trigger page (dock.html, opened
   *  as a tab that closes itself) is what calls chrome.sidePanel.open() — the
   *  API needs an extension page with a user gesture, which a CDP click on
   *  the trigger's button satisfies. The user just sees the panel appear. */
  /** Dock the Klein panel in Chrome's native side panel, beside the site, and
   *  have it pair + start by itself. Nothing else is ever opened: pairing
   *  instructions go through the extension's session storage, and the hidden
   *  dock.html trigger (the ACTIVE tab for a moment) is what calls
   *  chrome.sidePanel.open(). On Chrome 157 that call also spawns a stray
   *  sidepanel.html tab from the caller's tab; background.js closes it on
   *  creation, so the visitor only sees the panel appear. */
  async function pairPanel(s, b, pairingToken, input) {
    const endpoint = 'ws://127.0.0.1:' + s.runtime.bridgePort
    const trigger = await b.context.newPage()
    await trigger.goto('chrome-extension://' + b.extId + '/dock.html')
    await trigger.waitForFunction(() => document.documentElement.dataset.ready === 'true', null, { timeout: 10000 }).catch(() => {})
    // Docking needs the trigger to be the ACTIVE tab; bringToFront after goto so
    // the page exists, and do not fail pairing if Chrome refuses the focus.
    await trigger.bringToFront().catch(() => {})
    await trigger.evaluate(async (ap) => { await chrome.storage.session.set({ autoPair: ap, dockOutcome: null }) },
      { token: pairingToken, endpoint, autoStart: true, input: input ?? {}, consumed: false, pluginOrigin: pluginOrigin(), session: s.key })
    await trigger.locator('#go').click({ timeout: 5000, force: true })
    let outcome = 'unknown'
    try {
      await trigger.waitForFunction(() => document.documentElement.dataset.docked, null, { timeout: 5000 })
      outcome = await trigger.evaluate(() => document.documentElement.dataset.docked)
    } catch { outcome = 'unknown' }
    await trigger.waitForEvent('close', { timeout: 8000 }).catch(() => { trigger.close().catch(() => {}) })
    // Wait for the docked panel to pair and start the run. The docked panel
    // is not a tab, so read progress from the engine via the bridge.
    const deadline = Date.now() + 45000
    let st = ''
    while (Date.now() < deadline) {
      try {
        const r = await fetch('http://127.0.0.1:' + s.runtime.bridgePort + '/api/state', { signal: AbortSignal.timeout(1500) })
        const j = await r.json()
        st = j.state ?? ''
        if (st && st !== 'PREFLIGHT') break
      } catch { /* not up yet */ }
      await new Promise(d => setTimeout(d, 500))
    }
    log.info('klein[' + s.key.slice(0, 8) + ']: panel docked (' + outcome + '), run state=' + (st || 'PREFLIGHT'))
    // Focus is cosmetic; a page closed mid-pairing must not fail the launch.
    await b.page.bringToFront().catch(() => {})
    b.panel = null
  }

  // ------------------------------------------------------------- bridge
  function stopRuntime(s) {
    const rt = s.runtime
    s.runtime = null
    if (!rt) return Promise.resolve()
    return new Promise(done => {
      const t = setTimeout(() => { try { rt.child.kill('SIGKILL') } catch {} }, 4000)
      rt.child.once('exit', () => { clearTimeout(t); usedPorts.delete('bridge' + rt.bridgePort); done() })
      try { rt.child.kill('SIGTERM') } catch {}
    })
  }

  function stopBrowser(s) {
    const b = s.browser
    s.browser = null
    if (!b) return
    try { b.context?.close()?.catch?.(() => {}) } catch {}
    try { b.proc?.kill() } catch {}
  }

  async function startRuntime(s, bundle, input) {
    await stopRuntime(s)
    touch(s)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const evidenceDir = join(dataDir, 'evidence', s.key.replace(/[^a-zA-Z0-9_-]/g, '_'), `${bundle.id}-${stamp}`)
    await mkdir(evidenceDir, { recursive: true })
    const bundlePath = join(siteDir, bundle.file)
    if (!existsSync(bundlePath)) throw new Error(`klein: bundle missing: ${bundlePath}`)
    if (!existsSync(join(engineDir, 'node_modules'))) throw new Error('klein: Klein engine deps not installed')
    // Fail fast with a readable message when required business params are missing,
    // instead of letting the engine die later with MISSING_TOOL_ARGUMENT.
    const schema = bundle.content?.plan?.input_schema ?? {}
    const plan = bundle.content?.plan ?? {}
    const role = bundle.content?.role ?? siteJson.defaultRole ?? Object.keys(siteJson.accounts ?? {})[0]
    input = { ...(input ?? {}) }
    // Auto-complete ids the user left out, so the chat never has to ask.
    // Rules live in site.json (autoPick) and may be overridden per bundle via
    // content.autopick — e.g. the admin repair workflow wants repair/pending_it
    // while approve wants claim/pending_it. See sites.example/_template/site.json.
    const autoPick = { ...(siteJson.autoPick ?? {}), ...(bundle.content?.autopick ?? {}) }
    for (const [field, rule] of Object.entries(autoPick)) {
      if (input[field] !== undefined && input[field] !== '') continue
      if (!schema.properties?.[field]) continue
      const picked = await autopickOne(rule, plan)
      if (picked !== undefined && picked !== null) { input[field] = picked; log.info('klein: auto ' + field + '=' + picked) }
    }
    // Fixed defaults come from the site-pack (site.json `defaults`, overridable
    // per bundle via content.defaults) and only apply to fields the schema
    // declares. Free-text fields are never defaulted: the workflow stops at them.
    const defaults = { ...(siteJson.defaults ?? {}), ...(bundle.content?.defaults ?? {}) }
    for (const [field, value] of Object.entries(defaults)) {
      if (!schema.properties?.[field]) continue
      if (input[field] === undefined || input[field] === '') { input[field] = value; log.info('klein: default ' + field + '=' + JSON.stringify(value)) }
    }
    // Free-text fields are matched by substring, so "cancel_reason" and "it_note"
    // are covered by "reason" and "note".
    const freeText = siteJson.freeTextFields ?? ['reason', 'note', 'notes', 'description', 'comment', 'remarks', 'message']
    const isFreeText = k => freeText.some(f => k.toLowerCase().includes(String(f).toLowerCase()))
    const required = Object.keys(schema.properties ?? {}).filter(k => !isFreeText(k))
    const missingParams = required.filter(k => input?.[k] === undefined || input?.[k] === '' || input?.[k] === null)
    if (missingParams.length) {
      const wanted = Object.fromEntries(missingParams.map(k => [k, schema.properties[k]?.description ?? k]))
      const e = new Error('MISSING_TOOL_ARGUMENT: ' + missingParams.join(', ') + '。workflow_start 的 input 需要包含 ' + JSON.stringify(wanted) + '；用户话里给出的业务标识要原样放进 input。')
      // An auto-pick field stays missing when nothing on the site qualifies; the
      // site-pack's seed script may create demo data before the next attempt.
      e.hint = missingParams.some(k => autoPick[k]) ? '站点上没有符合自动挑选条件的记录。站点包的 seed 脚本会在下次启动前补齐演示数据，可以再试一次；或在话里直接给出要用的编号'
                  : '把用户话里的业务参数放进 input 对应字段后重新调用 workflow_start'
      throw e
    }
    const wantedUrl = bundleTargetUrl(bundle.content, input)

    // Order matters: bridge.mjs rejects a pairing whose tab.url differs from
    // its targetUrl by a single character, and the site rewrites the URL on
    // load (e.g. appends ?tab=home). So open the browser FIRST, read the
    // settled URL, THEN start the bridge against exactly that.
    let browser = null, targetUrl = wantedUrl
    if (config.autoLaunch !== false) {
      try {
        await stopBrowser(s)
        browser = await launchBrowserAndLogin(s, wantedUrl, role, input)
        targetUrl = browser.settledUrl
        s.browser = browser
      } catch (e) {
        log.warn(`klein-browser: auto-launch failed, falling back to manual: ${String(e).slice(0, 200)}`)
        await stopBrowser()
        browser = null
        s.launchError = String(e.message ?? e)
      }
    }

    // bridge-runner wraps upstream startEdgeBridge so initialInput reaches the
    // side panel (the CLI entrypoint has no flag for it, and the panel's Start
    // button posts the panel's own input box).
    const bridgePort = allocPort('bridge')
    const proc = spawn(process.execPath, [
      join(PLUGIN_ROOT, 'bridge-runner.mjs'),
      engineDir, bundlePath, targetUrl, String(bridgePort), JSON.stringify(input ?? {}), evidenceDir
    ], { cwd: engineDir, execArgv: [], env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })

    let pairingToken = '', lastError = ''
    proc.stdout.on('data', chunk => {
      String(chunk).trimEnd().split('\n').forEach(line => {
        log.info(`klein-bridge: ${line}`)
        const m = line.match(/Pairing code: ([a-f0-9]+)/)
        if (m) pairingToken = m[1]
      })
    })
    proc.stderr.on('data', chunk => {
      const t = String(chunk).trimEnd()
      lastError = t.split('\n').slice(-2).join(' | ')
      t.split('\n').forEach(l => log.warn(`klein-bridge: ${l}`))
    })
    s.runtime = { child: proc, bundleId: bundle.id, pairingToken: '', bridgePort: String(bridgePort), targetUrl, input, state: 'WAITING_EXTENSION', launchError: s.launchError, evidenceDir }
    proc.on('exit', code => {
      if (s.runtime?.child === proc) { log.info('klein[' + s.key.slice(0, 8) + ']: bridge exited (' + code + ')'); s.runtime = null }
    })

    const deadline = Date.now() + 15000
    while (!pairingToken && Date.now() < deadline) await new Promise(d => setTimeout(d, 200))
    if (!pairingToken) { await stopRuntime(s); throw new Error(`klein: bridge failed${lastError ? ': ' + lastError : ''}`) }
    s.runtime.pairingToken = pairingToken
    log.info(`klein-bridge: token=${pairingToken.slice(0, 8)}... target=${targetUrl}`)

    if (browser) {
      try {
        await pairPanel(s, browser, pairingToken, input)
        if (s.runtime) s.runtime.connected = true
      } catch (e) {
        log.warn(`klein-browser: pairing failed: ${String(e).slice(0, 200)}`)
        // The bridge may have exited during pairing (s.runtime cleared by its
        // exit handler) — record on the session either way.
        s.launchError = String(e.message ?? e)
        if (s.runtime) s.runtime.launchError = s.launchError
        // Keep the browser: the site is open and the panel may still be
        // pairing. Tearing it down would throw away a usable session.
      }
    }
    armIdleWatch(s)
    // The bridge may have exited while the panel was pairing (its exit handler
    // clears s.runtime). Never return null: the caller reads .launchError/.input.
    if (!s.runtime) {
      const err = s.launchError || lastError || 'bridge exited during startup'
      return { child: null, bundleId: bundle.id, pairingToken, bridgePort: String(bridgePort), targetUrl, input, state: 'EXITED', launchError: err }
    }
    return s.runtime
  }

  /** The engine's HTTP origin. The bridge does not proxy /api/state: it only
   *  relays actions over its WebSocket. When the extension says hello it writes
   *  the engine's origin into session.json under <evidenceDir>/session-<n>/,
   *  so read it from there (cached per run; the engine does not move). */
  async function engineOrigin(s) {
    if (s.engineOrigin) return s.engineOrigin
    if (!s.runtime?.evidenceDir) return null
    try {
      const dirs = (await readdir(s.runtime.evidenceDir)).filter(d => d.startsWith('session-')).sort()
      for (const d of dirs.reverse()) {
        try {
          const j = JSON.parse(await readFile(join(s.runtime.evidenceDir, d, 'session.json'), 'utf8'))
          if (j?.runtime?.origin) { s.engineOrigin = j.runtime.origin; return s.engineOrigin }
        } catch { /* not written yet */ }
      }
    } catch { /* evidence dir gone */ }
    return null
  }

  async function teardownSession(s, reason) {
    // Snapshot the engine's last word before killing it, so the chat tool can
    // still answer "did it finish?" after the user closed the browser/panel.
    if (s.runtime) s.lastBundleId = s.runtime.bundleId
    if (s.runtime?.pairingToken && !s.finalState) {
      try {
        const origin = await engineOrigin(s)
        const r = await fetch(`${origin ?? 'http://127.0.0.1:' + s.runtime.bridgePort}/api/state`, { headers: { 'X-Demo-Host': '1' }, signal: AbortSignal.timeout(1500) })
        const live = await r.json()
        if (live?.state) s.finalState = { state: live.state, outputs: live.outputs, error: live.error, endedAt: Date.now(), reason }
      } catch { /* bridge already gone */ }
    }
    if (!s.finalState && s.runtime) s.finalState = { state: 'ABORTED', endedAt: Date.now(), reason }
    s.endedReason = reason
    // Both ports go back to the pool when their processes are really gone: the
    // bridge port in stopRuntime (it waits for the exit), the debug port in the
    // browser's own exit handler. Reading them off the records below found them
    // already cleared, so every run in this process took a fresh pair.
    await stopRuntime(s)
    stopBrowser(s)
    // Keep the session record (chat can still read finalState) but drop its ports.
    if (s.idleTimer) { clearInterval(s.idleTimer); s.idleTimer = null }
    if (reason) log.info('klein[' + s.key.slice(0, 8) + ']: torn down (' + reason + ') → ' + (s.finalState?.state ?? '?'))
  }

  /** Live state for a session: asks the bridge what the engine is doing, so the
   *  chat tool (and /klein/info) report WAITING_USER / COMPLETED / RECOVERY as
   *  they happen — not the launcher's last word. */
  async function runtimeState(s) {
    if (!s?.runtime) {
      if (s?.finalState) {
        const f = s.finalState
        return { state: f.state, ended: true, endedReason: f.reason, bundleId: s.lastBundleId ?? null, session: s.key, outputs: f.outputs, error: f.error,
          note: f.state === 'COMPLETED' ? '✅ 流程已完成（已结束）。' : f.state === 'ABORTED' ? '运行已结束。' : `运行已结束，最后状态：${f.state}${f.error ? '（' + f.error + '）' : ''}。` }
      }
      return { state: 'IDLE', note: '当前没有运行中的工作流。' }
    }
    const rt = s.runtime
    s.lastBundleId = rt.bundleId
    const base = { bundleId: rt.bundleId, bridgePort: rt.bridgePort, cdpPort: s.browser?.cdpPort ?? null, session: s.key, targetUrl: rt.targetUrl }
    if (rt.launchError && !s.browser) {
      return { ...base, state: 'WAITING_EXTENSION', pairingToken: rt.pairingToken,
        note: `自动启动浏览器失败（${rt.launchError}）。请手动在 Chrome 打开 ${rt.targetUrl} 并登录，侧栏面板输入配对码连接。` }
    }
    if (!rt.pairingToken) return { ...base, state: 'STARTING', note: '正在启动…' }
    // Ask the engine.
    let live = null
    try {
      const origin = await engineOrigin(s)
      const r = await fetch(`${origin ?? 'http://127.0.0.1:' + rt.bridgePort}/api/state`, { signal: AbortSignal.timeout(1500) })
      live = await r.json()
    } catch { live = null }
    if (!live || !live.state) {
      // bridge.mjs answers EVERY path with its health body until an extension
      // has said hello (no engine yet). That is "waiting for the panel", not
      // a dead bridge — unless the browser is gone too.
      if (live?.service && !live.state) {
        return { ...base, state: s.browser ? 'CONNECTED' : 'WAITING_EXTENSION', pairingToken: rt.pairingToken,
          note: s.browser ? '浏览器已打开，侧栏面板正在连接…' : `在 Chrome 打开 ${rt.targetUrl} 并登录，侧栏面板输入配对码连接。` }
      }
      // Bridge gone while the browser record lives = inconsistent (bridge
      // crashed/killed). Reap on read so the chat never reports a phantom
      // CONNECTED for a dead engine.
      if (s.browser && !rt.launchError) {
        log.warn('klein[' + s.key.slice(0, 8) + ']: bridge unreachable on status read; reaping')
        void teardownSession(s, 'bridge-lost')
        return { ...base, state: 'ABORTED', ended: true, endedReason: 'bridge-lost', note: '运行已结束（引擎连接丢失）。' }
      }
      return { ...base, state: 'WAITING_EXTENSION', pairingToken: rt.pairingToken,
        note: `在 Chrome 打开 ${rt.targetUrl} 并登录，侧栏面板输入配对码连接。` }
    }
    const node = live.current_node
    const missing = live.handoff?.missing ?? []
    const notes = {
      PREFLIGHT: '已就绪，等待开始执行。',
      RUNNING: `智能体执行中（当前节点：${node ?? '—'}）。`,
      WAITING_USER: `已停在「${node}」等你填写：${missing.join('、') || '请到网页上操作'}。填好后点「交还继续」。`,
      HUMAN_ACTIVE: '你正在操作网页，完成后点「交还继续」。',
      RECONCILING: '正在核对提交结果。',
      COMPLETED: '✅ 流程已完成，结果已通过官方接口回读核验。',
      RECOVERY_REQUIRED: `⚠️ 运行遇到问题（${live.error ?? '未知'}），页面已锁定。请在面板点「结束运行」。`,
    }
    return { ...base, state: live.state, pairingToken: rt.pairingToken, current_node: node, missing,
      outputs: live.outputs, events: (live.events ?? []).slice(-6).map(e => e.type), nodes: live.nodes ?? [], error: live.error ?? null,
      note: notes[live.state] ?? live.state }
  }

  function sessionKeyOf(exec) {
    const id = exec?.agent?.session?.id ?? exec?.agent?.session
    if (id) return String(id)
    return 'anonymous'
  }

  // --------------------------------------------------------------- tools
  const listTool = defineTool({
    name: 'workflow_list',
    description: '列出当前可用的 Klein 工作流（含 examples 示例句、输入 schema）。按用户的说法与每个工作流的 examples 匹配选最像的一个；多个工作流名字相近时先分清业务类型。选到后直接 workflow_start，不要向用户提问：能在站点上查到的标识字段可以省略，插件会自动挑选；用户没说的文案字段（理由、备注等）留空——工作流会在页面上停下来让用户自己填。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => JSON.stringify({
      site: config.site,
      bundles: scanBundles().map(b => ({ id: b.id, description: b.description, role: b.content?.role, examples: b.content?.examples ?? [], input_schema: b.content?.plan?.input_schema ?? { type: 'object', properties: {} } })),
      note: '规则：匹配到工作流就直接 workflow_start，不要追问。能在站点上查到的 input 可以省略。文案字段（理由、备注等）用户没说就留空，工作流会在页面上停下等用户填。'
    })
  })

  const startTool = defineTool({
    name: 'workflow_start',
    description: '启动一个 Klein 工作流——直接调用，不要先向用户提问或确认。全自动：自动弹出带扩展的浏览器、登录目标站点、连接侧栏面板并开始执行；AI 缺业务值时会在真实网页上停下等用户填。input 按 workflow_list 返回的 input_schema 填：用户话里给出的业务参数原样放进 input 对应字段，不要省略——省略必填参数会导致 MISSING_TOOL_ARGUMENT。只有用户明确说「留给我填」的文案类字段（理由、备注等）才不填。能在站点上查到的标识类字段省略时插件会自动挑选，不必追问用户——直接启动。不要让用户手动开浏览器或输配对码。',
    parameters: {
      bundle: { type: 'string', required: true, description: '工作流 id' },
      input: { type: 'object', additionalProperties: true, description: '业务输入（可省略；缺的字段工作流会在页面上停下等人填）' }
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async (args, exec) => {
      const s = getSession(sessionKeyOf(exec))
      touch(s)
      if (s.busy) return JSON.stringify({ error: 'BUSY' })
      // Idempotent: if this bundle is already running with a connected browser,
      // do not tear it down and relaunch (the model sometimes retries).
      if (s.runtime?.bundleId === args.bundle && s.browser && s.runtime.pairingToken) {
        return JSON.stringify({ run: 'already-running', workflow_id: args.bundle, state: s.runtime.connected ? 'CONNECTED' : 'WAITING_EXTENSION', note: '这个工作流已经在运行，浏览器已打开。请直接看弹出的 Chrome 窗口和右侧面板，不要重复启动。' })
      }
      const run = async () => {
        await ensureDemoData('start')
        const bundle = scanBundles().find(b => b.id === args.bundle)
        if (!bundle) throw new Error(`unknown bundle: ${args.bundle}`)
        const rt = await startRuntime(s, bundle, args.input ?? {})
        const auto = !!s.browser
        return {
          run: 'started', workflow_id: bundle.id,
          state: auto ? 'CONNECTED' : 'WAITING_EXTENSION',
          auto_launched: auto,
          ...(rt.launchError ? { auto_launch_error: rt.launchError } : {}),
          target_url: rt.targetUrl,
          resolved_input: rt.input,
          note: auto
            ? '浏览器已自动弹出、登录，Klein 面板已停靠在 Chrome 右侧并自动开始执行，用户无需任何操作。AI 缺业务值时会自动停下交还网页，用户在网页里填好点「交还继续」。'
            : `工作流已启动，但浏览器没能自动打开（${rt.launchError ?? 'autoLaunch 关闭'}）。请用户在 Chrome 打开 ${rt.targetUrl} 并登录，侧栏面板输入配对码 ${rt.pairingToken.slice(0, 12)}… 连接。`
        }
      }
      s.busy = run().then(v => JSON.stringify(v)).catch(e => JSON.stringify({ error: String(e.message ?? e), ...(e.hint ? { hint: e.hint } : {}) })).finally(() => { s.busy = null })
      return await s.busy
    }
  })

  const statusTool = defineTool({
    name: 'workflow_status',
    description: '查询当前工作流的真实状态（实时问引擎）：state 为 PREFLIGHT / RUNNING / WAITING_USER（缺哪些字段）/ HUMAN_ACTIVE / COMPLETED（含回读结果）/ RECOVERY_REQUIRED / ABORTED。用户问「完成了吗」「结果是什么」「工单号」时只调这个工具，它的 outputs 里有回读核验过的工单字段；不要用 web_fetch 去抓页面（需要登录，会挂起）。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async (_args, exec) => JSON.stringify(await runtimeState(getSession(sessionKeyOf(exec))))
  })

  // Seed demo data in the background; never block plugin load.
  setTimeout(() => { void ensureDemoData('load') }, 1500)

  ctx.effect(() => {
    const ds = [ctx.tools.register(listTool), ctx.tools.register(startTool), ctx.tools.register(statusTool)]
    return () => { for (const d of ds) d() }
  })

  // ------------------------------------------------------- panel routes
  ctx.inject(['webServer'], webCtx => {
    // The panel reaches the plugin back through pluginOrigin, so it must be the
    // origin dsh is ACTUALLY listening on. Read it off the webServer instead of
    // trusting config.dshPort: the default (3080) is dsh's own default, and an
    // instance on another port silently sent the panel to a dead host — the
    // adapter never injected and the first page.open timed out. config.dshPort
    // stays only as a fallback for when the port is not known yet.
    const ws = webCtx.webServer
    const actualPort = ws?.port
    if (actualPort) pluginOriginActual = `http://127.0.0.1:${actualPort}`
    webCtx.effect(() => webCtx.on('webserver/request', async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const pathname = url.pathname
      const json = (code, body) => {
        response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
        response.end(JSON.stringify(body))
      }

      if (pathname === '/klein/info' && request.method === 'GET') {
        return json(200, {
          site: config.site,
          siteName: siteJson.name ?? config.site,
          targetUrl: siteTargetUrl,
          runtime: await runtimeState(getSession(url.searchParams.get('session') ?? 'anonymous')),
          sessions: [...sessions.values()].filter(s => s.runtime || s.browser).map(s => ({ session: s.key, cdpPort: s.browser?.cdpPort ?? null, bridgePort: s.runtime?.bridgePort ? Number(s.runtime.bridgePort) : null, bundleId: s.runtime?.bundleId ?? null })),
          bundles: scanBundles().map(b => ({ id: b.id, description: b.description, targetUrl: bundleTargetUrl(b.content) }))
        })
      }

      // Serve the site-pack's adapter.js so the extension can inject it into the
      // page (MAIN world) without shipping it inside the extension bundle.
      if (pathname === '/klein/adapter.js' && request.method === 'GET') {
        const adapterPath = join(siteDir, 'adapter.js')
        if (!existsSync(adapterPath)) return json(404, { error: 'NO_ADAPTER' })
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
        response.end(readFileSync(adapterPath))
        return undefined
      }
      if (pathname === '/klein/adapter-meta' && request.method === 'GET') {
        return json(200, { site: config.site, targetUrl: siteTargetUrl, hasAdapter: existsSync(join(siteDir, 'adapter.js')) })
      }
      // Display labels and the bundle's write tools: both are site-pack facts the
      // panel needs to speak the site's vocabulary. Labels come from site.json
      // `labels` and/or labels.json in the site-pack; nothing is hard-coded.
      if (pathname === '/klein/labels' && request.method === 'GET') {
        let pack = siteJson.labels ?? {}
        const labelsPath = join(siteDir, 'labels.json')
        if (existsSync(labelsPath)) {
          try { pack = { ...pack, ...JSON.parse(readFileSync(labelsPath, 'utf8')) } } catch (e) { log.warn('klein: labels.json 解析失败: ' + String(e)) }
        }
        const bundle = scanBundles().find(b => b.id === url.searchParams.get('bundle'))
        const writeTools = (bundle?.content?.catalog?.tools ?? []).filter(t => t.effect === 'write' || (t.effect !== 'read' && String(t.request?.method ?? 'GET').toUpperCase() !== 'GET')).map(t => t.name)
        return json(200, { ...pack, writeTools })
      }
      // Hard stop: kills the bridge and closes the browser regardless of engine
      // state. The bridge refuses `release` in RECOVERY_REQUIRED (by design, to
      // avoid repeating an unknown write), so the panel's "结束运行" calls this.
      if (pathname === '/klein/abort' && request.method === 'POST') {
        let body = ''; for await (const ch of request) body += ch
        const key = (() => { try { return JSON.parse(body || '{}').session } catch { return null } })() ?? url.searchParams.get('session') ?? 'anonymous'
        await teardownSession(getSession(key), 'user')
        log.info('klein[' + key.slice(0, 8) + ']: aborted by user')
        return json(200, { aborted: true })
      }
      // Panel → chat. The panel is the visitor's hands on the run; the chat is
      // where the model keeps the story straight. Two kinds of turn:
      //   kind=result  the run COMPLETED and the visitor pressed 结束并关闭 —
      //                tell the model what was achieved (read-back fields) so it
      //                can answer "完成了吗" from the outcome, not from memory
      //   kind=ask     the run stopped abnormally and the visitor pressed 让 AI 看看
      //                — hand over the failure and let the model diagnose/act
      // Read the engine BEFORE the panel tears the browser down: the route runs
      // while the bridge is still up.
      if (pathname === '/klein/report' && request.method === 'POST') {
        let body = ''; for await (const ch of request) body += ch
        let parsed = {}; try { parsed = JSON.parse(body || '{}') } catch { parsed = {} }
        const key = String(parsed.session ?? url.searchParams.get('session') ?? 'anonymous')
        const kind = parsed.kind === 'result' ? 'result' : 'ask'
        const s = sessions.get(key)
        if (!s) return json(404, { error: 'no such session' })
        const live = await runtimeState(s)
        if (live.state !== 'COMPLETED' && live.state !== 'RECOVERY_REQUIRED') return json(409, { error: 'run is ' + live.state, state: live.state })
        const agents = ctx.get?.('agents')
        const agent = agents?.get?.(key)
        if (!agent) return json(409, { error: '会话不在线，无法回传', hint: '回到 dsh 聊天窗口再试' })
        // Chinese step names so the model speaks in the visitor's vocabulary.
        // Step names: the bundle's own node titles when it has them, ids otherwise.
        const reported = scanBundles().find(x => x.id === live.bundleId)
        const DIAG = Object.fromEntries((reported?.content?.plan?.nodes ?? []).map(n => [n.id, n.title ?? n.label ?? n.id]))
        // Only write nodes' outputs are outcomes; reads are pre-write snapshots.
        const writeTools = new Set((reported?.content?.catalog?.tools ?? []).filter(t => t.effect === 'write' || (t.effect !== 'read' && String(t.request?.method ?? 'GET').toUpperCase() !== 'GET')).map(t => t.name))
        const mark = { completed: '✓', skipped: '–', failed: '✗' }
        const steps = (live.nodes ?? []).map(n => `${mark[n.status] ?? '○'} ${DIAG[n.id] ?? n.id}`).join(' → ')
        // Only write nodes' outputs are outcomes; reads are pre-write snapshots.
        const writes = (live.nodes ?? []).filter(n => n.status === 'completed' && writeTools.has(n.tool))
        const outcomes = writes.map(n => `- ${DIAG[n.id] ?? n.id}：${JSON.stringify(live.outputs?.[n.id] ?? {}).slice(0, 300)}`).join('\n')
        const text = kind === 'result'
          ? [
            '【Klein 面板】工作流已正常结束，用户已关闭浏览器。以下是这次的结果（均经站点官方接口回读核验）：',
            `工作流：${live.bundleId ?? '(未知)'}`,
            `步骤：${steps || '(无)'}`,
            `写入结果：
${outcomes || '(无写入)'}`,
            '',
            '请用中文、三五句话向用户总结这次完成了什么（关键编号与最终状态），不用再查状态。如果流程里有按条件跳过的步骤，顺带说明原因。',
          ].join('\n')
          : [
            '【Klein 面板】工作流非正常结束，请帮我看看是怎么回事、该怎么办。',
            `工作流：${live.bundleId ?? '(未知)'}`,
            `引擎状态：${live.state}`,
            `停在节点：${live.current_node ?? '(无)'}`,
            `出错的步骤：${live.error ?? '(无错误信息)'}`,
            `还缺的字段：${JSON.stringify(live.missing ?? [])}`,
            `已拿到的结果：${JSON.stringify(live.outputs ?? {}).slice(0, 800)}`,
            `各步骤：${steps || '(无)'}`,
            `最近事件：${(live.events ?? []).join(' | ') || '(无)'}`,
            '',
            '请用 workflow_status 核对现状，用中文告诉我：1) 出了什么事（不要堆技术栈，说业务上的原因）；2) 是站点数据的问题、我的操作问题、还是工作流本身的问题；3) 现在该怎么做。如果能直接重新启动就帮我启动，否则告诉我下一步。',
          ].join('\n')
        const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
        // content is a list of content blocks; the source kind is ours so the
        // chat does not render this as something the visitor typed.
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'klein-panel' } }))
        log.info('klein[' + key.slice(0, 8) + ']: reported ' + kind + ' (' + live.state + ') to the agent')
        return json(200, { reported: kind })
      }

      return next()
    }), 'klein: panel routes')
  })

  // ------------------------------------------------------------- teardown
  try { ctx.on?.('session/disposed', session => { const s = sessions.get(String(session?.id ?? session)); if (s) void teardownSession(s, 'session-disposed') }) } catch { /* event unavailable */ }
  ctx.effect(() => () => { for (const s of [...sessions.values()]) void teardownSession(s, 'plugin-unload') })
}
