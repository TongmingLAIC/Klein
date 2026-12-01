# 来源与迁移范围

本仓库首次整理于 2026-11-18。以下为来源标识，不是使用时需要检出的依赖。本仓库自身的代码以 [Apache-2.0](LICENSE) 发布；随仓库分发的第三方源码快照各自沿用上游许可证，见 [第三方说明](THIRD_PARTY_NOTICES.md)。

| 部分 | 来源 | 本仓库范围 |
| --- | --- | --- |
| Runtime / Adaptation / 打包逻辑 | 早期内部版本 | 原页面表单执行、MCP、状态机、接管、证据、模型适配 |
| Compiler | 早期内部编译器（2026-11-19 同步 JSP 与纯 JS 表单识别） | `fcompiler`、analyzer、相关 fixtures 与测试；无子模块、无基准部署依赖；`ui_graph.py` 与 `test_ui_graph.py` 不随迁，其 `--ui-graph` 消费入口保留为可选 |
| Docmost | 0.97.0，源码提交 `6d117f8c52e54e810d5931f153eb2d31c904efb3` | `apps/client` 社区版快照；不包含 `src/ee`、后端或完整应用构建树 |
| Gitea | 1.24.6，源码提交 `08c6ea6728ee35a16f9a39588e725044b7f389cd` | `web_src/js` 与选定 Issue、身份模板、Go handler；192 文件分析快照，MIT 许可证 |
| Plane CE | 1.4.3，源码提交 `37a15d99231042b3ff5a4401fed479fdbec9effe` | 25 文件分析快照：项目与迭代表单、service、模型、社区部署模板；保留 AGPL-3.0-only 与版权文件 |
| 侧栏扩展与配对桥接（2026-11-21 移植） | 早期内部 Edge 演示实现 | `runtime/extension/`（MV3 侧栏面板、`chrome.debugger` 单 tab 附加）与 `runtime/bridge.mjs`（配对 + 受限虚拟 CDP）；去掉内嵌模型网关，扩展内站点 URL 正则改为由启动器传入的精确目标 URL 校验，面板 UI 按本仓库 `/api/state` 形状重写 |

迁移修改包括：调整引用路径、精简 Runtime 服务与控制台、独立部署与审计入口、编译器内容哈希身份、Windows 前端路径规范化和跨平台 subprocess 管道读取。不能把迁移后的 Compiler 继续标成未经修改的原版本；新契约记录 `sha256:` 内容标识。

Docmost 快照中的原始代码不做业务修改，换行按 Git LF 规范保存；被排除的企业版文件不参与编译。`examples/docmost/source-manifest.json` 记录所含文件的规范化 SHA-256。镜像用于应用运行，快照用于分析，这两个职责不能混淆。

安装包、提案和验证记录均在仓库内；接入 Agent 在授权环境中准备应用依赖、浏览器、数据库和登录。现场证据与验证范围见 [验收](docs/VALIDATION.md)。

2026-11-24 起，Edge 侧栏与 OpenClaw 插件并入同一条链路：统一到 `runtime/extension/` 和 `runtime/bridge.mjs`，保留原生 Edge 验收与 Gitea 审计记录。合并同时修复字符串与数值输入保真、插件字段映射、缺参数派发策略与测试竞态。
