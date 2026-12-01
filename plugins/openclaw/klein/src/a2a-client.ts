import {spawn} from 'node:child_process'
import {readFile, access} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash, randomUUID} from 'node:crypto'
import type {WorkflowPluginConfig} from './config.js'

// Minimal A2A 1.0 JSON-RPC client for the plugin's local host
// (integrations/a2a/host.mjs). "Short-wait confirmation + task id polling":
// SendMessage never blocks for the business result — human handoff can take
// arbitrarily long — so callers poll GetTask and never assume completion.

export interface A2aTaskView {
  id: string
  contextId?: string
  status: {
    state: 'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED' | 'TASK_STATE_REJECTED' | string
    timestamp?: string
    message?: {role?: string, parts?: {kind?: string, text?: string}[]}
  }
  artifacts?: {artifactId?: string, parts?: {kind?: string, text?: string, data?: unknown}[]}[]
  extensions?: {
    workflowRuntime?: {
      graph?: string
      phase?: string
      evidence?: string
      targetUrl?: string
      prefill?: {fields?: string[], skipped?: boolean} | null
      /** Field names the user explicitly deferred to the browser (manual fill). */
      deferred?: string[]
      /** Optional field names absent from the dispatch (fill-if-wanted hint). */
      open?: string[]
      error?: {code?: string, message?: string}
    }
  }
}

export interface GraphFieldView {
  name: string, label: string, intent: string, required: boolean, required_at_start?: boolean, type: string,
  options?: string[], pattern?: string
}
export interface GraphView {
  name: string
  workflow_id?: string
  description?: string
  target_url?: string
  installed_at?: string
  fields?: GraphFieldView[]
  error?: string
}

export interface AgentCard {
  name?: string
  description?: string
  url?: string
  /** Host process id and token fingerprint (sha256 prefix) from the card. */
  pid?: number
  tokenHint?: string
  skills?: {id: string, name?: string, description?: string}[]
}

export interface HostHandle {port: number, token: string, card: AgentCard}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms))

async function fetchJson(url: string, init: RequestInit, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {...init, signal: controller.signal})
    const body = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`)
    return JSON.parse(body)
  } finally {
    clearTimeout(timer)
  }
}

// The host is started on demand: probe the agent card, spawn the host entry
// when absent, and wait for it to come up. Graph/token locations are passed
// through the environment so a plugin config change reaches a fresh host.
export async function ensureHost(config: WorkflowPluginConfig): Promise<HostHandle> {
  const base = `http://127.0.0.1:${config.a2aPort}`
  const cardUrl = `${base}/.well-known/agent-card.json`
  let card = await fetchJson(cardUrl, {method: 'GET'}).catch(() => null)
  if (!card) {
    const hostEntry = join(config.pluginRoot, 'integrations', 'a2a', 'host.mjs')
    await access(hostEntry) // throws a clear ENOENT when the plugin package is wrong
    const child = spawn(config.nodePath, [hostEntry], {
      cwd: config.pluginRoot,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        WORKFLOW_A2A_PORT: String(config.a2aPort),
        WORKFLOW_A2A_ROOT: config.pluginRoot,
        WORKFLOW_A2A_GRAPHS_DIR: config.graphsDir
      }
    })
    child.unref()
    const deadline = Date.now() + 20_000
    while (!card && Date.now() < deadline) {
      await sleep(300)
      card = await fetchJson(cardUrl, {method: 'GET'}).catch(() => null)
    }
    if (!card) throw new Error(`A2A Host 在 ${base} 上未能启动（已尝试拉起 ${hostEntry}；可用 node integrations/a2a/host.mjs 手动启动查看报错）。`)
  }
  const token = await readToken(config)
  const hostCard = card as AgentCard
  // A responding card does not mean "our" host: a stale manually-started host
  // (or another plugin copy sharing the port) keeps its own token in memory
  // while this token file may have been regenerated since. Compare the card's
  // token fingerprint with ours up front so the mismatch surfaces as an
  // actionable error naming the occupying pid, not as an opaque 401 per call.
  const tokenHint = createHash('sha256').update(token).digest('hex').slice(0, 12)
  if (hostCard.tokenHint && hostCard.tokenHint !== tokenHint) {
    throw new Error([
      `端口 ${config.a2aPort} 上的 A2A Host（PID ${hostCard.pid ?? '未知'}）使用的 token 与当前 token 文件 ${config.tokenFile} 不匹配：它是在 token 文件重建之前启动的遗留进程，或属于另一个插件目录。`,
      '请结束该进程后重试（任务数据与登录档案不受影响），或在插件配置中更换 a2aPort。'
    ].join('\n'))
  }
  return {port: config.a2aPort, token, card: hostCard}
}

async function readToken(config: WorkflowPluginConfig): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const token = (await readFile(config.tokenFile, 'utf8')).trim()
      if (token) return token
    } catch { /* first start writes the token asynchronously */ }
    await sleep(200)
  }
  throw new Error(`未读到 A2A Host token 文件 ${config.tokenFile}。请确认插件包完整（含 integrations/a2a/host.mjs 与 runtime 快照），或手动运行一次 host 生成 token。`)
}

async function rpc(config: WorkflowPluginConfig, token: string, method: string, params: unknown): Promise<unknown> {
  let payload
  try {
    payload = await fetchJson(`http://127.0.0.1:${config.a2aPort}/a2a/v1`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
      body: JSON.stringify({jsonrpc: '2.0', id: `plugin-${randomUUID()}`, method, params})
    }) as {result?: unknown, error?: {code?: number, message?: string}}
  } catch (error) {
    // Hosts built before the card carried a token fingerprint cannot be
    // pre-checked in ensureHost; keep their 401 actionable too.
    if (error instanceof Error && error.message.startsWith('HTTP 401')) {
      throw new Error(`A2A ${method} 被拒（401 unauthorized）：端口 ${config.a2aPort} 上的 Host 持有不同的 token——通常是遗留的手动启动进程（node integrations/a2a/host.mjs）或 token 文件被重建。请结束该进程后重试，或在插件配置中更换 a2aPort。`)
    }
    throw error
  }
  if (payload.error) throw new Error(`A2A ${method} 失败（${payload.error.code ?? ''} ${payload.error.message ?? ''}）`)
  return payload.result
}

export async function listGraphs(config: WorkflowPluginConfig, token: string): Promise<GraphView[]> {
  const result = await rpc(config, token, 'graphs/list', {}) as {graphs?: GraphView[]}
  return result?.graphs ?? []
}

export async function sendTask(config: WorkflowPluginConfig, token: string, request: {
  query: string, graph: string, fields?: Record<string, string | number | boolean>, manualFields?: string[], deferMissing?: boolean
}): Promise<A2aTaskView> {
  const result = await rpc(config, token, 'SendMessage', {
    message: {
      messageId: `openclaw-${randomUUID()}`,
      role: 'ROLE_USER',
      parts: [
        {kind: 'text', text: request.query},
        {kind: 'data', data: {
          graph: request.graph,
          ...(request.fields && Object.keys(request.fields).length ? {fields: request.fields} : {}),
          ...(request.manualFields?.length ? {manual_fields: request.manualFields} : {}),
          ...(request.deferMissing ? {defer_missing: true} : {})
        }}
      ]
    },
    configuration: {returnImmediately: true}
  }) as {task?: A2aTaskView}
  if (!result?.task) throw new Error('A2A SendMessage 未返回任务对象。')
  return result.task
}

export async function queryTask(config: WorkflowPluginConfig, token: string, id: string): Promise<A2aTaskView> {
  const result = await rpc(config, token, 'GetTask', {id}) as {task?: A2aTaskView}
  if (!result?.task) throw new Error(`A2A GetTask 未返回任务 ${id}。`)
  return result.task
}

// Terminal-wait poller for the dispatching turn: the dispatch tool call
// holds the turn open while the runtime works (browser, manual login,
// execution) and returns as soon as the task leaves the working state — the
// deadline is only a ceiling against hanging, not a duration to sit through.
// Polling happens here in the plugin rather than through the host's blocking
// SendMessage so a user abort still returns the task id with the current
// state instead of discarding an in-flight RPC response.
export async function pollUntilTerminal(
  view: A2aTaskView,
  fetchView: () => Promise<A2aTaskView>,
  timeoutMs: number,
  signal?: AbortSignal,
  intervalMs = 1000
): Promise<A2aTaskView> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (view.status.state === 'TASK_STATE_WORKING' && Date.now() < deadline && !signal?.aborted) {
    await sleep(Math.max(1, Math.min(intervalMs, deadline - Date.now())))
    if (signal?.aborted) break
    // A transiently unreachable host keeps the previous view and keeps
    // waiting: the deadline bounds the loop and the task keeps running
    // browser-side whether or not we can see it this second.
    view = await fetchView().catch(() => view)
  }
  return view
}

export async function waitForTerminal(config: WorkflowPluginConfig, token: string, task: A2aTaskView, timeoutMs: number, signal?: AbortSignal): Promise<A2aTaskView> {
  return pollUntilTerminal(task, () => queryTask(config, token, task.id), timeoutMs, signal)
}
