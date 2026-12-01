# Runtime

唯一启动入口是 `server.mjs`，唯一执行器是 `engine.mjs`。启动必须明确指定 bundle，不根据应用名称选择类或回退到 Docmost。Runtime 不调用 LLM、不加载 Compiler、Adaptation 或 Web App 源码。

交互示例默认由 [Edge Side Panel](../docs/EDGE_SIDE_PANEL.md) 控制。`bridge.mjs` 将选中标签页的 CDP 与侧栏动作转接到同一个 server，不执行应用业务逻辑。扩展不需要 Compiler 源码或模型。

设置 `TARGET_URL`、`CDP_ENDPOINT`、`COMPILER_BUNDLE`、`RUNTIME_DATA_DIR` 后：

```sh
node runtime/server.mjs
```

必须存在 URL 匹配的已登录 tab。程序入口为 `startRuntime({targetUrl, cdpEndpoint, compilerBundle, evidenceDir, port})`；测试可传已连接的 Playwright `browser`。`launch.mjs` 提供启用 Node 文件权限限制的独立子进程启动器，只授予 Runtime、依赖、所选包及本次证据目录的访问权。

用户交互宿主是浏览器侧边栏扩展（`extension/`），不是服务端网页：`bridge.mjs` 在启动器进程内提供配对桥接，扩展后台只对用户选中的 tab 附加 `chrome.debugger`，并把该 tab 以受限虚拟 CDP 端点暴露给 Runtime 子进程——不再开远程调试端口，也不能创建、关闭或附加其他 tab。侧栏页面以自然语言展示任务说明与参数（启动器经 `startBridge({taskDisplay})` 传入示例文案；缺省回落到工作流描述与 JSON Schema `title`），开始、接管与交还也在此完成；原始 JSON 编辑折叠在“高级”里，面板记住本次配对最后编辑的参数。任务完成后面板只显示自然语言完成文案（启动器可传 `taskDisplay.done`，不显示结果 JSON），页面输入遮罩随之移除、扩展解除对该标签页的调试附加，页面立即交还用户，面板保留最终状态；引擎停止码在面板与 OpenClaw 聊天侧都经共享渲染器（`extension/errors.js`）转成中文说明——带字段名的码（如 `INVALID_FIELD: value`）按任务卡的参数标签报出是哪个字段、差在哪，未知码原样透出；`RECOVERY_REQUIRED` 保持调试附加与监督，但页面同样交还用户（遮罩降级为不拦截输入的提示条，提醒先核实实际保存结果、不要重复提交——未知写入只能由人工在页面上核实）。也可作为普通标签页打开（脚本配对与测试）；正式启动器配对后会替你点击“在侧边栏打开”自动进入原生侧栏并关闭面板标签页（Playwright 的受信任点击满足 `sidePanel.open` 的手势要求；无头环境无侧栏 UI，自动回退保留标签页）。加载扩展的启动器使用 `sidebarLaunchOptions()`：有头窗口以 `--start-maximized` 最大化打开，并以 `viewport: null` 让页面视口跟随 OS 窗口（最大化或手动调整窗口时页面正常重排，不受 Playwright 默认 1280×720 视口仿真的固定限制而留白）；无头运行保持默认视口（确定性页面尺寸），需 `channel: 'chromium'`（新无头模式）。浏览器会显示“正在调试”提示条。

| 入口 | 用途 |
| --- | --- |
| `GET /api/state` | 当前节点、输出、缺失字段、事件和状态版本 |
| `GET /api/health` | PID、目标及 Node 权限模式 |
| `POST /api/start` | `{workflow_id, input}`，开始唯一安装的图 |
| `POST /api/takeover` | 请求在安全边界停下，或接受已准备好的接管 |
| `POST /api/accept` | `{handoff_id}`，进入人工控制 |
| `POST /api/return` | `{handoff_id, expected_state_version, accept_current_content?}` |
| `POST /api/focus` | 显示原网页 |
| `POST /api/release` | 仅在未开始、完成或异常停止且执行器空闲时结束会话；保留未知写入记录，释放后拒绝开始 |
| `POST /mcp` | `workflow.start`、`runtime.inspect`、`runtime.request_takeover` |

服务绑定 localhost，校验 Host/Origin；写入类 POST 要求 JSON 和 `X-Demo-Host: 1`（由桥接代发）。HTTP 不接受执行代码或任意文件路径。

按依赖串行执行节点，读取结果传给后继。写入使用原页面 React 回调、HTML `requestSubmit` 或已取证触发元素的原始点击（`ajax-button`，由原页面脚本发起请求；无字段动作写如删除以已取证的动作容器为 `form`，如确认对话框，点击触发的 GET 导航写须由目录显式标记 `effect:"write"`）；缺信息停在当前已填表单，前序输出保留。人工提交先结清并回读，交还不重复写入；重复交还幂等。已知值、缺失值、合法空值和显式默认策略分开处理。

页面路径可使用祖先输出对应的工具参数。受控 React 表单可根据已验证的绑定，通过原 React Hook Form 控制器读取/设置非 DOM 状态；普通输入仍调用原 onChange。Runtime 不猜字段、不解析业务语义，也不调用 LLM。`ajax-button` 提交仅临时放行该次原页面点击，人工接管期间的点击由同一触发元素监听捕获快照。

写入前持久化 action；回执未知、身份变化、包变化或回读不符时进入 `RECOVERY_REQUIRED`，不重试。进程重启不会自动恢复写入。支持同一 origin 的单 tab、有限 DAG、JSON 回执、multipart 文本字段、HTML 白名单回读（含行号寻址与分页扫描）、有证据的原生编辑器方法绑定、`ajax-button` 点击触发请求、显式标记 `effect:"write"` 的 GET 导航写、无字段动作节点及其缺失回读验证（`verify.absent`：写后重扫，仅接受 `SCAN_MATCH_NOT_FOUND`）。纯 HTML 写入回执和文件上传尚未支持；详细协议与边界见 [Workflow](../docs/WORKFLOW.md)。
