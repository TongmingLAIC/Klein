# Writing a site-pack (User A)

You have the target system's source. You want the people who *use* that system to run pinned workflows on it from a dsh chat without ever seeing an id, a URL or a pairing code. The deliverable is one directory, `sites/<your-site>/`, that you hand over.

`sites/` is git-ignored. Nothing in it is ever committed — it encodes a private system's URLs, accounts and DOM. `_template/` here is what you copy.

```
sites/<your-site>/
├── site.json          ← always
├── adapter.js         ← only if your writes are not real <form>s (most admin UIs are not)
├── seed-demo.mjs      ← strongly recommended: what must exist for the workflows to run
├── labels.json        ← optional: display names for the panel and the chat
├── *.content.json     ← workflow source (plan / catalog / bindings) — human-editable
└── *.bundle.json      ← compiled output — what the engine loads
```

The whole procedure, with the upstream skill and the pitfalls we hit doing it the first time, is in [`../docs/site-pack.md`](../docs/site-pack.md). This page is the short path.

---

## 1. Decide the workflows

One workflow = one business action a person would otherwise do by hand on one page, with every decision that is *theirs* left as a gate. Good unit: "submit a request", "approve the next pending request", "close an assigned task". Not "the whole lifecycle" — chains are separate workflows; the chat picks the next one.

For each, write down in plain language:

| | example |
|---|---|
| who | employee |
| reads first | identity, my records |
| writes | `POST /api/requests` with `record_id`, `reason` |
| **gate** (human) | `reason` — never invented |
| verified by | `GET /api/requests/{id}` → `reason` equals what was filled |
| lands on | `/requests.html` with the submit form open |

If you cannot name the read-back that proves the write, the workflow is not ready.

## 2. Compile

Follow the upstream skill (`skills/web-app-workflow/SKILL.md`) to produce the three files per workflow, then:

```bash
node compiler/build-runtime.mjs <wf>.json <catalog>.json <bindings>.json <out-dir>/   # out-dir must not exist
```

Put `<wf>.json`+`<catalog>.json`+`<bindings>.json` into one `<wf>.content.json` (`{plan, catalog, bindings, role, examples?, autopick?, defaults?}`) — the plugin reads that for descriptions, role, auto-pick and defaults, and loads `<wf>.bundle.json` into the engine. Keep your own build and acceptance scripts inside the site directory.

Three protocol rules that cost us the most time:

- **Every field must be readable from the write's read-back.** If the backend stores a choice somewhere you cannot GET back, do not make it a field — pass it as an input literal.
- **A node's output is its verify read-back**, not the POST response. Reference the read-back record's own field names.
- **Nullable columns reject `null`.** A reader that declares a column the record does not have yet fails; give each workflow only the fields it actually reads.

## 3. `site.json`

Copy `_template/site.json`. The keys that matter most:

- `targetUrl` — where the login endpoint lives and what every `page.path` resolves against.
- `accounts.<role>` — one per `role` you put in `content.json`. Demo accounts only. The plugin logs in as the workflow's role before the browser comes up. **When you hand the pack to someone else, switch to the env form** (`{ "emailEnv": "KLEIN_ADMIN_EMAIL", "passwordEnv": "KLEIN_ADMIN_PASSWORD" }`) so their password never has to be written into a file you wrote.
- `loginPage` / `loginPath` / `tokenKey` / `userKey` — the login contract; the defaults are `/login.html`, `/api/auth/login`, `authToken` and `user`. Override them if your system logs in differently.
- `autoPick.<inputField>` — how to fill an id the user left out of the chat. Without a rule the field is required from the chat and the model will have to ask; with one, "帮我提交一条" just works. The rule is a GET + filter + sort + take; see the template.
- `defaults.<inputField>` — fixed values for schema fields the user will not name and the site cannot look up.

## 4. `adapter.js` — do you need one?

You need one if the site's write is **not a real `<form>`**. Signals: modals are `div`s with `onclick`, the submit button calls `fetch()` directly, fields have no stable ids, or the frontend sends field names the backend does not read (yes, this happens).

The contract is five guarantees, written out at the top of `_template/adapter.js`. The one people get wrong: **the form's `submit` event must fire exactly `window.__graphExpectedRequest`** — not the site's own handler. The engine compares the observed request byte-for-byte with the catalog.

If your site already has proper forms: delete the file, omit `adapter` from `site.json`.

## 5. `seed-demo.mjs`

For each workflow: what must exist *before* it starts? A record in the right state, a request on the right desk, data the demo user owns. Write it down, make the script create exactly that, idempotently. The plugin runs it at load and before every start, so back-to-back demos never run dry.

Keep it honest: return `{ ok: { <workflow>: boolean } }`. If something cannot be seeded (an external dependency, for instance) say so and the plugin will warn instead of failing silently.

## 6. Accept it — for real

"Compiles" is not "works". Three of our worst bugs were invisible to the compiler:

- the site rewrote the URL on load and the bridge rejected the pairing
- a radio group had a default, so the mirror equalled the baseline and the field stayed "missing" forever
- the catalog declared a field name the backend did not return

All three only surfaced when a browser actually submitted. So play the human at each gate in a real browser (an acceptance script kept inside the site directory works well), check the official read-back, then run once from a real dsh chat: say the sentence → browser → gate → fill → 交还 → 已完成 → ask the chat for the result. Record the read-back id. That is your acceptance.

## 7. Give User B the directory

That is the handover. They copy it under `plugins/dsh/sites/`, set `site:` in the dsh mount row, and never look inside it again. Write down for them, in one paragraph each, the sentences that trigger each workflow — those are your `examples`, and they are also what the model matches on.
