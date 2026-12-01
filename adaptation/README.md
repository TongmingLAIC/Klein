# Adaptation

唯一入口是 `run.mjs`，分为同一工作流的 `prepare` 和 `finalize` 两步。执行 [Skill](../skills/web-app-workflow/SKILL.md) 的 coding agent 读取任务与证据、生成提案；仓库程序准备请求、校验响应并构建候选包。Agent 需要具备源码读写、命令执行和真实页面探查能力。

## Agent 执行方式

从仓库根目录执行：

```sh
node adaptation/run.mjs prepare workflow.json catalog.json evidence.json output/adaptation
```

准备成功状态是 `awaiting_response`，尚未生成运行包。`output/adaptation/request.json` 自包含完整输入快照、输入哈希、请求 ID、生成规则和响应 JSON Schema。Agent 读取该文件，按规则生成 `output/adaptation/response.json`，随后执行：

```sh
node adaptation/run.mjs finalize output/adaptation --response output/adaptation/response.json
node compiler/install-runtime.mjs output/adaptation/package
```

这些是 Agent 的内部步骤，用户仍只给源码位置和任务需求。两个命令之间需要 Agent 实际分析并写出响应；`prepare` 不会自动产生提案。`finalize` 只有通过所有校验后才输出 `candidate_validated_requires_live_acceptance`，之后仍需真实原页面验收。

生成规则的唯一来源是 [instructions.md](instructions.md)，响应契约是 [response.schema.json](response.schema.json)，均会复制进请求包。请求准备后不再读取原始输入路径，构建使用已校验的快照。改任务、目录或证据后必须重新 `prepare` 到新目录；不能把旧响应重新贴上新哈希当作重新分析。

## 响应契约

响应顶层字段为：

| 字段 | 内容 |
| --- | --- |
| `schema` | `mcp.adaptation-response/1` |
| `request_id`、`request_sha256` | 原样复制请求包中的值，绑定本次输入和生成规则 |
| `status` | `propose_bindings`、`needs_evidence` 或 `unsupported` |
| `proposal` | 仅成功提案包含，形状为 `{bindings, evidence_refs}` |
| `details` | 仅缺证据/不支持包含，形状为 `{reason, node_ids?}` |
| `provenance` | `{kind, agent, model, session_id, usage}` |

`provenance.kind` 为 `agent`（本次生成）、`replay`（已保存提案重放）或 `test`（测试夹具）。`agent` 填实际执行者名称；无法获取的模型、会话和用量填 `null`。有实际用量时可记录非负整数 `input_tokens`、`output_tokens`、`total_tokens`。这些是执行者自报的信息，报告明确标为 `self_reported`，不冒充独立验证的 provider 调用。不要记录凭据或私有推理内容。

例如缺少现场证据时，Agent 输出以下形状，并从本次请求复制 ID 和哈希：

```json
{
  "schema": "mcp.adaptation-response/1",
  "request_id": "从本次 request.json 复制",
  "request_sha256": "从本次 request.json 复制 64 位哈希",
  "status": "needs_evidence",
  "details": {"reason": "尚未观察到创建表单的入口", "node_ids": ["create"]},
  "provenance": {"kind": "agent", "agent": "实际 coding agent 名称", "model": null, "session_id": null, "usage": null}
}
```

## 校验、产物与失败

`prepare` 校验任务图、证据版本、任务哈希和源码片段哈希。`finalize` 校验请求未改变、响应属于本次请求、响应 schema、节点覆盖、选择器、回调、身份/回读指针及证据引用。模型只能提出绑定，不得改动任务图、工具或缺信息策略。生成规则（[instructions.md](instructions.md)）中的字段绑定键白名单与校验器由 `tests/adaptation.test.mjs` 机器核对，不能漂移。源文件内容哈希只能发现变化，不能证明观察真实或业务语义正确；现场验收仍不可省略。

产物包含：`request.json`、收到的原始字节 `response.received.json`、提取的 `proposal.json`、校验后的 `bindings.json`、构建输入快照 `inputs/`、`package/` 和 `adaptation.json`。报告 schema 为 `mcp.graph-adaptation/3`，记录请求/响应哈希、状态、执行者声明、构建身份及时间。无效 JSON 也保留原始响应；不会悄悄修复提案或回退到另一模型。

`needs_evidence` / `unsupported` 保存报告、以非零退出码结束，不生成包。校验失败同样保留报告。补证据或修改提案后使用新目录重跑；不得覆盖旧失败记录后宣称首次成功。

每个请求只允许一次 `finalize`。独占的 `finalize.lock` 阻止并发、重复提交和崩溃后的原地重试，已有完成报告不被重复命令覆盖。崩溃或失败时保留该目录，在新目录重新准备，不删除锁冒充未尝试。哈希和锁用于发现过期数据及防止意外覆盖，不是对拥有工作区写权限的 agent 的安全隔离。

## 现场证据与运行边界

`run.mjs` 继续导出 `collectGraphPage`、`collectNativeFormSource`、`responseShape`、`probeControls` 和 `validateGraphProposal`。Agent 为应用准备登录和只读取证脚本；采集器保存选择器、标签、回调存在性及响应类型，不采集输入值、认证 header 或 cookie。源码片段仍需检查是否包含秘密。

受支持驱动为 `controlled-react`、`native-form` 和 `ajax-button`。原生编辑器 getter/setter、React Hook Form 状态字段及 AJAX 提交触发器必须有现场证据；详细约束见请求中的生成规则和 [Workflow](../docs/WORKFLOW.md)。换 coding agent 不会自动扩大驱动支持范围。

示例中的原始决策和用量保留其来源，历史提案的离线重建标记为重放。Runtime 不导入 Adaptation，不调用模型。
