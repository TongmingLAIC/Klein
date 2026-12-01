# Gitea：修复任务与回归验收任务

真实 Gitea **1.24.6**，复用仓库唯一的 Compiler → Adaptation → Runtime。没有 Gitea 专用执行器，也没有运行期 LLM。

本例请求：“在测试仓库里创建登录跳转修复任务，描述为‘保留原目标地址，登录后返回原页面’；再创建回归验收任务，标题已给，验收标准稍后由我补充。”

四个 MCP 节点：读取当前身份 → 创建修复 Issue → 创建回归 Issue → 回读第一条 Issue。第三个节点缺正文时，前一条已保存，当前原网页标题已填写，Runtime 请求接管。补充正文后交还，或自己保存后交还，都继续完成；初始输入提供两份正文则全自动完成。缺正文不是每次固定的人工作业。

## 启动

仓库根目录完成 `npm ci`、`npm run setup`、`npm run browser:install`。已有本地实例的登录配置由接入 Agent 存在 `.local/gitea.json`（Git 忽略）：

```json
{
  "origin": "http://127.0.0.1:3468",
  "username": "runtime-demo",
  "password": "<local password>",
  "owner": "runtime-demo",
  "repository": "runtime-handoff-evaluation"
}
```

运行已有 bundle：

```sh
npm run demo:gitea
```

原 Gitea 与 Runtime 原生侧栏会自动打开。点击面板“开始”，缺信息时点“接管”，回到原表单填写，随后在面板交还。面板由浏览器侧栏扩展提供，经本地配对桥接连接原网页，不开远程调试端口。Windows PowerShell 禁止执行 npm.ps1 时使用 `npm.cmd`；默认使用 Edge，可设置 `BROWSER_CHANNEL=chromium` 切换 Chromium。

没有实例时可运行 `node examples/gitea/bootstrap.mjs`，使用随附 [Compose](deploy/compose.yaml) 启动本地 Gitea，创建私有随机密码配置、测试仓库和一条取证用 Issue；写入次数记录在 `.local/gitea-bootstrap.json`。这条 Docker 初始化路径尚未从空库完整验收。已有配置时脚本直接保留，不重复初始化。

现有包绑定 `runtime-demo/runtime-handoff-evaluation`。不同仓库路径须重新运行下面的取证与 Adaptation；不能只改登录配置后声称包已经适配任意仓库。

## 重新生成

接入 Agent 可一次性执行全部步骤；以下是可复核的内部命令：

```sh
node examples/gitea/prepare.mjs output/gitea-inputs
node adaptation/run.mjs prepare output/gitea-inputs/workflow.json output/gitea-inputs/catalog.json output/gitea-inputs/evidence.json output/gitea-adapted
# 当前 Agent 读取 output/gitea-adapted/request.json，按契约生成 output/gitea-adapted/response.json
node adaptation/run.mjs finalize output/gitea-adapted --response output/gitea-adapted/response.json
node compiler/install-runtime.mjs output/gitea-adapted/package
```

Adaptation 提案由执行 Skill 的当前 coding agent 生成，程序负责校验和构建，响应契约见 [Adaptation](../../adaptation/README.md)。生成后把 `COMPILER_BUNDLE` 设为安装返回的路径，再运行启动命令。历史模型提案在 [proposal.json](evidence/proposal.json)，原始决策、模型用量及调用状态也在同目录，未经手改。重新构建保存的提案、不调用模型：

```sh
node examples/gitea/rebuild.mjs output/gitea-rebuilt
```

`prepare.mjs` 只读取现有页面和 Issue，取证写入数为 0；要求仓库已有一条可读 Issue。它通过公共采集器生成不含字段值/隐藏字段的 HTML 表单投影，再交给 Compiler 提取候选。Go 模板路径、multipart 请求、回读和字段策略仍需编码 Agent 对照源码审查，保存在 [compiler-review.json](evidence/compiler-review.json)。这不是全自动静态源码翻译。

## 验收与实际发现

```sh
node examples/gitea/verify.mjs examples/gitea/package/bundle.json output/gitea-live
node examples/gitea/audit.mjs output/gitea-live
```

审计需要在私有配置额外提供 `database`，指向该实例 SQLite 数据库。审计脚本只读数据库，Runtime 子进程不拥有此路径、凭据或应用源码权限。其他部署方式需单独提供等价的独立审计，不能将网页回读冒充数据库核验。

本轮 7 种场景全部通过：完整输入（通过真实 MCP 协议）、补齐交还、人工保存交还、明确接受合法空正文、第一步缺信息、写入回执丢失时停止、控制台启动。另对新增提交前检查复测 2 场景，总计 **17 条 Issue**；SQLite 中 ID、标题、正文与所有观测写入逐条匹配，包括故意丢失回执的 1 条。没有清库、回滚或重放未知写。人工动作由脚本模拟。见 [完整结果](validation/results.json)。

本次暴露并修复的是共享层缺口：

- Compiler 对 `this.textarea._editor = this` 等无法求值的嵌套赋值崩溃；现记录保守诊断，继续分析。
- 静态提取仍不能完整理解 Go 模板和通用 fetch 包装。原前端得到 71 项接口、70 项不完整、仅 1 项可调用；没有把投影和 Agent 补充结果标成“纯源码自动成功”。
- Runtime 原先只识别 JSON 请求/回读；增加严格 multipart 文本字段核对、HTML 白名单读取和 JSON redirect ID 投影。CSRF 保留原页面值，不存入结果。额外隐藏字段必须等于审查过的默认值，否则自动提交前停止。
- Markdown 编辑器需要调用原页面实例的 getter/setter；公共绑定协议增加有限方法路径，Adaptation 必须引用已观察到的控件证据，不允许模型注入 JavaScript。

支持已验证的 Issue 标题/正文流程。附件、标签/负责人自定义选择器、跨站、纯 HTML 写入回执及运行中重新规划仍未覆盖；不能由此声称全部 Gitea 功能都支持。

源码范围及哈希见 [source-manifest.json](source-manifest.json)，MIT 许可证在 [source/LICENSE](source/LICENSE)。随附快照用于分析，应用运行使用官方发布版，二进制与数据均不提交。
