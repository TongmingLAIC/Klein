# 验收状态

当前正式入口只有 `compiler/build-runtime.mjs`、`adaptation/run.mjs`、`runtime/server.mjs`。Docmost、Gitea、Plane 三个示例和全部验收都使用这套实现。

## 自动检查

- **Node 回归（`npm test`）**：任务图、参数与字段策略，构建安装，证据校验，React 与原生表单，导航，接管，延迟人工提交，幂等交还，身份与包变更，未知写入，SQLite 原子性，受限子进程，以及侧栏扩展桥接的启动器测试（扩展配对、虚拟 CDP、面板任务展示、JSON 尾逗号容错、缺字段转人工接管、完成后页面释放、人工提交违反字段 pattern 时以任务卡文案报出字段）。原生提交 fixture 覆盖 urlencoded 表单 POST → 30x 重定向 → 同源最终 URL 合成 `{redirect}` 回执、隐藏 session 字段、`by: "label"` select、未知标签零写入，以及跨源重定向时的单次写入恢复。
- **Compiler 回归（`npm run test:compiler`）**：源码分析、工具目录、接口与字段契约、Compiler 内部协议。
- **仓库检查（`npm run check`）**：源码快照哈希、本地引用、模型提案与包的一致性、每个示例恰好一个运行包，以及 Runtime 不导入构建期代码。
- **OpenClaw 插件（`npm run plugin:test`）**：图契约、A2A 协议、无头浏览器全链路。

各次验收的测试数量、写入次数和失败记录保存在 [verification/](verification/) 下的对应文件里，最近两份是 [agent-neutral-adaptation-2026-11-26.json](verification/agent-neutral-adaptation-2026-11-26.json) 和 [plugin-sidebar-merge-2026-11-24.json](verification/plugin-sidebar-merge-2026-11-24.json)。

## Adaptation 流程

`adaptation/run.mjs` 执行 `prepare → 当前 Agent 生成 response.json → finalize`，生成规则与响应 schema 独立保存。三个示例保存的提案经过该入口重放，得到的 bundle 与仓库现有包逐项相同；记录类型是 replay/test，不冒充新模型生成。请求或响应过期、输入变化、伪造选择器、遗漏节点、无效 JSON、缺证据、不支持、并发和重复 finalize 都会被拒绝，不构建任何包。

## 真实应用验收

下面三张表记录于网页控制台宿主时期；合并后的侧栏宿主验收见下一节。所有运行时都没有 LLM，人工输入由脚本模拟，Runtime 只在授权的测试实例上用唯一标记写入。

### Docmost 0.97.0

流程：读取上下文 → 创建第一个空间 → 创建第二个空间 → 回读第一个空间。

| 场景 | 核验结果 | 创建数 |
| --- | --- | --- |
| complete | 完整参数完成四节点，官方回读一致 | 2 |
| return | 第一条完成，第二张表单缺信息接管；补齐交还，重复交还不重复写 | 2 |
| manual | 用户在第二张表单自行保存，交还只核验并继续 | 2 |
| gap | 未修改的缺失内容继续等待，明确确认合法空值后完成 | 2 |
| tamper | 交还时包内容变化，停止第二次写入；第一条记录保留 | 1 |
| principal | 交还时身份变化，停止第二次写入 | 1 |
| unknown | 首次写入回执故意丢失，进入恢复状态且不重放 | 1 |
| restricted | 坏参数零写入，随后重新启动并完成 | 2 |

13 条带唯一标记的测试记录由独立 PostgreSQL 只读核验，ID、名称、slug、描述和总数全部匹配；未清库或回滚。结果见 [results.json](../examples/docmost/validation/results.json)，共享层修改后的回归见 [gitea-regression.json](../examples/docmost/validation/gitea-regression.json) 与 [plane-regression.json](../examples/docmost/validation/plane-regression.json)。

### Gitea 1.24.6

任务是创建修复 Issue、再创建回归验收 Issue；后者只给标题时停在原编辑器并保留前序成果。

| 场景 | 实际结果 | 创建数 |
| --- | --- | --- |
| complete | 完整参数四节点完成 | 2 |
| return | 第一条保存，第二条标题已填、正文缺失；补齐交还 | 2 |
| manual | 人工在原表单保存，交还不重复提交 | 2 |
| gap | 未修改继续等待；明确确认空正文后才提交 | 2 |
| missing-first | 第一张表单缺信息时零创建，补齐后两步完成 | 2 |
| unknown | 服务端写入后故意丢失回执，停止且不重试 | 1 |
| restricted | 非法参数零写入，重新启动完成 | 2 |

以上 13 条加共享提交前约束修改后的复测 4 条，总计 17 条 Issue，由独立只读 SQLite 核对 ID、标题、正文与全部写入。取证阶段只读取已有 Issue，未重置数据。结果见 [results.json](../examples/gitea/validation/results.json)。

Compiler 的已知限制：全源码提取曾在 `this.textarea._giteaComboMarkdownEditor` 的未知目标赋值处崩溃，分析器现在报告保守诊断并继续；重新提取得到 71 项接口、70 项不完整、1 个可调用工具。Go 模板和动态包装仍需结构化页面投影和 Agent 审查，不能说 Compiler 已自动理解整个 Gitea。

### Plane CE 1.4.3

读取身份 → 创建项目 → 为新项目创建迭代 → 回读迭代。项目 ID 同时传入下一页面路由和原表单；迭代说明缺失时保留前序项目与已填值并请求接管。

| 场景 | 实际结果 | 创建数 |
| --- | --- | --- |
| complete | 四节点完成，父子关联正确 | 2 |
| return | 项目保存后在迭代表单接管，补齐交还 | 2 |
| manual | 人工自行保存后交还，重复交还均不重写 | 2 |
| gap | 未修改继续等待，明确接受空说明才提交 | 2 |
| early | 项目名称缺失时零写入，补齐后完成 | 2 |
| unknown | 创建成功但回执丢失，停止且拒绝重试 | 1 |
| console | 非法输入零写入，重新启动完成 | 2 |

七类场景共 13 次创建。此前两次失败尝试（误选列表加载前的临时入口，写入 0；契约漏掉原生 `project_id`，严格请求核验在两次创建后停止）的原始决策和证据保留在 [evidence/](../examples/plane/evidence/)。总计 8 个项目、7 个迭代、15 次写入，独立只读 PostgreSQL 全部匹配，包括故意丢失回执的项目。没有重放、清库或删除测试记录。结果见 [results.json](../examples/plane/validation/results.json)。

Compiler 的已知限制：全前端分析超过约 4 GB 默认堆，收窄源码后为 64 项 partial、0 个可调用工具，继承 `APIService` 的调用仍需 Agent 对照源码补齐工具目录。保存提案的 rebuild 已验证，包内容哈希不变。这是 Agent 驱动 workflow 的成功接入，不是纯静态翻译成功。

## Edge 原生侧栏

用户交互宿主是浏览器原生侧边栏扩展（架构见 [EDGE_SIDE_PANEL.md](EDGE_SIDE_PANEL.md)）。

- fixture 浏览器应用上，扩展配对 → 面板输入参数 → 开始 → 缺字段等待 → 面板接管 → 原表单人工保存 → 面板交还 → 官方回读完成的全链路由 `tests/launcher.test.mjs` 和 `tests/edge/` 覆盖，含补齐交还、人工保存交还、重载与断线停止。
- Gitea 的真实 Edge 侧栏验收：补齐交还、人工保存交还两场景通过，Issue 的官方回读与独立只读 SQLite 核验一致；正文里的 `,}`、`, ]` 原样保存，人工保存交还未重复创建。失败尝试与修复见 [edge-sidepanel-2026-11-21.json](verification/edge-sidepanel-2026-11-21.json)、[edge-preview-2026-11-21.json](verification/edge-preview-2026-11-21.json) 和 [plugin-sidebar-merge-2026-11-24.json](verification/plugin-sidebar-merge-2026-11-24.json)。

## 已验证边界与未验证范围

- 平台：Windows、Node 24、Microsoft Edge 157 与 Playwright Chromium；没有从空数据库重新部署镜像，也未验收其他 OS。
- 侧栏宿主下 Docmost 与 Plane 的真实验收没有在合并后重跑（当时服务离线；现存任务包的映射、绑定与哈希校验通过）。上表 Docmost、Plane 的结果对应的仍是控制台宿主时期。
- 面板「在侧边栏打开」按钮的人工点击路径未实测（启动器自动点击的机制已有头确认）。
- 任务运行期间浏览器的「正在调试」提示条是 `chrome.debugger` 的固有行为，完成后随调试附加解除一并消失。桥接端口固定 4319，被占用时启动失败并显式报错。
- OpenClaw 插件验证到构建与 A2A、浏览器 fixture，没有启动真实聊天客户端；其 SDK 要求 Node 24.16+ 或 26.1+，聊天宿主应使用 OpenClaw 支持的 Node 版本。
- 浏览器 fixture 验证协议形状，不能代替真实新网站测试。源码理解、任务图生成仍需编码 Agent 审查；跨站、复杂控件、纯 HTML 写入回执、崩溃恢复等边界仍在。

当前支持范围与待补能力见 [Workflow](WORKFLOW.md)。
