# plugins/dsh — Klein workflows inside DeepSeek Harness

A [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) plugin that turns a pinned Klein workflow into a one-sentence chat action, executed in the **user's own browser** on the target site's **real pages**, with the Klein runtime stopping at a human gate whenever a business value must come from a person.

```
you:   帮我提交一条申请，理由留给我填
dsh:   workflow_start → Chrome opens, logged in, on the page → run starts
       → engine stops at 理由 (that one is yours to write)
you:   (fill it on the page) → 交还继续
       → engine submits, reads the record back through the official API → 已完成
```

Two kinds of people use this directory. Most are **User B**.

| | User A — site author | User B — workflow user |
|---|---|---|
| Has the target system's source | yes (vendor, enterprise dev, hobbyist with code) | **no** |
| Produces | a *site-pack* under `sites/<site>/` | — |
| Consumes | Klein Compiler + Adaptation + this template | a site-pack from User A + this plugin |
| Reads | [sites.example/README.md](sites.example/README.md), [docs/site-pack.md](docs/site-pack.md) | this page, § User B |

The plugin itself (this directory minus `sites/`) is host code: it is the same for every site. **`sites/` is git-ignored and never committed** — a site-pack embeds knowledge of a private system (URLs, accounts, DOM selectors) and belongs to whoever owns that system.

---

## User B — run a workflow you were given

### What you need

- **dsh `0.2.3-alpha.2`** (commit `4b399c3`) — the only version this plugin has been verified against. dsh's plugin-facing APIs are pre-stable and this plugin uses several of them directly (`defineTool` and `exec.agent.session` from `dsh-tools`, `webserver/request`, `ctx.agents` + `agent.followup()`, `createUserMessage` from `dsh-llm`, the `session/disposed` event), so a newer dsh may need changes here before it loads. If dsh has moved on, run the acceptance in [AGENTS.md](AGENTS.md#verification-before-you-claim-it-works) on the new version first and fix what breaks; do not assume compatibility from the version number. A chat model configured (any provider; the plugin adds tools, the model just calls them).
- Google Chrome (the plugin launches it with a bundled MV3 extension; Chromium ≥ 125 also works but then the side panel opens as a tab)
- Node ≥ 24 and `npm install` done **once** in the repository root (the Klein runtime and Playwright live there); pnpm for `dsh plugin` (step 2 of Install)
- The dsh packages the plugin imports (`@deepseek-ai/cordis`, `dsh-tools`, `schemastery`, `dsh-llm`) are supplied by the running dsh — the plugin declares them as peers and dsh hands over its own instances. You do not link or install them; `dsh plugin add` is all it takes.
- A site-pack directory from User A

### Install (once)

Everything below was run through on a clean Windows machine against dsh `0.2.3-alpha.2` (commit `4b399c3`) — an empty `DSH_HOME`, the npm-packaged dsh, nothing else.

1. **Install dsh `0.2.3-alpha.2`** (Node ≥ 24). Easiest is the npm package, pinned:

   ```sh
   npx @deepseek-ai/dsh@0.2.3-alpha.2 web
   ```

   It serves the Web UI at `http://127.0.0.1:3080` and opens it. To run from source instead: `git clone https://github.com/deepseek-ai/deepseek-harness.git && cd deepseek-harness && git checkout 4b399c3 && pnpm install && pnpm run build && pnpm dsh web`. Then configure a chat model in dsh (any provider) — the plugin only adds tools, the model calls them.

2. **Install pnpm** — `dsh plugin` shells out to it and fails without it. Node's corepack is the reliable way:

   ```sh
   corepack enable pnpm && corepack prepare pnpm@latest --activate && pnpm --version
   ```

3. **Put this repository next to it and install its dependencies:**

   ```sh
   git clone <this repo> klein
   cd klein && npm ci && npm run setup && npm run browser:install
   ```

   The plugin lives at `klein/plugins/dsh/`. It needs the Klein runtime at the repository root (`runtime/`, `compiler/`) — that is why `engineDir` defaults to two levels up.

4. **Put the site-pack where the plugin looks for it:** `klein/plugins/dsh/sites/<site-name>/` (copy the whole directory User A gave you; `<site-name>` is whatever its `site.json` `name` suggests — you reference it in config next).

5. **Install the plugin as a bundle into the dsh profile.** The package already declares `dsh.bundle`, so this links it and appends it to the profile's bundles (the first run initialises the `web` profile from its template):

   ```sh
   npx @deepseek-ai/dsh@0.2.3-alpha.2 plugin --profile web add D:/path/to/klein/plugins/dsh
   ```

   The plugin's `package.json` declares `engines.dsh` (the one dsh version it was verified on); dsh refuses to load it on any other version rather than failing mid-run.

6. **Name your site in the profile.** A later layer **replaces the whole row** it matches by `id`, so restate `name` too. Append to `$DSH_HOME/profiles/web/cordis.patch.yml` (default `DSH_HOME` is `~/.dsh`):

   ```yaml
   - insert:
       - id: klein
         name: 'dsh-host-klein'
         config:
           site: <site-name>                 # directory name under plugins/dsh/sites/
   ```

   Check what composed: `npx @deepseek-ai/dsh@0.2.3-alpha.2 --profile web --dump-config` should end with a `- id: klein` row carrying that `name` and `site`. Nothing else needs setting: `engineDir` resolves to the repository root through the link (Node follows the real path), and `dshPort` is read off the running dsh. The full config reference is in [AGENTS.md](AGENTS.md#config-mount-row-under-dsh).

7. **Start dsh** (`npx @deepseek-ai/dsh@0.2.3-alpha.2 web --profile web`). Done — no browser extension to install by hand, no pairing code to type, no ports to configure. Say `列出能用的工作流` and the model calls `workflow_list`; the site-pack's workflows come back with their `examples`. If the startup log says `1 entry did not activate`, the reason is printed right above it.

### Accounts and passwords

Auto-login is part of the point: the plugin signs in to the target site as the role each workflow needs **before** the browser comes up, so you never see a login page. That needs credentials, and they live in the site-pack's `site.json` — nowhere else. Two ways to provide them:

**Inline** (fine for a demo machine, a throwaway test account, anything you would not mind being read by someone with access to the file):

```json
"accounts": {
  "employee": { "email": "employee1@example.internal", "password": "CHANGE_ME" },
  "admin":    { "email": "admin@example.internal",    "password": "CHANGE_ME" }
}
```

**By environment variable** (what you want for anything real): the JSON names the variable, the value never touches disk in the site-pack.

```json
"accounts": {
  "employee": { "email": "employee1@example.internal", "passwordEnv": "KLEIN_EMPLOYEE_PASSWORD" },
  "admin":    { "emailEnv": "KLEIN_ADMIN_EMAIL",       "passwordEnv": "KLEIN_ADMIN_PASSWORD" }
}
```

Then set the variables wherever the dsh process gets its environment (the shell or service that launches dsh, not the browser). A named variable that is unset stops the plugin at load with a clear message — on purpose: a workflow that silently cannot log in is worse than a startup error.

Three things to know:

- `targetUrl` and `accounts` are the **only** two places a deployment differs. Bundles, adapter and seed scripts use relative paths resolved against `targetUrl`; change those two and you are done.
- This works because the person you got the site-pack from built it for **the same software** you run (another deployment of the same system). It is not a generic "point at any website" — the bundles encode that system's URLs and selectors.
- Use **test accounts**. The workflows write real records — tickets, approvals, status changes — in whatever database that deployment points at.

### Use

**No source, just a site-pack someone gave you — three steps.** Say the target and the workflow, name the parts you will fill yourself:

```
1. sites/asset-management-demo/       ← the directory you were given (step 3 of Install)
2. 目标网址 http://127.0.0.1:8050      ← site.json → targetUrl; the mount row may override it
3. 在 dsh 里说：
   我需要走设备报修流程，故障描述我自己填
```

That is all. You do not need ids — records the site-pack knows how to look up are picked from the live site when you leave them out. The site-pack's `examples` tell the model which sentence triggers which workflow, for example:

```
帮我提交一条申请，理由留给我自己填
帮我审批下一条待处理的申请，分配哪条记录、审批意见留给我定
```

What happens, in order, with nothing for you to click until the gate:

1. A Chrome window opens on the right, **maximized**, already logged in as the role the workflow needs.
2. The Klein panel docks as a side panel: status, node pipeline with live events, elapsed time.
3. The run starts. The engine reads identity, reads records, navigates.
4. **It stops** at the first value only you can supply — a reason, a note, a choice. The page is yours; the panel says what is missing.
5. You fill it on the real page, press **交还继续** in the panel.
6. The engine submits through the page's own form, watches the network, and **reads the result back through the official API** before calling the node done.
7. When the run is **已完成**, the result (the record's id, status…) is in the panel and in the chat: ask `刚才那个流程完成了吗？编号是多少？` and the model answers from the engine, not from memory.

### The three buttons that matter

| Button | When | What it does |
|---|---|---|
| **交还继续** | run is waiting for you | you have filled the form on the page; the engine continues from your values. A gate hands the page to you automatically — there is nothing to press before you type. |
| **我要接管** | AI is mid-run | interrupt and take the page over (only shown while the engine is actively working) |
| **结束并关闭** / **放弃并结束** | any settled state | closes the browser and ends the run; the chat still knows the final state |

Each dsh chat session gets its **own** browser and engine — two sessions can run two workflows side by side. Closing a browser, deleting the chat, or walking away (idle timeout, default 10 min) cleans everything up.

### If something goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `site-pack 不存在或缺少 site.json` on startup | `site:` does not match a directory under `sites/` | check the directory name |
| `Klein engine deps not installed` | no `npm install` in the repo root | run it |
| `accounts.<role>.passwordEnv=… 但环境变量 … 未设置` on startup | `site.json` names an env var the dsh process does not have | set it where dsh is launched from, restart dsh |
| browser opens on the login page / login failed | wrong `accounts` for that deployment, or the site's login endpoint differs | check `email`/`password` (or the env vars) against the target; confirm the login endpoint exists at `targetUrl` (`loginPath`, default `/api/auth/login`) |
| panel shows `连接中（第 n 次）` for a long time | engine cold start | it retries 4×; wait |
| `需要处理` and the page is locked | a write's outcome is unknown | read the page, do **not** resubmit, press 结束运行, start again |
| `MISSING_TOOL_ARGUMENT: <字段名>` | nothing on the site qualifies for auto-pick | name the id in the chat, or ask User A to run their seed script |
| dsh logs `klein … failed to import` / `1 entry did not activate` at startup | a relative `name` that does not resolve under the dsh profile directory, or the dsh packages are not reachable from the plugin directory | use an absolute path for `name`; link the packages (see *What you need*) |
| `bridge exited during startup` when you start again in the same chat shortly after a run ended | known limitation: a second start in the same chat session can fail while the previous run is still being torn down | start a new chat session; one run per chat session is the reliable pattern |

---

## User A — ship a site-pack

You have the source, so you can compile workflows. The deliverable is a directory:

```
sites/<your-site>/
├── site.json          targetUrl, roles/accounts, autoPick rules, defaults
├── adapter.js         only if the site's writes are not real <form>s
├── *.content.json     workflow source (plan / catalog / bindings) — human-editable
├── *.bundle.json      compiled by compiler/build-runtime.mjs — what the engine loads
├── seed-demo.mjs      optional: make sure demo data exists (idempotent)
└── labels.json        optional: display names for the panel and the chat
```

Start from [`sites.example/`](sites.example/) — it has an annotated `site.json` template, an adapter skeleton with the contract written out, and a worked README. The full procedure (compile with the upstream Compiler, what the adapter must guarantee, how to accept a workflow with real read-back) is in [docs/site-pack.md](docs/site-pack.md).

**How this starts, as a dsh user.** The whole thing is one sentence in a dsh chat, and the `web-app-workflow` skill does the rest — discover the capability in the source, write the task graph and bindings, compile with `compiler/build-runtime.mjs`, write the adapter, then play the human at every gate in a real browser and read the record back:

```
源码在 D:/apps/asset-system，目标站点 http://127.0.0.1:8050，员工账号 employee1 / 123456。
用 web-app-workflow skill 给「驳回一张待处理的申领单」生成工作流，驳回原因留给我填，
生成后按 site-pack 规范做真实回归测试。
```

What comes back is a `sites/<site>/` directory with the new `*.content.json` + `*.bundle.json`, the adapter entry it needed, and the read-back ids from the acceptance run — for that example, `工单号 TKT-A7113761D1 · 状态 已驳回 · 驳回原因 …`. Mount that directory (step 3 above) and the workflow is live in the chat. If the site's own UI never calls the function you bound (a list button missing), the skill routes the entry through a URL parameter and extends the adapter — that is part of the job, not a reason to stop.

What you hand to User B is that directory. Nothing else.

---

## How it works (both audiences, 60 seconds)

```
dsh chat ── workflow_start ──► plugins/dsh/index.js
                                 │ 1. launch Chrome + MV3 extension, log in as the role
                                 │ 2. open the workflow's target page, wait for the URL to settle
                                 │ 3. fork runtime/bridge.mjs (upstream, unmodified) with that URL
                                 │ 4. pair the side panel, press Start, dock it
                                 ▼
                           Klein runtime (deterministic, no LLM)
                             reads via GET, writes via the page's real form,
                             verifies every write by official-API read-back,
                             stops at a human gate when a value is missing
```

The plugin owns the **plumbing** (browser, login, pairing, panel, lifecycle). Klein owns the **semantics** (what a node is, when to stop, how to verify). The site-pack owns the **facts** (which URLs, which selectors, which accounts). Nothing in `runtime/`, `compiler/` or `adaptation/` is modified.

---

## Layout

| Path | Role | Audience |
|---|---|---|
| `index.js` | host plugin: tools, per-session runtime, auto-login, auto-seed, `/klein/*` routes | both (read to configure) |
| `client.js` | dsh right-sidebar tab (pairing token + guide while the browser comes up) | User B |
| `bridge-runner.mjs` | thin wrapper over `runtime/bridge.mjs` (port + evidence dir) | — |
| `extension/chrome/` | MV3 extension: docked side panel (node pipeline UI) + CDP bridge + dock trigger | — |
| `sites/` | **your site-packs live here; git-ignored** | both |
| `sites.example/` | annotated template + adapter contract + worked example | User A |
| `showcase/` | optional local scripts for a private demo site; git-ignored like `sites/` | maintainers |
| `docs/site-pack.md` | the vendor/user standard: what to ship, how to accept it | User A |
| `AGENTS.md` | config reference, conventions, lifecycle rules — for agents and humans editing this directory | maintainers |
| `docs/.local/` | maintainer notes (provenance, build log) — **git-ignored**, not part of the public tree | maintainers |

## License

Apache-2.0, like the rest of the Klein repository — see the repository's [LICENSE](../../LICENSE) and [third-party notices](../../THIRD_PARTY_NOTICES.md).
