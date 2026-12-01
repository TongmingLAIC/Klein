# Plane：创建项目，再创建该项目的迭代

真实 Plane CE **1.4.3**，使用本仓库唯一的 Compiler → Adaptation → Runtime。没有 Plane 专用执行器，运行期没有 LLM。

示例请求：“创建登录跳转修复项目，项目说明为保留登录前的目标地址；为它创建首个交付迭代。迭代标题已给，目标说明稍后由我补。项目不设封面和负责人，沿用默认可见性和原生随机图标；迭代先不排期。”

四个节点：读取身份 → 创建项目 → 在**刚创建的项目**中创建迭代 → 回读迭代。第三步缺目标说明时，项目已经保存，原迭代表单已填标题和所属项目，等待接管。补齐后交还，或自己保存后交还，都继续执行；一开始提供全部参数则自动完成。

## 直接运行

仓库根目录先完成 `npm ci`、`npm run setup`、`npm run browser:install`。登录配置存于被 Git 忽略的 `.local/plane.json`：

```json
{
  "origin": "http://127.0.0.1:18118",
  "email": "<local account>",
  "password": "<local password>",
  "workspace": "runtime-handoff"
}
```

```sh
npm run demo:plane
```

自动打开原 Plane 与 Runtime 原生侧栏。默认输入缺迭代说明，点击“开始”后会自动完成项目，再请求接管。在面板点“接管”，回原表单输入，随后交还。面板由浏览器侧栏扩展提供，经本地配对桥接连接原网页；默认使用 Edge，设置 `BROWSER_CHANNEL=chromium` 可使用 Chromium。Windows PowerShell 禁止 npm.ps1 时使用 `npm.cmd`。

完整输入例子（标识符需换成未使用的值）：

```json
{
  "project_name": "P12345678 Login recovery",
  "project_identifier": "P12345678",
  "project_description": "Preserve the original destination after login.",
  "cycle_name": "P12345678 First delivery",
  "cycle_description": "Verify sign-in and return to a deep link."
}
```

省略 `cycle_description` 会接管；明确传 `""` 表示接受空说明。项目说明也是 `confirm`，不会因原站允许留空而自动提交。空日期、无封面和无负责人是本任务明确声明的默认值。

当前包绑定 `runtime-handoff` 工作区。其他工作区必须重新取证和生成；不是只改登录配置就能复用任意路由。测试使用已有隔离实例，未清库。无实例时，仓库随附官方社区版 [Compose](source/deployments/cli/community/docker-compose.yml) 和 [环境模板](source/deployments/cli/community/variables.env)：复制到本地部署目录，设置版本为 `v1.4.3`、访问地址、端口及本地凭据，再用 Docker Compose 启动，通过原站初始化用户和工作区。本轮没有验收从空数据库部署这一路径。

## 重新生成

```sh
node examples/plane/prepare.mjs output/plane-inputs
node adaptation/run.mjs prepare output/plane-inputs/workflow.json output/plane-inputs/catalog.json output/plane-inputs/evidence.json output/plane-adapted
# 当前 Agent 读取 output/plane-adapted/request.json，按契约生成 output/plane-adapted/response.json
node adaptation/run.mjs finalize output/plane-adapted --response output/plane-adapted/response.json
node compiler/install-runtime.mjs output/plane-adapted/package
```

`prepare.mjs` 运行静态提取，再采集真实页面、表单控制器和官方读取结构；要求已有一个可读项目及迭代，取证只读，业务写入为 0。接入 Agent 负责准备这些材料；它们是内部命令，不要求用户手写绑定。Adaptation 由当前 coding agent 阅读请求并生成响应，见 [Adaptation](../../adaptation/README.md)。已保存的历史模型提案保留原始来源。运行新包时设置 `COMPILER_BUNDLE` 为安装后的 bundle 路径。

保存的任务、工具目录、原始模型提案与证据均在本目录。重放已保存提案并重新静态提取，不调用模型：

```sh
node examples/plane/rebuild.mjs output/plane-rebuilt
```

## 验收与限制

```sh
node examples/plane/verify.mjs examples/plane/package/bundle.json output/plane-live
node examples/plane/audit.mjs output/plane-live
```

验收涵盖完整输入（真实 MCP）、补齐交还、人工保存不重复写、明确接受合法空值、第一步缺信息、回执丢失停止、控制台启动。人工操作由测试脚本模拟。审计通过独立只读 PostgreSQL 核对项目、迭代、父子关系及请求字段；需 `PLANE_AUDIT_COMMAND_FILE` 指向私有 JSON：`{"executable":"psql","args":["-X","-q","-A","-t","-v","ON_ERROR_STOP=1","-d","plane"]}`，数据库认证由本地环境提供。Runtime 子进程没有数据库、凭据或应用源码读取权限。

本轮 **7 类场景全部通过**。通过场景共 13 次创建，加上早期契约核验失败前已经产生的 2 次创建，总计 **8 个项目、7 个迭代**，15 次观测写入全部与数据库逐项匹配。没有清库、回滚或重放未知写。共享修改后 Docmost 的 complete/return/manual 和 Gitea 的 complete/manual 回归也全部通过，并分别完成独立 PostgreSQL/SQLite 核验。

实际成功/失败和所有观测写入见 [验收记录](validation/results.json)。首次尝试误选了只在项目列表加载前存在的临时入口，写入 0；第二次契约漏掉原生 `project_id`，Runtime 在写后核验时停止，两条记录经数据库确认，未重试。每次尝试的原始决策和证据都保留在 [evidence/](evidence/)，未手改提案。

这次补齐了共享 Runtime 的两个能力：页面路径可引用祖先节点输出对应的工具参数；通过原 React Hook Form 的 `getValues/setValue` 处理对象、null 和非文本控件。仍调用原网页提交回调，未注入自定义业务请求或 GUI 自动提交兜底。

**静态 Compiler 仍有缺口。** 完整前端提取触及约 4 GB 堆上限；范围收窄后得到 64 项 partial 接口、0 个可调用工具。继承的 `APIService` 和 `this` 上下文未被完整解析，当前目录是编码 Agent 对照原源码审查补齐的，不能声称纯静态源码自动编译成功。模型校验也未发现瞬态按钮和漏掉的业务字段，真实验收不可省略。

已验证的是同站项目＋未排期迭代。项目功能开关沿用原默认值，未额外提交功能选择；迭代使用原生直接路由。封面上传、排期冲突、通知、任意其他 Plane 任务和其他版本尚未验证。

源码快照仅用于分析，运行使用官方应用。版本与哈希见 [source-manifest.json](source-manifest.json)，保留 [AGPL-3.0-only](source/LICENSE.txt) 和 [版权说明](source/COPYRIGHT.txt)。
