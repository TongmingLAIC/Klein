# 从 Web App 到可直接使用的 Runtime

仓库只有这一条执行链路。任务图使用 `mcp.workflow/2` 数据协议；正式入口是 `compiler/build-runtime.mjs`、`adaptation/run.mjs`、`runtime/server.mjs`。所有网站复用同一个执行器。

## 用户输入与交付

用户给 **Web App 源码位置＋自然语言任务**，可补充部署地址、登录配置和约束。编码 Agent 探查源码与真实页面，生成任务图和证据，调用 Adaptation，完成安装与真实验收。用户无需手写下面的 JSON；它们是可以审查、修改、版本化的中间产物。

| 阶段 | 输入 | 输出 | 处理方式 |
| --- | --- | --- | --- |
| Compiler | 源码提取的工具目录、Agent 审查的业务任务图 | 全部节点、依赖、参数引用、字段 schema、缺信息策略、回读条件 | 确定性校验；不再静默丢弃额外步骤 |
| Adaptation | 完整任务图、工具目录、各页面与响应结构证据 | 每个节点的驱动、页面入口、表单与字段绑定、证据引用 | 当前 coding agent 提案＋程序校验 |
| Runtime | bundle、已登录 tab、结构化用户参数 | 页面变更、逐节点结果、接管与交还、官方回读、SQLite 记录 | 无 LLM；解释执行已校验的任务图 |

Compiler 在 Adaptation 校验绑定后执行最终打包，输出自包含 `mcp.runtime/2` bundle、内容哈希和构建报告。

源码提取 CLI 在 `compiler/cli.mjs`。工具目录中 POST 读取接口需要由 Agent 对照源码明确标为 `effect: "read"`；不能仅凭 POST/GET 名称猜测业务语义。任务字段 schema 和业务步骤由 Agent 结合源码审查，不能声称全部由静态分析器自动发现。模型的页面绑定提案不能改变这些步骤或字段策略。

## 任务图协议

唯一构建入口是 `compiler/build-runtime.mjs`。节点可以是 `read` 或 `form`，任意数量、串行拓扑执行；不并行操作同一浏览器。循环、重复 ID、未知工具、未知配置、非祖先引用和不支持的节点类型在构建时拒绝。

以下是一个表单节点的完整形状；它可以出现在多节点任务图任意位置：

```json
{
  "id": "ticket",
  "type": "form",
  "tool": "tickets.create",
  "depends_on": ["project"],
  "fields": {
    "projectId": {"schema": {"type": "integer"}, "intent": "required"},
    "title": {"schema": {"type": "string", "minLength": 1}, "intent": "required"},
    "description": {"schema": {"type": "string"}, "intent": "confirm"}
  },
  "input": {
    "projectId": {"from": "project", "path": "/id"},
    "title": {"from": "input", "path": "/title"},
    "description": {"from": "input", "path": "/description"}
  },
  "arguments": {"body": {"from": "fields", "path": ""}},
  "verify": {
    "tool": "tickets.read",
    "arguments": {"id": {"from": "receipt", "path": "/data/id"}},
    "pointer": "/data",
    "equals": {"projectId": "/projectId", "title": "/title", "description": "/description"},
    "partial": ["severity"]
  },
  "output": ""
}
```

完整任务图包含 `schema: "mcp.workflow/2"`、`id`、`input_schema`、`nodes`。顶层输入 schema 可允许缺失业务字段，让节点根据策略接管；不要把所有字段都放进顶层 `required`，导致接管前就拒绝请求。声明了 `default` 的顶层参数在调用方省略时应用该默认值（与字段 intent `default` 同一“图中显式声明且通过 schema”的语义；显式 `null` 仍按 schema 拒绝，无默认值的缺失仍交给节点字段策略），适合“没说就用默认对象”这类可声明的业务缺省。

表达式没有任意代码执行：`{"literal": value}`、`{"from": source, "path": "/json/pointer"}`、`{"object": {key: expression}}`、`{"array": [expression]}`。`source` 可以是 `input` 或祖先节点 ID；表单的工具参数还可引用 `fields`，回读参数可以引用 `receipt`。节点输出指向原始响应的 `output` 指针；表单输出基于通过校验的官方回读记录。不存在的上游输出报错，不能冒充用户缺失输入。

`verify.equals` 把每个表单字段绑定到官方回读记录的指针上逐值比对；全部字段必须出现在 `equals` 或显式 `partial` 列表中。`partial` 声明官方读面不覆盖的字段（例如仅作为服务端分类、任何页面都不回显的输入）：其写入仍按实际请求核对，读回校验显式降级，由接入 Agent 在证据审查中说明并宜以独立审计（如只读数据库）补证；这不是静默漏验通道，未声明的字段缺失依旧在构建时拒绝。

删除这类**无字段动作写**也有完整契约：写工具只有路径参数（无 body/query/native_fields）时，表单节点的 `fields`/`input` 可为空，绑定必须用 `ajax-button`——`form` 是已取证的动作容器（如确认对话框，页面可能根本没有 `<form>`），提交就是点击已取证的触发元素。工具目录中由接入 Agent 对照源码显式标记 `effect: "write"` 的 GET 导航写（如删除链接 `window.location.href`）允许作为表单节点的工具；未标记的 GET 一律按读处理，显式标记写的工具同时被读节点、回读与身份绑定拒绝——GET 外表不等于安全，写语义必须由人审查声明。删除的官方回读是**缺失验证**：`verify.absent: true` 要求回读工具是分页扫描，写入完成后引擎重扫列表，仅接受走完声明页后的 `SCAN_MATCH_NOT_FOUND`——行仍在、同名歧义或传输错误都零通过停止；此时 `equals`/`partial` 必须为空，节点输出取写入回执。

只读节点需要 `tool`、`arguments` 和可选 `output`。请求映射沿用 Compiler 目录的 `method/path/body/query` 与 `{"arg":"参数名"}`；支持 GET、POST、PUT、PATCH、DELETE，路径参数和查询参数按值编码。写请求仍只能由原页面提交。可用条件是 `when: {value: expression, equals: value}` 或 `when: {value: expression, exists: true}`；条件不满足的节点标记为 skipped，不报告成已执行。

字段策略明确区分：

| intent | 缺输入时 |
| --- | --- |
| required | 先填已知值，随后请求用户补充；值的有效性由 schema 决定 |
| confirm | 即使页面允许为空也需用户给值或明确确认；适合描述、通知决定等 |
| optional | 任务允许省略，接受页面当前合法值；不是系统自动推断的默认策略 |
| default | 使用图中显式声明且通过 schema 的 `default` |
| derived | 读取原页面回调派生的值，不接受用户输入覆盖 |

`false`、`0`、`null`、空字符串与缺失值分开处理。通过 JSON 控件绑定可以保留对象、数组和 null；数字、布尔、文本、单选及多选控件各有 codec。不支持的控件不能悄悄转成字符串。

## 绑定与证据

`mcp.bindings/2` 有一项 `identity: {tool, arguments, pointers}` 和按节点 ID 索引的 `nodes`。读取节点声明 `page.path`；表单节点还声明：

- `driver`：`controlled-react`、`native-form` 或 `ajax-button`。
- `page.path`、可选 `page.open`：导航到页面、打开表单。`open` 仅用于入口，不能绑定业务提交按钮；可为单个选择器或按顺序点击的选择器列表（展开侧栏分组、加载页面组件、打开模态框等多步入口），每个选择器都必须来自现场 entrances 证据。路径允许 `{名称}`，从已解析字段或当前节点的工具参数取值；工具参数可以引用祖先输出，因此可进入刚创建对象的子页面。入口应在数据加载完成后仍可见，不能只采集加载占位状态。
- `form`、`fields`：DOM 选择器；字段含 `codec` 与 React `change: "event" | "value"`。原生 `select` 字段可声明 `by: "label"`：字段值是选项文本，Runtime 按文本精确匹配选中选项、把选中项的 `value` 属性写入请求体，回读按标签比对；标签不存在、多选控件、React 字段或被页面路径占位符引用时显式拒绝。
- 可选 `submitter`：原生 HTML 表单的提交按钮，必须是采集到的**表单内**按钮（`requestSubmit` 拒绝表单外元素，校验为 `SUBMITTER_EVIDENCE_REQUIRED`；保存按钮在表单外时省略 `submitter`）。`ajax-button` 必填 `submitter`，指向已取证的触发元素：表单从不原生提交，由原页面点击处理器收集字段并发起请求（如 jQuery `$.ajax`／XHR JSON）；证据采集提供 `triggers` 候选，模型必须复制已观察的选择器。无字段动作节点（如删除）页面上可能没有任何 `<form>`：`form` 改为已取证的动作容器（采集器 `containers` 候选，如 layer.confirm 对话框），`submitter` 仍是唯一写触发元素，`page.open` 只承担打开对话框的入口点击——写入只可能由 `submitter` 发起。
- 可选 `navigation: "none" | "same-document" | "document"`：保存后的导航方式。原地保存无需强制 receipt URL；业务结果由官方读取核验。

原生编辑器可使用字段级 `widget: {path, read, write, container}`：`path` 是从控件 DOM 元素出发的有限属性名数组，`read/write` 是已存在的方法名，`container` 证明编辑器容器可见。通过原页面实例 getter/setter 读写编辑状态，不注入代码。采集器接收 Agent 对照源码指定的候选方法，在现场核实存在性；模型必须复制已观察的绑定。不能据此推断任何富文本/画布都支持。

React Hook Form 可声明 `form_state: "react-hook-form"`，为没有普通文本控件的字段绑定 `{ "state": "字段名", "codec": "json" }`。共享驱动从原表单最近的 FormProvider/useForm ref 获取 `getValues/setValue`，保留对象和 null，提交仍调用原表单回调。缺失或歧义控制器即停止；不接受任意属性路径和注入函数。采集器通过 `formStates` 验证真实控制器，证据只保存字段名和类型。业务请求的所有字段仍须纳入契约，不能因字段没有 DOM input 而漏掉。

工具请求可增加 `encoding: "form-data"`、`native_fields`。业务字段在 `body` 中映射，原生隐藏字段声明固定 `literal`，认证字段声明 `opaque: true`；`native_fields` 同样适用于不带 `encoding` 的原生 urlencoded／JSON（字符串值）写请求。提交前检查隐藏值及字段集合，实际请求再次核对，拒绝重复字段、附件和未声明字段；只规范化 CRLF/LF，不任意 trim。认证值始终由原页面生成，不进入参数和日志。

读取请求可声明 `response: {format: "html", fields: {...}}`，每项通过唯一 `selector` 取 `textContent` 或 `attribute`，可转整数或规范化换行；不执行 HTML。服务端渲染列表可按行号寻址：字段声明 `index: {arg: 参数名}` 时取该 selector 的第 N 个匹配元素（1 基，与页面自身渲染的行编号一致），N 在读取时从工具参数解析（可引用输入或祖先输出，用于“列表第 N 行”这类调用方语义）；声明 `index` 的字段跳过唯一性检查，越界停止，静态的第 K 行需求仍用选择器内的 `:nth-child` 表达。没有搜索接口的服务端分页列表可改声明 `response.scan`（与 `fields` 互斥，且扫描工具必须是 GET、不带 body/query）：`row` 行选择器、`criteria` 内容判据（每项 `{arg, cell?, attribute?, equals: true}`，needle 从工具参数在请求时解析，缺参判据不参与，多个判据须在同一行同时成立；`equals` 两端去空白），`pages` 从首页文本提取列表自己声明的总页数（pattern），引擎按页号参数（`page`）走完全部页（`max` 可收紧默认 100 的上限，超出按 `SCAN_PAGES_EXCEEDED` 停止），对匹配行按 `fields`（`cell`/`attribute`/`pattern`/`type`，相对匹配行取值）投影，要求全局唯一：零匹配 `SCAN_MATCH_NOT_FOUND`、多匹配 `SCAN_MATCH_NOT_UNIQUE`、无有效判据 `SCAN_CRITERION_MISSING`，全部零写入停止——不存在“猜一行”。JSON 回执可通过同一 `fields` 规则用 `pointer`、限定路由的 `pattern` 捕获 ID。`navigation: "document"` 的表单写入若以 30x 重定向应答，回执由同源重定向链的最终 URL 合成为 `{redirect: 路径}`，经同一 `pointer`/`pattern` 规则捕获新对象 ID；跨源重定向或重定向链失败不作为回执，按未知写停止恢复。回读使用浏览器现有登录会话、禁缓存、禁重定向；缺失/重复选择器及回执路由不匹配都停止。响应体为 HTML 的写入回执尚不支持，构建时拒绝。

`adaptation/run.mjs` 提供 `collectGraphPage`、`responseShape` 和 `probeControls`。Agent 为应用编写登录和只读取证准备脚本；证据必须覆盖每个节点、身份接口和官方读取结果。采集器不收集输入值、cookie 或认证 header。模型会看到源码片段，准备时需检查源码中的秘密。`probeControls` 在真实表单页做只读控件行为探测（从不按 Enter、不提交、不导航）：对每个文本类可编辑字段记录脚本化赋值（与 Runtime fill 完全同法）在控件关闭（焦点仍在字段上按 Esc，即保存点击造成的同一种关闭）后是否保留、被重写的字段再以真实键入探测一次；对页面真实保存按钮记录其在表单内外，以及聚焦各字段是否会打开遮挡保存按钮的浮层、以何种方式关闭（Esc/blur）。验收脚本应从探测证据推导人工输入策略（如逐键输入、保存前关浮层），而不是通过失败场景重新发现控件怪癖；探测无法恢复表单时按失败停止。

Adaptation 拒绝遗漏节点、未观察到的选择器、缺失回调、错误身份/记录指针和不存在的证据引用。源码与业务语义仍需要 Agent 审查；程序校验不等于证明任意提案正确。`needs_evidence` / `unsupported` / 失败均保存；补证据或修改提案后新建目录重跑，不覆写旧提案冒充首次成功。准备阶段应在取证前用同一套 `validateGraph` 自校验任务图，并对 HTML 回读投影做行存在/行缺失双形态验证，把协议与投影缺陷挡在取证与生成花费之前；生成响应后、提交 `finalize` 前，Agent 应先以请求包自带的响应 schema 与同一套程序校验本地预检响应，结构缺陷不消耗一次 finalize。

唯一适配入口分为 `prepare` 和 `finalize`。前者生成自包含请求包，固定任务图、目录、证据、生成规则与响应 schema；当前 coding agent 读取请求并生成响应，后者核对请求 ID/哈希并继续证据校验与构建。Agent 的模型、会话和用量只能如实自报，未知填 null；提案重放与测试分别标记 replay/test。完整契约见 [Adaptation](../adaptation/README.md)。

## 构建、安装、启动

已审查图和证据准备完成后，Agent 内部运行：

```sh
node adaptation/run.mjs prepare workflow.json catalog.json evidence.json output/adaptation
# 当前 Agent 读取 output/adaptation/request.json，分析后写出 output/adaptation/response.json
node adaptation/run.mjs finalize output/adaptation --response output/adaptation/response.json
node compiler/install-runtime.mjs output/adaptation/package
```

`prepare` 成功只表示等待 Agent 响应；`finalize` 成功只表示候选校验通过。改输入必须重新 prepare，每个目录只允许一次 finalize，旧请求/响应与失败报告保留。Runtime 安装后还需按下文验收。

若只是重建已保存、已审查的绑定，可直接调用同一链路的构建阶段，不需要再次生成提案；这不算一次新的 Adaptation：

```sh
node compiler/build-runtime.mjs workflow.json catalog.json bindings.json output/package
```

安装产物在 `runtime/installed/<workflow-id>/bundle.json`。运行包是数据，使用通用任务图解释器，不生成应用专用类。安装副本是本机产物，不提交 Git。启动时传 `COMPILER_BUNDLE`，或使用原来的 `startRuntime({compilerBundle, browser, targetUrl, ...})`。HTTP 不接收任意文件路径。同一运行包也可经 [OpenClaw 插件](OPENCLAW_PLUGIN.md)安装成图包，由聊天侧通过 A2A 派发执行。

```sh
# 设置 TARGET_URL、CDP_ENDPOINT、COMPILER_BUNDLE、RUNTIME_DATA_DIR 后
node runtime/server.mjs
```

用户宿主是浏览器侧边栏扩展：启动器在本地起配对桥接（`runtime/bridge.mjs`），扩展后台只对用户选中的 tab 附加 `chrome.debugger`，Runtime 子进程经桥接的受限虚拟 CDP 端点连接该 tab——浏览器不再开放远程调试端口。侧栏面板以自然语言展示任务说明与参数（示例文案由启动器传入，缺省回落到工作流描述与字段 `title`），原始 JSON 编辑折叠为高级项并容忍删行留下的尾逗号，缺少的字段在原网页由人工补齐；任务完成后不显示原始结果 JSON，改为启动器传入的完成文案（缺省为通用完成提示），同时移除页面输入遮罩并解除扩展对该标签页的调试附加——页面立即交还用户自由操作，面板保留最终状态（`RECOVERY_REQUIRED` 仍保持调试附加与监督，页面同样交还用户，遮罩降级为不拦截输入的提示条）；正式启动器配对后自动点击进入原生侧栏，自动测试以普通标签页形态驱动同一面板。MCP 端点提供 `workflow.start`、`runtime.inspect`、`runtime.request_takeover`；节点内部按 Compiler 工具契约调用原生页面或读取接口，事件记录工具与参数。参数中不得包含认证凭据。

示例默认使用 [Edge Side Panel](EDGE_SIDE_PANEL.md)，通过限定标签页的扩展桥接接入相同 Runtime，侧栏与原网页并排显示；自动回归以无头方式驱动同一扩展，没有第二套执行器。侧栏不改变 bundle、字段策略或接管语义。

## 执行与接管语义

每个节点先绑定对应页面；保留已完成输出，再执行后继。字段缺失时停留在当前原页面，已经填好的值保留，前面的节点不会重做。用户也能在运行中请求接管，当前在途写入结清并验证后，在下一次可接管的表单写入之前停下。

人工控制期间不允许 Runtime 自动提交。交还检查 handoff ID、状态版本、页面身份、文档和字段，结清已经发起的提交。`native-form` 的人工快照同时监听 submit 事件与 capture 阶段点击：脚本化保存（如 jQuery `$form.submit()` 调原生 `form.submit()`，不触发 submit 事件）仍能在点击时刻捕获字段值；点击本身不计为提交意图，真实 submit 事件会覆盖点击快照。如果用户已手动保存，核对请求与官方回读后继续，不再次创建。用户没修改的缺失字段仍需补充，或显式选择“确认当前内容并交还”。重复交还返回已记录结果。

写入前持久化 action；回执、字段、身份或回读不确定时进入 `RECOVERY_REQUIRED`，停止后续节点。进程重启后拒绝自动续写，需审查已有业务结果。SQLite 持久化不代表已经实现崩溃自动恢复。

## 已验证与边界

真实第三方应用：[Docmost 四节点示例](../examples/docmost/README.md)、[Gitea Issue 示例](../examples/gitea/README.md) 与 [Plane 示例](../examples/plane/README.md)。Gitea 验证了原生 multipart、编辑器方法绑定、完整页面导航、HTML 身份与业务回读；Docmost 与 Plane 验证了受控 React 表单、React Hook Form 状态字段、动态父子页面和官方 JSON 回读。`ajax-button` 驱动与有序多步入口、整页直达的 `native-form`（urlencoded 原生提交与 30x 重定向 URL 回执）、select `by:"label"` 键控、无字段动作写与缺失回读验证由浏览器 fixture 回归覆盖（`tests/ajax-button.test.mjs`、`tests/native-submit.test.mjs`、`tests/delete-action.test.mjs`）；fixture 不算新网站验收。

当前是可复用的有边界协议：单个已登录 tab、同一 origin、有限 DAG；没有跨站身份路由、循环、运行时自然语言规划或崩溃自动续跑。支持 JSON 接口/回执、multipart 与原生 urlencoded 文本表单（含原生隐藏字段契约）、HTML 白名单读取（含 `index` 行号寻址与 `response.scan` 分页列表内容寻址扫描）、`ajax-button` 点击触发的原页面 AJAX 写入、`navigation: "document"` 写入的 30x 重定向 URL 回执、原生 select 的 `by: "label"` 键控字段、顶层输入 schema 的 `default` 缺省应用、官方读面缺失字段的 `verify.partial` 显式降级、无字段动作节点（删除类点击触发写，`form` 为已取证动作容器）及其缺失回读验证 `verify.absent`（写后重扫仅接受 `SCAN_MATCH_NOT_FOUND`），以及接入 Agent 显式标记 `effect:"write"` 的 GET 导航写（未标记 GET 一律按读，标记写的工具被读/回读/身份拒绝）；文件上传、响应体为 HTML 的写入回执、复杂富文本/画布、自定义选择器组件、Vue 等驱动需增加相应实现和验证。原生表单驱动支持 `requestSubmit`，不意味着任意传统 HTML 网站的响应协议都已接通。React 私有回调或原生编辑器方法改变时显式失败。

Gitea 也暴露了源码提取边界：通用 fetch 包装与 Go 服务端模板不能仅凭静态 JavaScript 完整还原。公共 `collectNativeFormSource` 可把真实表单投影成无值、无隐藏字段的结构 HTML，继续交给 Compiler 提取候选；编码 Agent 仍需对照源码补全请求、验证与策略，并记录人工审查内容。这项辅助输入不能被报告为纯源码编译成功。

源代码提取、任务分析、证据准备仍由接入 Agent 完成；不是提供任意源码后由一个静态 CLI 无人审查地完成所有网页接入。以后新增应用优先扩展共享协议和驱动，避免把应用字段、路由和步骤写回共享 Runtime。
