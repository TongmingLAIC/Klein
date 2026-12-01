# Site-Pack 标准 — 详细版

README 的 User A 一节是短路径；这里是每一步的细节、原因和常见的坑。模板在 [`../sites.example/`](../sites.example/)。

## 0. 一句话模型

```
User A（有源码）                                User B（无源码）
┌───────────────────────────────┐             ┌───────────────────────────────┐
│ 跑 Klein Compiler 生成 bundle    │             │ 装 dsh，npm install 一次        │
│ 写 adapter.js（如需）           │   交付目录    │ 把目录拷进 plugins/dsh/sites/  │
│ 写 seed-demo.mjs               │ ──────────▶ │ 挂载行写 site: <name>          │
│ 用真实浏览器验收                 │             │ 在聊天里说一句话               │
└───────────────────────────────┘             └───────────────────────────────┘
```

**User B 全程不需要：** 网站源码、node_modules（插件那份）、端口配置、浏览器扩展安装、配对码。

## 1. 目录与文件职责

```
sites/<site>/
├── site.json          插件读：targetUrl / accounts / autoPick / defaults / 登录契约 / seedScript / adapter
├── adapter.js         扩展注入页面：把 div 弹窗改造成引擎能绑的 <form>（不需要则省略）
├── seed-demo.mjs      插件跑：补齐演示前置数据（导出 seedDemo；不需要则省略）
├── labels.json        可选：面板和聊天用的显示名（节点、工作流、字段、取值）
├── <wf>.content.json  插件读：plan / catalog / bindings / role / examples / autopick / defaults（人可编辑的源）
└── <wf>.bundle.json   引擎加载：build-runtime.mjs 编译产物，含 revision 哈希
```

**`content.json` 与 `bundle.json` 必须成对**，且 bundle 的 revision 要等于用当前编译器重编 content 的结果。站点自己的构建、验收脚本放在站点目录里，随站点一起交付；插件目录只放对所有站点都一样的代码。

## 2. site.json 字段

| 字段 | 必需 | 说明 |
|---|---|---|
| `targetUrl` | 是 | 站点根。所有 `page.path` 相对它解析 |
| `accounts.<role>` | 是（按 content.role 一一对应） | 自动登录用的账号。**只放 demo 账号**，文件不进 git；可用 `emailEnv` / `passwordEnv` 改为引用环境变量 |
| `loginPage` / `loginPath` / `tokenKey` / `userKey` | 否 | 登录契约：打开 `loginPage`（默认 `/login.html`），`POST loginPath`（默认 `/api/auth/login`）带 `{email, password}`，返回 `{token, user}`；token 存进 `localStorage[tokenKey]`（默认 `authToken`），user 存进 `localStorage[userKey]`（默认 `user`），之后的读取请求带 `Authorization: Bearer <token>` |
| `defaultRole` | 否 | bundle 没写 `role` 时用哪个账号登录；默认取 `accounts` 的第一个 |
| `adapter` | 视情况 | 站点写操作不是真 `<form>` 时必需 |
| `seedScript` | 否 | 默认 `./seed-demo.mjs`；不存在则跳过 seeding |
| `autoPick.<field>` | 否 | 用户没说的 id 怎么自动挑（见 §4） |
| `defaults.<field>` | 否 | 用户没说、站点上又查不到的输入字段取什么固定值；只对 schema 里声明的字段生效，bundle 可用 `content.defaults` 覆盖 |
| `freeTextFields` | 否 | 启动前不强制要求的字段名（默认 `reason`、`note`、`notes`、`description`、`comment`、`remarks`、`message`）——这些值留给人填 |
| `labels` | 否 | 面板和聊天用的显示名，也可写在同目录的 `labels.json`：`{ node: {…}, workflow: {…}, field: {…}, output: {…}, statusValue: {…} }`。可选第六段 `outputByWorkflow: { "<bundle id>": ["id", "status", …] }` 指定某条工作流的结果卡只显示回读记录的哪几个字段——不指定则列出所有带 `output` 标签的字段，而 form 节点的输出是写后**整条**记录，往往比观众想看的多 |

## 3. 工作流三件套

用上游 `skills/web-app-workflow/SKILL.md` 走 Compiler → Adaptation 产出 `workflow.json` / `catalog.json` / `bindings.json`，再合并成 `content.json`。**协议层规则**（编译器强制，来自 `runtime/contract.mjs`）：

- `fields` 的键在 `workflow.nodes[n].fields`、`bindings.nodes[n].fields`、`verify.equals` **三处必须完全一致**
- `input` 映射只能引用顶层 `input` 和祖先节点；`arguments` 才能引用 `fields`
- 每个 field 必须能从 verify 的回读里取到同名字段——**后端不存的值不能做 field**（改成 `input` 字面量）
- `page.path` 里的 `{xxx}` 必须是 `arguments` 或 `fields` 的键
- 节点输出 = verify 的回读记录，引用回读记录自己的字段名，不是写接口响应里的名字
- 回读声明的字段**不能为 null**（解码器拒绝）：给每条工作流只声明它实际会读到的字段，可为空的列拆到单独的读取接口

响应格式按端点各自确认：有的接口把字段放在顶层，有的包在 `{data: …}` 里，同一份记录在不同接口里的字段名也可能不同。

编译：

```bash
node compiler/build-runtime.mjs <wf>.json <catalog>.json <bindings>.json <out-dir>/   # out-dir 必须不存在
```

## 4. autoPick：让 User B 不用说 id

用户说"帮我提交一条"，没说是哪条记录。没有 autoPick 时模型只能问。规则：

```json
"autoPick": {
  "record_id": { "get": "/api/records/mine", "as": "employee", "filter": { "status": "active" }, "take": 0, "value": "id" },
  "request_id": { "get": "/api/requests", "as": "admin", "filter": { "status": "pending" }, "sortBy": "created_at", "take": 0, "value": "id" }
}
```

插件以 `as` 角色登录后 GET `get`，保留 `filter` 全部匹配的项（`{ "contains": "x" }` 表示子串匹配），按 `sortBy` 升序（`order: "desc"` 为降序），取第 `take` 个的 `value` 字段。bundle 可用 `content.autopick` 覆盖同一字段的规则。

**红线**：autoPick 只能挑**标识符**。理由、备注、选择——永远留给人。

## 5. adapter.js 契约

五条保证，详见 `_template/adapter.js` 顶部注释。最容易做错的一条：**form 的 `submit` 事件必须发 `window.__graphExpectedRequest` 这个请求本身**，不是调站点自己的提交函数——引擎逐字节比对观测到的请求和 catalog 声明。

永远不要 patch `HTMLFormElement.prototype.requestSubmit`：别的适配层可能已经用 `configurable:false` 锁了它，注入顺序不可控。form 自己的 `submit` 事件永远属于你。

radio / select 选择要镜像到一个隐藏 input 让引擎读到；**只在用户真实手势后才同步**——radio 常有默认选中，如果 gate 时镜像已经有值，引擎看到 `current == baseline` 会一直认为字段缺失。

## 6. seed-demo.mjs

每条工作流问一遍："它开始前，什么必须已经存在？"写脚本幂等地保证这些。插件在加载时和每次 `workflow_start` 前跑它（15 秒节流）。返回 `{ ok: { <wf>: boolean } }`，缺的插件会 warn。

## 7. examples：给模型看的

`content.examples` 是 3 条典型触发句。`workflow_list` 把它们返回给模型，模型按**句子相似度**选 bundle，比靠描述关键词准得多。**把业务类型写明白**——同一站点里名字相近的工作流，要靠句子里的业务词区分开；触发句之间也要避免只差一个字的句式。

## 8. 验收

用真实浏览器扮演人工走完每个 gate（写一个放在站点目录里的验收脚本，或按 README 的按钮手动走一遍），核对官方接口的回读；然后跑一次真实 dsh 聊天：一句话 → 浏览器 → gate → 填 → 交还 → 已完成 → 问聊天要结果，记下回读到的记录编号。

**"编译通过"不等于"能跑"**。最常见的几类问题编译器全都看不见：站点加载时改写 URL（配对被拒）、radio 默认值和 baseline 撞车（字段永远 missing）、catalog 声明的响应字段和后端实际返回不一致。
