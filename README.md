# Klein（拓镜）

把真实 Web App 的源码和业务需求交给编码 Agent，生成可执行、可在原网页人工接管并交还续跑的 Runtime。

仓库只维护一条 **Compiler → Adaptation → Runtime** 链路。Compiler、模型适配、确定性执行器和 Docmost / Gitea / Plane 示例都在本仓库中，无子模块、无外部代码依赖。

## 如何接入一个网站

在本仓库内向 Agent 提出请求：

> 用 web-app-workflow Skill，把 `../my-web-app` 接入 Runtime。任务是创建项目，再为项目创建任务；已知信息自动填写，缺信息时留在当前网页交给我接管。已有实例是 `http://localhost:3000`，登录配置在 `.local/my-web-app.json`。

最低输入是 **源码位置＋自然语言任务**。Agent 负责环境发现、工具选择、任务图、页面探查、模型适配和真实验收；仅无法发现的账号、访问权限或业务决定需要用户补充。入口见 [Skill](skills/web-app-workflow/SKILL.md)，完整方法见 [Workflow](docs/WORKFLOW.md)。

## 三个部分

| 部分 | 输入 | 输出 | 使用 LLM |
| --- | --- | --- | --- |
| [Compiler](compiler/README.md) | Web App 源码、Agent 审查的任务图；打包时加入页面绑定 | 工具目录、已校验节点/依赖/字段策略、自包含 bundle | 静态提取与校验不使用；任务拆解由编码 Agent 负责 |
| [Adaptation](adaptation/README.md) | 完整任务图、工具目录、真实页面与响应结构证据 | Agent 原始响应、每个节点的页面绑定、校验报告 | 由执行 Skill 的 coding agent 完成 |
| [Runtime](runtime/README.md) | bundle、已登录 tab、结构化用户参数 | 页面操作、逐节点结果、接管续跑、官方回读与持久化记录 | 不使用 |

Compiler 的最终打包在 Adaptation 校验通过后执行。Runtime 直接执行数据任务图，不生成应用专用类，也不默认选择某个网站。

## 安装与运行

需要 Node.js 24+、Python 3.11+、npm。新网站接入需要具备源码读写、命令执行和页面探查能力的 coding agent。Adaptation 使用 `prepare → Agent 生成响应 → finalize` 流程，由程序统一校验和构建，详见 [适配入口](adaptation/README.md)。

```sh
npm ci
npm run setup
npm run browser:install
npm test
npm run test:compiler
npm run check
```

Python 不在 PATH 时设置 `COMPILER_PYTHON`。交互默认 Microsoft Edge 原生侧栏；设置 `BROWSER_CHANNEL=chromium` 可使用 Chromium。安装扩展、连接已有标签页见 [Edge 指南](docs/EDGE_SIDE_PANEL.md)。

按照 [Docmost 指南](examples/docmost/README.md) 准备实例和登录配置后：

```sh
npm run demo:docmost
```

Docmost 示例流程：读取上下文 → 创建第一个空间 → 创建第二个空间 → 回读核验。第一个空间信息完整时自动完成，第二个空间缺描述时停在已填写的原表单。用户可以补充后交还，也可以自己保存。运行已保存的包不需要模型或 Compiler。

[Gitea 示例](examples/gitea/README.md) 使用相同执行器创建修复 Issue 和回归验收 Issue，缺正文时在原编辑器接管；覆盖 multipart 表单、页面导航和官方 HTML 回读。准备实例后运行 `npm run demo:gitea`。7 类真实场景通过，17 条测试记录经过独立 SQLite 核验。

[Plane 示例](examples/plane/README.md) 创建项目，再将新项目 ID 传给迭代创建；缺迭代目标说明时停在已填好的原表单。覆盖动态父子页面和原 React Hook Form 的对象/null 状态。准备实例后运行 `npm run demo:plane`。静态源码提取的继承调用限制、真实失败与修复均保留在示例中。

编译通过的运行包与图包可分别经 [DeepSeek Harness 插件](plugins/dsh/README.md)与 [OpenClaw 插件](docs/OPENCLAW_PLUGIN.md)在聊天中运行，运行逻辑两者一致。用户类型与两类功能的关系见文末 [用户与功能](#用户与功能)。

## 仓库结构

```text
compiler/          源码分析、唯一构建入口 build-runtime.mjs、安装器
adaptation/        唯一适配入口 run.mjs、Agent 生成规则、响应契约与证据校验
runtime/           唯一服务 server.mjs、任务图执行器、浏览器驱动、状态库、侧栏扩展与配对桥接
examples/docmost/  源码快照、部署、任务图、证据、一个运行包、启动和验收
examples/gitea/    Gitea 源码范围、部署、任务图、模型提案、一个运行包和验收
examples/plane/    Plane 项目/迭代源码范围、任务、原始提案、一个运行包和验收
plugins/dsh/       DeepSeek Harness 插件（聊天工具、浏览器与引擎生命周期、侧栏面板；站点包为 gitignore 的本机交付物，公开部分仅 sites.example/ 模板）
plugins/openclaw/  OpenClaw 插件源码（A2A host、通用启动器、工具面；运行时快照与图包为 gitignore 的本机安装产物）
tests/             当前链路的构建、适配、浏览器、协议和状态库测试
docs/              完整 Workflow 与验收记录
skills/            编码 Agent 的接入工作流
```

安装副本写入被 Git 忽略的 `runtime/installed/`，每个示例只提交一份运行包。本仓库以 [Apache-2.0](LICENSE) 发布，版权归北京通明湖信息技术应用创新中心所有（见 [NOTICE](NOTICE)）；来源见 [PROVENANCE](PROVENANCE.md)，随仓库分发的第三方源码快照及其许可证见 [第三方说明](THIRD_PARTY_NOTICES.md)。

## 能力与下一步

支持多个读写节点、依赖传参、条件分支、同站点多页面、受控 React／原生表单，以及文本、数字、布尔、选择框和 JSON 控件；原生 select 字段可按选项文本（`by: "label"`）签约，字段值是人类可读标签，线上值仍取选项 value。按任务为字段声明 required、confirm、optional、default、derived 策略；缺信息时保留前序结果，人工保存后不重复提交。

支持 JSON 回执、`navigation: "document"` 写入的 30x 重定向最终 URL 回执、multipart 与原生 urlencoded 文本表单（含隐藏的原生字段契约）、官方 HTML 字段回读（含行号寻址与**分页列表的内容寻址扫描**——无搜索接口的应用里按"第 N 行/名称为 X"定位列表行，走完列表声明的全部页并要求全局唯一匹配），有源码和现场证据的编辑器 getter/setter、React Hook Form 状态字段，`ajax-button` 驱动——表单从不原生提交、由原页面点击处理器发起 AJAX 请求的页面（如 jQuery `$.ajax`／XHR JSON），以及**无字段动作写**（如删除：`form` 为已取证的确认对话框容器，点击触发的 GET 导航写由目录显式标记 `effect:"write"`，写后以缺失回读 `verify.absent`——列表重扫仅接受零匹配——证明删除完成）；入口绑定支持有序多步导航（展开分组、加载组件、打开模态框，含打开确认对话框）。当前边界是单 tab、同一 origin、有限 DAG；跨站、循环、文件上传、响应体为 HTML 的写入回执及崩溃自动续跑仍需扩展。任务图和业务语义仍由接入 Agent 分析审查，不能声称静态 Compiler 自动理解任意任务。真实第三方应用验收目前是 Docmost、Gitea 与 Plane；其他协议形状的浏览器 fixture 不算新网站验收。用户交互宿主是浏览器原生侧边栏扩展（MV3 `chrome.sidePanel` + `chrome.debugger` 单 tab 附加 + 本地配对桥接），不再另开控制台网页，也不开放远程调试端口；无头自动测试用同一扩展以普通标签页形态驱动。

下一步继续尝试更多真实 Web App，在新的交互方式中发现问题并修复，扩大共享驱动和证据校验的覆盖范围，提高整个 workflow 和 Skill 的泛化性。已知失败和验证范围见 [验收记录](docs/VALIDATION.md)。

## 用户与功能

本仓库面向两类用户、提供两类功能。功能与用户的关系如下：

| | **编译**（生成工作流） | **运行**（在聊天中执行工作流） |
| --- | --- | --- |
| 前提 | 具备目标 Web App 的源码读写、命令执行与页面探查能力 | 无需源码；持有已编译的运行包或图包，以及目标站点的登录账号 |
| **有源码的用户** | ✓ 使用 | ✓ 使用 |
| **无源码的用户** | — | ✓ 使用 |

**编译**指 Compiler → Adaptation 的接入过程：由编码 Agent 读取源码与自然语言任务，生成任务图、页面绑定与响应契约，经真实验收后产出运行包或图包。入口是 [Skill](skills/web-app-workflow/SKILL.md)，完整方法见 [Workflow](docs/WORKFLOW.md)。

**运行**指在聊天宿主中执行已编译的工作流。两个宿主的运行逻辑完全一致：聊天模型负责理解请求与收集字段，插件负责打开浏览器、预填字段、监督执行；缺业务值时停在原网页等待人工接管，写操作经官方接口回读核验。两者的区别仅在宿主与交付物形态：

| 宿主 | 插件 | 交付物 | 文档 |
| --- | --- | --- | --- |
| DeepSeek Harness（dsh） | [plugins/dsh/](plugins/dsh/README.md) | 站点包（`site.json`、bundle、适配层、演示数据脚本） | 安装、账号配置、使用与排错 |
| OpenClaw | [plugins/openclaw/klein/](docs/OPENCLAW_PLUGIN.md) | 图包（`bundle.json`、`scenario.json`） | 构建打包、安装图包、派发语义 |

编译产物由有源码的用户交付给无源码的用户；后者全程不接触 Compiler、Adaptation 与源码。
