# OpenClaw 插件（klein）

把本仓库链路产出的任务图交给 [OpenClaw](https://openclaw.ai) 使用：聊天侧负责理解请求、收集字段并派发；本插件的 A2A Host 打开带侧栏的浏览器、预填字段、监督执行；缺信息时照旧停在原网页等用户接管。插件**只运行已编译的图**——接入新网站（Compiler → Adaptation）仍在本仓库内由编码 Agent 完成，产物安装成图包。

## 架构

```
OpenClaw 聊天模型
  └─ 插件工具（dist/index.js）workflow_graphs / workflow_dispatch / workflow_task
      └─ A2A JSON-RPC（127.0.0.1:4621，Bearer token；未运行则自动拉起）
          └─ integrations/a2a/host.mjs        任务状态机 + 单活动任务约束
              └─ launch-child.mjs（通用启动器，每任务一个子进程）
                   chromium + 侧栏扩展 → 打开 targetUrl → 等待登录（登录后自动回到 targetUrl）→
                   startBridge → pairPanel → 预填字段 → 原生侧栏 → 监督 /api/state
                        └─ runtime/（快照）受限执行器 ⇄ 侧栏 ⇄ 原网页
workflow_dispatch 派发后在回合内轮询 GetTask 阻塞到终态（固定 600s 预算，不可由模型调小）：
终态即同回合返回结果；超时/用户停止则返回任务号与进度，回落到 workflow_task 手动查询
```

- `workflow_graphs`：列出已安装图与字段契约（必填、类型、可选值、中文 label）。模型据此知道要向用户问什么。多张图的描述都能匹配用户请求（如不同系统装有同名任务）时，工具描述与列表文案都要求模型先向用户确认是哪个应用，再派发指定的图——插件不做智能选图。
- `workflow_dispatch`：`{graph, fields, manual_fields?, defer_missing?, query?}`。Host 先校验字段（未知字段、类型、枚举、必填缺失都会以 rejected 任务返回并列出所缺项），通过后打开浏览器。**必填字段缺失时模型应回到对话向用户收集**。例外是用户的自填表述，两种形式都只认用户说过的话：用户**点名**某字段要自己在浏览器里填写时，模型把该字段名列入 `manual_fields`；用户**概括性**表示其余自己填写（"其他信息我自己填""剩下的我来"）时，模型置 `defer_missing: true`，本次派发仍缺失的必填字段全部视为用户自填，直接派发、不再逐项追问。两种自填派发后浏览器照常打开并预填其余字段，任务在点击"开始"后停在对应表单等用户接管补填（与运行中原有的缺字段接管语义一致）；自填声明逐字段/整体生效且经过校验：未知字段、派生字段、被图顶层 schema 强制必填的字段，以及没有任何自填表述覆盖的必填缺失，仍然拒绝。派发后工具调用**在回合内阻塞到任务终态**（固定 600s 预算）：终态立即同回合返回结果（任务一到终态就返回，不等到满）；超时或用户点停止时返回进行中的任务号与当前阶段，模型转告进度后结束回合。等待期间聊天不可输入（发送键变停止键）——用户此时通常正在浏览器里登录/点开始/补字段；点停止只中止等待，浏览器里的任务不受影响。轮询在插件侧进行（约每秒一次 GetTask），用户中止时任务号不丢失。等待预算刻意不做成模型参数：模型可能沿用会话历史里的旧取值，导致结果晚于回合结束到达。
- `workflow_task`：按任务号单次查询，是等待超时或用户中止后的手动兜底。人工接力可能很久，绝不假设完成；工具结果与描述都明确要求模型**转告用户后结束回合、等用户回复再查**——OpenClaw 在回合运行期间不接受用户回复，模型若在当前回合内反复轮询会让界面一直显示思考中、用户被迫手动停止后才能说话。

## 安装与使用

仓库内开发：

```sh
npm run plugin:pack                                  # 快照 runtime/ 进插件包（gitignore）
npm install --prefix plugins/openclaw/klein        # 安装插件依赖（playwright/ws/ajv/MCP SDK）
npm run plugin:build                                 # 快照 + tsc 编译 dist/
npm run plugin:test                                  # 图契约、A2A 协议、无头全链路测试
```

OpenClaw 侧安装插件目录 `plugins/openclaw/klein`（配置见 `openclaw.plugin.json`：`graphsDir`、`a2aPort` 默认 4621、`tokenFile`、`nodePath`）。插件脱离本仓库源码即可运行：运行时快照与图包都在插件目录内，外部参数只来自图包与 OpenClaw 配置。

**浏览器可见性**：浏览器由 A2A Host 在其所属的桌面会话中打开。若 OpenClaw 以服务或隔离会话的方式运行插件，窗口不会出现在当前桌面——任务会停在 `waiting_login`/`waiting_user` 而你在桌面上什么都看不到。解决办法：在自己的桌面会话预先启动 Host（`node integrations/a2a/host.mjs`，保持窗口开着），插件探测到同 token 的 Host 后直接复用，浏览器即开在你的桌面。

安装一个图（示例：Gitea 的 Issue 任务；`--target` 是登录后可达的任务页面）：

```sh
npm run graph:install -- examples/gitea --target http://127.0.0.1:3000/<owner>/<repo>/issues/new
```

`graphs/<name>/` 生成 `bundle.json` + `scenario.json`（targetUrl 与自然语言任务文案），是本机安装目录，不提交 Git。

## 两段式使用流程（以 Gitea Issue 任务为例）

1. **接入**（本仓库内，一次性）：用 web-app-workflow 接入目标应用，验收通过后 `npm run graph:install -- examples/gitea --target <任务页面 URL>`。
2. **派发**（OpenClaw 聊天）：用户说"帮我提两个 issue"→ 模型调 `workflow_graphs` 发现必填的标题字段缺失 → 追问 → 凑齐后 `workflow_dispatch`。若用户明确说"第二个 issue 的描述我自己填"，模型把该字段列入 `manual_fields` 直接派发，其余字段照常收集预填；若用户说"其他信息我自己填"，模型置 `defer_missing: true` 直接派发，所有仍缺失的必填字段都留给用户在浏览器里补。浏览器打开目标页面（首次需要用户手动登录一次，登录态保留在插件数据目录 `output/a2a/profiles/<origin>/` 的共享登录档案中，同一应用的所有任务图跨任务复用），侧栏回显参数，用户点击"开始"；缺字段时停在原网页人工接管、交还续跑。派发回合阻塞到终态：多数任务在回合内直接带回结果与回读证据目录，超时或中止时回落到 `workflow_task` 查询。

## 关键语义

- **登录**：手动完成，凭据不经过插件、不进消息/任务/工件。targetUrl 应为任务页面（登录后可达即可）；未登录时任务停在 `waiting_login` 阶段，聊天侧会提示用户去浏览器登录。启动器从首次重定向学到登录落地页，标签页自行离开落地页（登录提交后的应用跳转或用户手动导航）即视为用户已行动，随即由启动器把标签页导航回 targetUrl——应用登录后跳首页、不回原请求页（如登录后落在 `/home/{id}`）也能继续，无需用户手动点进任务页；若会话仍未生效会弹回登录页继续等待（重试有节流，不会打断正在输入的表单）。用户随时也可以自己导航到 targetUrl。登录档案按 targetUrl 的 origin 共享（`output/a2a/profiles/<origin>/`）：同一应用只需登录一次，直到服务端会话过期。无过期时间的会话 cookie（如 JSP 应用的 JSESSIONID）本会随浏览器进程退出被丢弃，启动器为此把活跃 cookie 罐快照到档案目录内的 `session-cookies.json`（与 Chrome 自身 cookie 库同级的用户数据，gitignore，不进日志/任务/工件），每次启动时回放；快照每 10 秒及正常关闭时更新，服务端会话过期时照常回到登录页重新登录。
- **单活动任务**：侧栏扩展与本地桥接固定端口配对，整机同一时间只允许一个进行中的任务（第二个派发返回 `scenario_busy`）。
- **浏览器资源释放**：新任务派发前，Host 先以优雅关停结束已完成任务保留的浏览器窗口，并确认固定桥接端口与共享登录档案确实已释放（Chromium 退出前独占持有档案 `lockfile`，端口同理）；仍被占用（残留窗口、仍在退出的启动器）时派发以 `browser_busy` 拒绝并给出指引，而不是让新任务在用户登录后死于端口占用或档案锁。启动器内对这两种占用也分别以 `bridge_port_busy`、`profile_busy` 停止并说明原因。
- **完成后收起窗口**：任务到达 COMPLETED 后，保留的浏览器窗口自动最小化到任务栏——结果与回读证据已随回合返回聊天侧，窗口仅备事后查看，用户随时可从任务栏恢复，Host 在下次派发时照常自动关闭它。失败 / `RECOVERY_REQUIRED` 的窗口保持可见等人工核实现场；无头运行无窗口可收；最小化失败（个别窗口拒绝收起）只记为装饰性失败，不影响终态上报。examples 的 `npm run demo:*` 演示不收起窗口（用户当场观看）。
- **窗口最大化且视口跟随**：任务浏览器以最大化打开，页面视口跟随 OS 窗口（共享 `sidebarLaunchOptions`：`viewport: null` 禁用 Playwright 默认的 1280×720 视口仿真并加 `--start-maximized`）——用户手动最大化或调整窗口时页面照常重排铺满，而不是停留在固定视口尺寸周围留白。无头运行保持默认视口（确定性页面尺寸）。
- **主机身份**：agent card 携带 host 进程 pid 与 token 指纹（sha256 前 12 位，仅 loopback 可见）。插件在调用前核对指纹：端口被遗留 host（如手动调试 `node integrations/a2a/host.mjs` 后未退出）占用、或 token 文件在 host 启动后被重建时，直接报出占用进程 PID 与处理办法，而不是每次调用收到裸 401。手动调试完请结束该进程。
- **开始权**：预填只写入侧栏折叠编辑器，从不代替用户点击"开始"；提交与交还语义沿用 Runtime（人工先结清并回读、不重复写）。
- **自填字段（manual_fields / defer_missing）**：必填字段默认必须在对话中收集；只有用户的自填表述才能改变这一点——点名式（"数量我自己填"）把该字段列入 `manual_fields`，概括式（"其他信息我自己填"）置 `defer_missing: true` 把所有仍缺失的必填字段整体延迟。声明经过校验（未知/派生/顶层强制必填一律拒绝；没有自填表述覆盖的必填缺失仍然拒绝），任务视图（`deferred`）与侧栏就绪提示都会写明哪些字段等用户补填；存在自填声明时，侧栏任务说明与聊天提示还会列出本次未提供、可自行补充（留空则不填）的可选字段（任务视图 `open`）。缺字段停表单、接管补填、交还核验的语义与运行中缺字段完全一致。
- **诚实上报**：`RECOVERY_REQUIRED` 映射为 failed，并依据事件区分"已观察到业务写入/未观察到业务写入"；Host 重启会把孤儿任务标记 `host_restarted`，提示核实而不是假设。任务失败作为**正常工具结果**返回（失败信息放在 `details.failure` 而非 `details.error`）：OpenClaw 会把 `details.error` 非空的结果判定为工具错误并终止回合，导致助手不向用户解释失败；正常结果让模型读到失败原因并转告用户（结果文本同时指示模型在用户核实前不要重复派发）。失败后浏览器页面已交还用户核实（遮罩降级为提示条，不拦截输入）。
- **回合阻塞到终态**：`workflow_dispatch` 的等待在工具调用内完成（插件侧每秒轮询 GetTask），终态即返回——用户不需要再说"完成了查结果"。预算固定 600s（与宿主登录超时一致，工具声明了相应的执行超时），**不是模型参数**：模型可能沿用旧会话历史里的取值把等待调小，结果晚于回合结束到达。等待覆盖全流程：打开浏览器、人工登录、用户点开始、执行与回读——首次登录或长人工接力可能超窗，此时返回任务号回落到 `workflow_task` 手动查询。用户在等待期间点停止：中止的只是回合内等待（AbortSignal 立即生效、任务号保留在返回里），浏览器里的任务继续跑。宿主若配置了回合级超时（`agents.defaults.timeoutSeconds`）小于等待预算，需放宽该配置，否则回合会被宿主先掐断。
- **编译边界**：对未安装的图返回 `graph_not_installed` 与指引；插件不内嵌 Compiler/Adaptation，也不引入 LLM。

## 测试与边界

`npm run plugin:test` 覆盖：图目录契约与字段校验（含 `manual_fields` 自填声明的逐字段校验与 `defer_missing` 概括性自填的整体展开，fixture 图）、A2A 协议（卡片/鉴权/拒绝形状/去重/占用）、无头全链路（派发到侧栏预填、点开始到 COMPLETED 的真实浏览器 fixture 验收，含"自填字段派发 → 停表单 → 接管补填 → 交还核验完成"与"概括性自填派发（defer_missing）→ 全部缺失必填字段延迟"，以及登录门 fixture：未登录访问 target 被重定向到登录页、登录后落首页不回原请求页，启动器自动把标签页带回 targetUrl），以及共享登录档案与派发前释放确认（同应用多图共用同一档案、桥接端口或档案被占时以 `browser_busy` 拒绝、外部浏览器退出后派发恢复）；回合阻塞的终态轮询有独立单测（终态即返不陪跑、预算用尽返回进行中视图、用户中止立即停止且任务号保留、瞬时查询失败继续等待），完成后窗口最小化同样有单测（completed 收起、恢复现场保留不收、最小化失败不破终态上报；`minimizeWindow` 的窗口状态转换在仓库 `tests/launcher.test.mjs` 以无头 Chromium 验证）。浏览器 fixture 不算新网站验收；真实第三方应用验收仍在仓库 examples 内完成。已支持边界同 [Runtime](../runtime/README.md)：单 tab、同 origin、有限 DAG。
