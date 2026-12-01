# Docmost：完整的 Compiler → Adaptation → Runtime 案例

使用真实 Docmost 0.97.0，不修改业务代码。流程为 **读取上下文 → 创建第一个空间 → 创建第二个空间 → 回读核验**。用户可以一开始提供完整信息；第二个空间缺描述时，先完成第一个空间，再停在第二个空间已填写的表单让用户接管。

## 准备环境

从仓库根目录运行：

```sh
npm ci
npm run setup
npm run browser:install
```

需要 Node 24+、Python 3.11+。交互默认 Edge；使用 Chromium 设置 `BROWSER_CHANNEL=chromium`。已有可用实例直接复用，不重置数据库。

新建实例需要 Docker Compose：

```sh
node examples/docmost/deploy/init.mjs
docker compose -f examples/docmost/deploy/compose.yaml up -d
docker compose -f examples/docmost/deploy/compose.yaml ps
```

初始化脚本生成私有 `.env`，拒绝覆盖。默认绑定 localhost:18116，镜像按验收环境 digest 固定为 linux/amd64。访问网站完成它自身的工作区/管理员设置，保持英文界面，账号需要创建空间权限。停止使用 `docker compose -f examples/docmost/deploy/compose.yaml stop`，保留数据卷。

将测试账号写入 Git 忽略的 `.local/docmost.json`：

```json
{"DOCMOST_EMAIL":"你的测试邮箱","DOCMOST_PASSWORD":"你的测试密码"}
```

```powershell
$env:DOCMOST_CREDENTIALS_FILE=(Resolve-Path .local/docmost.json).Path
$env:DOCMOST_URL='http://127.0.0.1:18116'
```

账号只供 `session.mjs` 登录准备使用，不传入 Runtime 子进程，也不进入模型证据。`source/` 是带来源清单的社区版前端分析快照，排除企业版目录；部署使用镜像，快照不是完整构建树。

## 直接运行

```sh
npm run demo:docmost
```

启动器打开原网站并加载侧栏扩展，在有文件权限限制的独立进程中运行任务。面板已预填带唯一名称的示例参数（启动器会自动进入原生侧边栏），第二个描述未提供。点击开始后，第一个空间自动保存，第二个空间填写名称和原生派生 slug 后等待接管。

点击接管，在原网页补描述，再交还；也可以直接点击 Docmost 的 Create 后交还。明确接受合法空描述时使用“确认当前内容并交还”。提供 `second_description` 则自动完成；缺失条件由每次输入决定。

自动业务填写/提交走原页面回调；登录和入口准备可使用 GUI。交互宿主是浏览器侧栏扩展（经本地配对桥接，不开远程调试端口）。Ctrl+C 关闭本次会话。每次启动使用新运行目录和唯一业务名称。

## 从源码重建已保存的提案

```sh
node examples/docmost/rebuild.mjs output/docmost-rebuild
```

重新静态提取本仓库源码，核对选定接口与参数，再验证已保存的模型提案并打包。这是提案重放，没有新模型调用或现场写入。

唯一运行包在 `package/`；安装副本不提交 Git。使用新包时：

```sh
node compiler/install-runtime.mjs output/docmost-rebuild/package
```

设置 `COMPILER_BUNDLE` 为安装器返回的路径，再启动 Demo。默认使用本目录的 `package/bundle.json`。

## 完整重跑源码提取、取证、模型适配

```sh
node compiler/cli.mjs extract-interfaces --source examples/docmost/source --out output/fresh/extraction
```

设置 `DOCMOST_READ_SPACE_ID` 为已有、可读取空间的 UUID，供官方 info 接口只读取证；它不是 URL slug。Agent 可以从现有页面或读取接口发现。然后：

```sh
node examples/docmost/prepare.mjs output/fresh/inputs output/fresh/extraction/catalog.json
node adaptation/run.mjs prepare output/fresh/inputs/workflow.json output/fresh/inputs/catalog.json output/fresh/inputs/evidence.json output/fresh/adaptation
# 当前 Agent 读取 output/fresh/adaptation/request.json，按契约生成 output/fresh/adaptation/response.json
node adaptation/run.mjs finalize output/fresh/adaptation --response output/fresh/adaptation/response.json
node compiler/install-runtime.mjs output/fresh/adaptation/package
```

`prepare.mjs` 生成本案例的任务模板、选择工具，并给经过源码审查的 POST 读取接口标记 `effect: read`。当前 coding agent 读取完整图与证据，生成绑定响应，再交给 finalize 校验，见 [Adaptation](../../adaptation/README.md)。取证零创建；失败使用新目录重跑，保留原始提案和失败报告。候选校验不等于现场验收。

## 真实验收和独立数据库核验

```sh
node examples/docmost/verify.mjs examples/docmost/package/bundle.json output/docmost-acceptance
node examples/docmost/audit.mjs output/docmost-acceptance
```

验收全部通过正式启动器和 HTTP 服务执行，包含 complete、return、manual、gap、tamper、principal、unknown、restricted 八种场景。正常流程每轮创建两个空间；后两步前的拦截场景保留第一条已完成记录。八种场景预期总共创建 13 条唯一测试记录。人工动作由脚本模拟，Runtime 不调用模型。

unknown 故意丢失首个写入回执，要求停止且不重放；tamper/principal 在第二个表单交还时改变包/身份，要求停止且不创建第二条记录。restricted 验证坏参数零写入及从正式控制台开始完整任务。失败也保存实际请求次数。

审计脚本使用 PostgreSQL 只读事务逐项核对 ID、名称、slug、描述和记录总数。默认访问仓库内 Compose 数据库；已有部署可设置私有 `DOCMOST_AUDIT_COMMAND_FILE` 为接收 stdin SQL、stdout 输出 JSON 的命令配置。Runtime 本身没有数据库访问。

历史模型原始记录在 `evidence/`，验收记录在 `validation/`。当前实现与限制见 [完整 Workflow](../../docs/WORKFLOW.md)；实际结果与失败见 [验收说明](../../docs/VALIDATION.md)。
