import {Type, type Static} from 'typebox'
import {definePluginEntry} from 'openclaw/plugin-sdk/plugin-entry'
import {resolveConfig} from './config.js'
import {ensureHost, sendTask, queryTask, listGraphs, waitForTerminal, type A2aTaskView, type GraphView} from './a2a-client.js'

// OpenClaw plugin entry for Klein. Three tools over the local A2A host:
// list installed graphs (the compiled field contract), dispatch a task with
// chat-extracted fields, and poll by task id. The tools are a thin client;
// validation, browser supervision and write discipline stay on the
// Klein runtime side. Compiling a new Web App is not part of this
// plugin — graphs are installed from the Klein repository.
//
// The dispatch tool holds its turn open until the task reaches a terminal
// state (bounded by wait_seconds): the result comes back in the same tool
// call, so the user never has to ask "查结果". A timed-out or aborted wait
// still returns the task id, and workflow_task remains the manual fallback.

function statusText(task: A2aTaskView): string {
  return task.status.message?.parts?.map(part => part.text ?? '').filter(Boolean).join('\n') ?? ''
}

function artifactText(task: A2aTaskView): string {
  const texts = task.artifacts?.flatMap(artifact => artifact.parts ?? [])
    .filter(part => part.kind === 'text' && part.text)
    .map(part => part.text as string) ?? []
  return texts.join('\n')
}

// The host's artifact carries the real node evidence in its data part (node
// statuses plus outputs); the text part only points at it. Surfacing the
// data part here is what lets the chat model relay the verified result —
// with only the summary the model sees "节点输出见 artifacts" and no outputs
// anywhere (they live in the task record, not the evidence directory), which
// made it doubt the engine and go read repository runtime logs.
function artifactDataText(task: A2aTaskView): string {
  const data = task.artifacts?.flatMap(artifact => artifact.parts ?? [])
    .find(part => part.kind === 'data' && part.data && typeof part.data === 'object')
    ?.data as {nodes?: {id?: string, tool?: string, status?: string}[], outputs?: Record<string, unknown>} | undefined
  if (!data) return ''
  const lines: string[] = []
  if (Array.isArray(data.nodes) && data.nodes.length)
    lines.push(`节点：${data.nodes.map(node => `${node.id ?? '?'}（${node.tool ?? '?'}）${node.status ?? '?'}`).join('、')}`)
  for (const [node, output] of Object.entries(data.outputs ?? {})) {
    if (output === null || output === undefined) continue
    const rendered = typeof output === 'string' ? output : JSON.stringify(output)
    lines.push(`节点输出 ${node}：${rendered.length > 600 ? rendered.slice(0, 600) + '…' : rendered}`)
  }
  return lines.join('\n')
}

const PHASE_LABELS: Record<string, string> = {
  waiting_browser: '正在打开浏览器并连接侧栏',
  waiting_login: '等待用户在浏览器中登录',
  waiting_user: '等待用户在侧栏操作（开始/接管/交还）',
  running: 'Agent 执行中',
  completed: '已完成',
  failed: '失败',
  rejected: '已拒绝'
}

// Fixed blocking budget for workflow_dispatch: the turn waits up to ten
// minutes for the terminal state (matching the host's login timeout and
// RPC ceiling). Deliberately not a tool parameter — a model free to choose
// the wait copied a stale 30s habit from conversation history and the
// result arrived after the turn had already ended. A user stop or the
// budget running out returns the task id; longer tasks fall back to
// workflow_task.
const WAIT_UNTIL_TERMINAL_MS = 600_000

function formatGraph(graph: GraphView): string {
  if (graph.error) return `- ${graph.name}：无法加载（${graph.error}）`
  const fields = (graph.fields ?? []).map(field => {
    const hint = field.options ? `，可选值：${field.options.join('/')}` : field.pattern ? `，格式：${field.pattern}` : ''
    return `${field.required_at_start ? '启动前必填' : field.required ? '完成时需要，可接管补充' : '可选'} ${field.label}（${field.name}，${field.type}${hint}）`
  })
  return [
    `- ${graph.name}：${graph.description ?? ''}`,
    `  目标页面：${graph.target_url ?? '未知'}`,
    ...(fields.length ? [`  字段：${fields.join('；')}`] : ['  字段：无调用方字段'])
  ].join('\n')
}

const taskParameters = Type.Object({
  task_id: Type.String({description: 'workflow_dispatch 返回的任务号'})
})

const dispatchParameters = Type.Object({
  graph: Type.String({description: '图名称（先调用 workflow_graphs 获取可用图）'}),
  fields: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
    description: '从用户自然语言请求中提取的业务字段。必填字段缺失会被拒绝并列出所缺项——请先在对话中向用户收集凑齐再调用；用户点名要自己在浏览器里填写的字段改用 manual_fields 声明，用户概括性表示其余字段自己填写（如"其他信息我自己填"）时改用 defer_missing 声明。绝不包含密码、验证码或任何凭据（登录由用户在打开的浏览器中手动完成）。'
  })),
  manual_fields: Type.Optional(Type.Array(Type.String(), {
    description: '用户点名表示"要自己在浏览器里填"的字段名列表。仅当用户在对话中明确说过某字段由他自己填写时才列入；这些字段即使必填也允许缺失，浏览器照常打开并停在对应表单等用户接管补填。概括性自填（如"其他信息我自己填"）不用逐字段列举，改用 defer_missing。用户没有自填表述时不要用自填声明规避提问。'
  })),
  defer_missing: Type.Optional(Type.Boolean({
    description: '用户明确表示概括性自填（如"其他信息我自己填""剩下的我来填"）时置 true：本次派发中仍缺失的必填字段一律视为用户将在浏览器中自行补填，直接派发、不再逐项追问。仅依据用户的自填表述打开；用户未表达自填意愿时不要打开，照常在对话中收集。可与 manual_fields 并用（点名自填的字段走 manual_fields）。'
  })),
  query: Type.Optional(Type.String({description: '用户请求原文，将显示在侧栏任务说明中（可选）'}))
})

const graphsParameters = Type.Object({})

const taskOutput = Type.Object({
  task_id: Type.String(),
  state: Type.String(),
  phase: Type.Optional(Type.String()),
  graph: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.String()),
  // Task failures travel as `failure`, never as `error`: OpenClaw classifies
  // any tool result with truthy details.error as a tool error and ends the
  // turn without a model reply, which would leave the user without an
  // explanation. A failed task is normal query output the model must relay.
  failure: Type.Optional(Type.String())
}, {additionalProperties: false})

const graphsOutput = Type.Object({
  graphs: Type.Array(Type.Object({
    name: Type.String(),
    description: Type.Optional(Type.String()),
    target_url: Type.Optional(Type.String()),
    fields: Type.Optional(Type.Array(Type.Object({
      name: Type.String(), label: Type.String(), required: Type.Boolean(), required_at_start: Type.Optional(Type.Boolean()), type: Type.String(),
      options: Type.Optional(Type.Array(Type.String())), pattern: Type.Optional(Type.String())
    }))),
    error: Type.Optional(Type.String())
  }))
}, {additionalProperties: false})

type DispatchParams = Static<typeof dispatchParameters>
type TaskParams = Static<typeof taskParameters>

function formatTask(task: A2aTaskView, launched: boolean): {text: string, details: Static<typeof taskOutput>} {
  const extension = task.extensions?.workflowRuntime
  const lines: string[] = []
  lines.push(`任务 ${task.id}：${task.status.state}`)
  if (extension?.phase) lines.push(`阶段：${PHASE_LABELS[extension.phase] ?? extension.phase}`)
  const note = statusText(task)
  if (note) lines.push(note)
  if (extension?.error) lines.push(`失败原因：${extension.error.code ?? ''} ${extension.error.message ?? ''}`)
  const artifact = artifactText(task)
  if (artifact) lines.push(`结果：${artifact}`)
  const nodeEvidence = artifactDataText(task)
  if (nodeEvidence) lines.push(nodeEvidence)
  const phase = extension?.phase
  const waitingOnUser = phase === 'waiting_user' || phase === 'waiting_login'
  if (task.status.state === 'TASK_STATE_WORKING') {
    // The turn must end here: OpenClaw cannot accept the user's reply while
    // this turn keeps running, so an in-turn polling loop locks the chat.
    // Tell the model explicitly to hand the situation to the user and stop.
    if (waitingOnUser) {
      lines.push(launched
        ? '任务正在等用户在浏览器中操作（人工接力可能耗时很久）。请立即结束本回合：把用户需要在浏览器里做的事转告用户，然后停下等用户回复；用户回复后再用 workflow_task 查询，不要在本回合内反复轮询。'
        : '任务仍在等用户在浏览器中操作（人工接力可能耗时很久）。把当前进度转告用户后立即结束本回合；用户回复后再用 workflow_task 查询，不要在本回合内反复轮询。')
    } else if (launched) {
      lines.push('任务已开始执行。把任务号和当前进度转告用户后结束本回合；用户回复或询问进度时再用 workflow_task 查询，不要假设已完成，也不要在本回合内反复轮询。')
    }
  }
  if (extension?.error && task.status.state !== 'TASK_STATE_WORKING') {
    lines.push('请把上面的失败原因转告用户；浏览器页面已交还用户核实实际结果，未经用户确认不要重复派发同一任务。')
  }
  lines.push(`后续查询（在之后的回合中使用，不要为查询保持本回合）：workflow_task { task_id: "${task.id}" }`)
  return {
    text: lines.join('\n'),
    details: {
      task_id: task.id,
      state: task.status.state,
      ...(extension?.phase ? {phase: extension.phase} : {}),
      ...(extension?.graph ? {graph: extension.graph} : {}),
      ...(extension?.evidence ? {evidence: extension.evidence} : {}),
      ...(extension?.error ? {failure: `${extension.error.code ?? ''} ${extension.error.message ?? ''}`.trim()} : {})
    }
  }
}

export default definePluginEntry({
  id: 'klein',
  name: 'Klein Runtime',
  description: 'Dispatch installed Klein task graphs through the local A2A host: chat-collected fields are prefilled into the browser sidebar, missing input hands the original page over to the user, and the dispatching turn blocks (bounded) until the terminal result arrives with read-back evidence; workflow_task polls by task id afterwards.',
  register(api) {
    // Config errors surface per call: a wrong graphsDir must not break plugin
    // load, and the message tells the operator how to fix it.
    const getConfig = () => resolveConfig(api.pluginConfig)

    api.registerTool({
      name: 'workflow_graphs',
      label: '已安装任务图列表',
      description: '列出已安装的任务图及其字段契约（必填项、类型、可选值）。派发前必须先调用本工具：用字段契约核对用户请求，必填字段缺失时先在对话中向用户询问；多张图的描述都能匹配用户请求时（如不同系统装有同名任务），不要自行挑选，先在对话中向用户确认是哪个应用，再派发用户指定的那张图；用户点名要自己在浏览器里填写的字段，派发时列入 workflow_dispatch 的 manual_fields 即可；用户概括性表示其余字段自己填写（如"其他信息我自己填"）时置 defer_missing 即可，两种情况都无需再在对话中收集。本插件只运行已编译的图，不接入新网站。',
      parameters: graphsParameters,
      outputSchema: graphsOutput,
      async execute() {
        const config = getConfig()
        const host = await ensureHost(config)
        const graphs = await listGraphs(config, host.token)
        const text = graphs.length
          ? [`已安装 ${graphs.length} 个任务图：`, ...graphs.map(formatGraph),
            '派发前先收齐必填字段（用户点名自填的列入 manual_fields，概括性自填（如"其他信息我自己填"）置 defer_missing）；多张图的描述都能匹配用户请求时，先向用户确认是哪个应用，再派发用户指定的图；派发后浏览器侧栏会回显参数，由用户点击开始。'].join('\n')
          : '当前没有已安装的任务图。接入新网站需要在 Klein 仓库内完成 web-app-workflow 并安装图包。'
        return {content: [{type: 'text', text}], details: {graphs}}
      }
    })

    api.registerTool({
      name: 'workflow_dispatch',
      label: 'Klein 任务派发',
      description: '派发一次任务图执行：打开带侧栏的浏览器（登录由用户手动完成，登录态跨任务保留），你提取的字段会预填进侧栏，用户确认后执行；缺字段时停在原网页等用户接管补充。必填字段缺失会被拒绝并列出所缺项——先回到对话向用户收集；用户点名要自己在浏览器里填写的字段列入 manual_fields，用户概括性表示其余字段自己填写（如"其他信息我自己填"）时置 defer_missing=true，两种自填派发后浏览器都会停在对应表单等用户接管补填，不再向用户追问所缺项。本调用会阻塞到任务终态（至多约 10 分钟，任务一到终态立即返回，不等到满）：终态时直接把结果转告用户后结束回合；超时仍在运行时把任务号与当前进度转告用户并结束回合，等用户回复后再用 workflow_task 查询，不要在当前回合内再次派发或轮询。等待期间聊天不可输入，用户点停止只中止等待、不影响浏览器里的任务。',
      parameters: dispatchParameters,
      outputSchema: taskOutput,
      // The fixed wait budget is tool-declared so the host does not cut the
      // blocking call short: no model-chosen knob, the wait is either the
      // full budget or a user stop.
      getExecutionTimeoutMs: () => WAIT_UNTIL_TERMINAL_MS + 30_000,
      async execute(_toolCallId: string, rawParams: unknown, signal?: AbortSignal) {
        const params = rawParams as DispatchParams
        const config = getConfig()
        const host = await ensureHost(config)
        const task = await sendTask(config, host.token, {
          graph: params.graph,
          fields: params.fields,
          manualFields: params.manual_fields,
          deferMissing: params.defer_missing,
          query: params.query ?? ''
        })
        // Hold this turn open until the task leaves the working state: the
        // result returns in this very tool call. A deadline hit or a user
        // abort returns the task id with the current phase instead, so the
        // model can relay progress and end the turn; the browser task keeps
        // running either way.
        const settled = await waitForTerminal(config, host.token, task, WAIT_UNTIL_TERMINAL_MS, signal)
        const formatted = formatTask(settled, true)
        const extension = settled.extensions?.workflowRuntime
        const prefill = extension?.prefill
        const prefilled = typeof prefill === 'object' && prefill !== null && !prefill.skipped
        const deferred = extension?.deferred ?? []
        const open = extension?.open ?? []
        const prefillNote = extension?.phase === 'waiting_user'
          ? (deferred.length
            ? `侧栏已就绪；${deferred.join('、')} 未收集（用户已表示要自己在浏览器中填写），任务将在点击开始后停在对应表单等用户接管补填。${open.length ? `可自行补充（留空则不填）：${open.join('、')}。` : ''}请提醒用户去浏览器完成。`
            : prefilled
              ? '侧栏已就绪；提取的字段已预填，等待用户点击开始。'
              : '侧栏已就绪；未预填字段（本次未提供），等待用户在侧栏确认参数后开始。')
          : extension?.phase === 'waiting_login'
            ? '浏览器已打开但尚未登录：请用户在浏览器中手动登录；检测到登录后启动器会自动把页面带到目标页面，登录态会保留到下次。'
            : ''
        return {content: [{type: 'text', text: [formatted.text, prefillNote].filter(Boolean).join('\n')}], details: formatted.details}
      }
    })

    api.registerTool({
      name: 'workflow_task',
      label: 'Klein 任务查询',
      description: '按任务号单次查询任务当前阶段或最终结果（节点输出与证据目录）。查询即时返回：拿到结果后转告用户并结束回合；需要再查时等用户下一次回复，不要在本回合内连续调用查询。',
      parameters: taskParameters,
      outputSchema: taskOutput,
      async execute(_toolCallId: string, rawParams: unknown) {
        const params = rawParams as TaskParams
        const config = getConfig()
        const host = await ensureHost(config)
        const task = await queryTask(config, host.token, params.task_id)
        const formatted = formatTask(task, false)
        return {content: [{type: 'text', text: formatted.text}], details: formatted.details}
      }
    })
  }
})
