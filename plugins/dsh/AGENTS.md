# AGENTS.md — plugins/dsh

For agents and humans editing this directory. Read [README.md](README.md) first for what this is; this file is the operating manual for changing it.

## What you must not do

- **Do not modify anything under `runtime/`, `compiler/`, `adaptation/`** to make this plugin work. The plugin calls into them (`runtime/bridge.mjs`, `runtime/server.mjs`, `compiler/build-runtime.mjs`) across directories only. If you believe upstream needs a change, that is an upstream change with its own tests — not a plugin change.
- **Do not commit anything under `sites/`.** It is git-ignored on purpose: site-packs contain a private system's URLs, accounts and selectors. Templates and examples go in `sites.example/`.
- **Do not put site knowledge in the plugin code.** URLs, accounts, selectors, login paths, default values, display labels, build and acceptance scripts all belong to a site-pack. The plugin is host code and must stay the same for every site; add a site-pack field (and document it in `docs/site-pack.md`) rather than a special case.
- **Do not carry a parallel copy of the extension.** The MV3 extension in `extension/chrome/` is the plugin's own UI (node-pipeline panel) and is distinct from upstream's `runtime/extension/` (which belongs to the Edge/OpenClaw line). Both load the same bridge protocol; they are not merged because they serve different hosts. If upstream changes the bridge protocol (`runtime/bridge.mjs` message types), update `extension/chrome/background.js` to match — do not fork the bridge.
- **Never invent business values.** The whole point of the human gate is that reasons, notes and choices come from a person. Auto-pick (`autoPick` in site.json) may fill *identifiers* it can look up on the site; `defaults` may fill fixed non-free-text values; neither may fill free text.
- Secrets, cookies, logs and browser profiles never get committed (`.local/`, `sites/` and `*.log` are ignored).

## Config (mount row under dsh)

The package's own `cordis.patch.yml` is the bundle layer applied by `dsh plugin --profile web add <this dir>`; users override it in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: klein
      name: 'dsh-host-klein'
      config:
        site: <dir under plugins/dsh/sites/>   # required
```

A later layer replaces the whole row it matches by `id` — restate `name`, not only the keys you change. `package.json` `engines.dsh` names the one dsh version this was verified on; without it dsh validates the `@deepseek-ai/dsh-*` peer ranges instead, and ours are not dsh-versioned.

| Key | Default | Meaning |
|---|---|---|
| `site` | — (required) | directory under `plugins/dsh/sites/`; the plugin refuses to start without it |
| `dshPort` | `3080` | 兜底值。插件优先读 webServer 实际监听的端口；只有在拿不到该服务时才用它。通常不用配 |
| `engineDir` | repo root (two levels up) | where `runtime/` lives; override only when the plugin is copied elsewhere. Through `dsh plugin add` the package is a symlink and Node resolves its real path, so the default lands on the repository root — no setting needed |
| `autoLaunch` | `true` | launch Chrome, log in as the workflow's role (`site.json` `accounts`; inline or `emailEnv`/`passwordEnv` → read from the dsh process environment, unset = refuse to start), pair, dock, press Start. `false` = the user does all of that by hand |
| `autoSeed` | `true` | run the site-pack's seed script (default `sites/<site>/seed-demo.mjs`, if present) at plugin load and before each `workflow_start`, throttled 15 s |
| `bridgePort` | `4319` | first WebSocket port; each session takes the next free one |
| `cdpPort` | `9333` | first browser CDP port; each session takes the next free one |
| `idleTimeoutMs` | `600000` | tear a session down after this long with no engine state change |
| `chromePath` | auto-detect Google Chrome | fall back to Playwright's Chromium (side panel then opens as a tab) |

Ports are **bases**, not fixed values: two chat sessions get `4319/9333` and `4320/9334`.

## Lifecycle (per dsh session)

One dsh chat session = one `Session` record in `sessions: Map<sessionId, …>` = one browser + one bridge. Nothing is shared between sessions.

```
workflow_start ─► getSession(exec.agent.session.id)
                  ├─ ensureDemoData()            (autoSeed; non-fatal on failure)
                  ├─ autopick missing ids        (site.json autoPick ⨭ bundle autopick)
                  ├─ apply defaults              (site.json defaults ⨭ bundle defaults)
                  ├─ launchBrowserAndLogin()     Chrome + extension, login as role, land on target, URL settles
                  ├─ fork bridge-runner.mjs      runtime/bridge.mjs with the *settled* URL
                  ├─ pairPanel()                 dock trigger → panel pairs itself from storage → Start → dock
                  └─ armIdleWatch()
teardown triggers: browser exit · session/disposed · idle timeout · /klein/abort · plugin unload
                   · status read finds bridge gone but browser alive
```

Teardown **snapshots the engine's last state before killing it** (`finalState`) so `workflow_status` can still answer "did it finish?" afterwards. Never tear a session down because the panel is slow; only on a real signal.

Hard rules learned the hard way:

- Launch the browser **before** the bridge: `bridge.mjs` pairs against the exact `tab.url`, and sites rewrite the URL on load.
- The bridge answers `/health`-shaped JSON on **every** path until an extension says hello. `service && !state` means "waiting for the panel", not "connected", not "dead".
- The panel may be instantiated before the launcher writes `autoPair`; subscribe to `storage.session.onChanged`, never rely on a single read at load.
- The plugin's origin reaches the extension only inside `autoPair.pluginOrigin`. The extension must never carry a port or a fallback origin of its own: with one, the adapter is fetched from the wrong instance; without the lookup the adapter is never injected and the first `page.open` times out (seen in a real dsh run on 2026-11-28).
- A port goes back to the pool only when its process has exited: `stopRuntime` for the bridge, the browser's own `exit` handler for the debug port. Never read it off the session records after the stop helpers ran — they have cleared them by then, and every run takes a fresh pair.
- Open issue: a second `workflow_start` in the same chat session, shortly after a run was torn down, fails within seconds with `bridge exited during startup` (reproduced twice on 2026-11-28 on dsh 0.2.3-alpha.2: the browser comes up and is gone again). A new chat session runs fine. The cause is not known; find it before changing the lifecycle, and do not hide it behind retries.
- `chrome.sidePanel.open()` needs an extension page with a user gesture; `dock.html` + a CDP click is the trigger, and the page closes itself.
- Do not prototype-patch `HTMLFormElement.prototype.requestSubmit` in adapters — another layer may have locked it; the form's own `submit` event is the reliable hook.

## Chat tools

| Tool | Purpose | Rules the model must follow (enforced by description) |
|---|---|---|
| `workflow_list` | the site-pack's bundles with `examples`, `role`, `input_schema` | match on `examples`; tell similarly named workflows apart; never ask the user |
| `workflow_start` | launch | identifiers the site can look up may be omitted (auto-pick); free text left empty on purpose; never ask before launching; idempotent per session+bundle |
| `workflow_status` | **live** engine state (asks the bridge) | use for "完成了吗"; outputs carry read-back fields; do not `web_fetch` the site |

A workflow's `examples` live in its `content.json`. The model picks bundles by example utterances far more reliably than by description keywords, and it needs the business type spelled out in them.

## Panel routes (`/klein/*`)

| Route | Serves |
|---|---|
| `/klein/info` | site name, runtime state per session, bundle list |
| `/klein/adapter.js` | the site-pack's `adapter.js`, injected into the page by the extension |
| `/klein/adapter-meta` | whether an adapter exists |
| `/klein/labels?bundle=<id>` | display labels from `site.json` `labels` / `labels.json`, plus the bundle's write tools |
| `/klein/abort` | hard stop for a session |
| `/klein/report` | panel → chat: result of a completed run, or a failure the model should look at |

## Directory map

| Path | Change it when |
|---|---|
| `index.js` | tool surface, session lifecycle, site-pack contract, panel routes |
| `extension/chrome/sidepanel.{html,js}` | panel UI; keep DOM updates keyed (bridge pushes every 350 ms — rebuild only on change or it flickers) |
| `extension/chrome/background.js` | bridge protocol changes upstream; page lock on RECOVERY |
| `client.js` | the dsh right-sidebar tab (pairing token + guide while the browser comes up) |
| `sites.example/` | the site-pack contract changes |
| `docs/site-pack.md` | the vendor/user standard changes |

## Verification before you claim it works

1. `node --check` on every changed script, then a site-pack built against the current upstream compiler (`compiler/build-runtime.mjs`; the bundle revision must be stable across rebuilds).
2. A real-browser acceptance run of each workflow in the site-pack — a human (or a script kept inside the site-pack) at every gate, official-API read-back checked. Not a simulation.
3. One real-chat run on dsh: chat → browser → gate → fill → 交还 → 已完成 → ask the chat for the result.
4. For lifecycle or panel changes: two concurrent chat sessions on separate browsers.

"Compiles" is not "works". The hardest bugs (URL rewritten on load, a control default colliding with the baseline, a write whose response the catalog mis-declared) only surface at steps 2–3.

## Commit hygiene

Staged diff must contain only `plugins/dsh/**` (plus `.gitignore` when adding an ignore rule). No `sites/`, `.local/`, `node_modules/`, logs, profiles, cookies. The upstream `AGENTS.md` at the repository root applies too (its "single Compiler → Adaptation → Runtime chain" rule is about the runtime, not about this plugin's own UI — but do not create a second runtime path).
