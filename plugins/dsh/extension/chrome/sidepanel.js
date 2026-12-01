// Klein Workflow Chrome Side Panel — communicates with background.js via chrome.runtime
const $ = id => document.getElementById(id);
// provenance: how did this instance come to exist? (tab vs docked)
chrome.tabs.getCurrent().then(t => console.log('[klein-panel] instance start: tab=' + (t ? t.id + ' opener=' + t.openerTabId + ' url=' + t.url.slice(0, 60) : 'none (docked)') + ' referrer=' + (document.referrer || '-') + ' innerWidth=' + innerWidth)).catch(() => {});
let latest, busy = false, seeded = false, takeoverRequested = false, autoClaimed = null;
let runStartedAt = null, lastEventCount = 0, elapsedTimer = null, pluginOrigin = '', pluginSession = '';

const META = {
  PREFLIGHT:         { label: '准备就绪',   icon: '⚙️', cls: 'run'  },
  RUNNING:           { label: '智能体执行中', icon: '🤖', cls: 'run'  },
  WAITING_USER:      { label: '等待你的决策', icon: '✋', cls: 'wait' },
  HUMAN_ACTIVE:      { label: '由你操作',   icon: '👤', cls: 'human'},
  RECONCILING:       { label: '正在核对',   icon: '🔄', cls: 'run'  },
  COMPLETED:         { label: '已完成',     icon: '✅', cls: 'ok'   },
  RECOVERY_REQUIRED: { label: '需要处理',   icon: '⚠️', cls: 'err'  },
};
// Display labels come from the site-pack (labels.json or site.json `labels`):
//   { node: {…}, workflow: {…}, field: {…}, output: {…}, statusValue: {…} }
// plus `writeTools` for the running bundle. Without them the panel shows raw
// ids and values.
const NODE_LABELS = {}, WORKFLOW_LABELS = {}, FIELD_LABELS = {}, OUTPUT_LABELS = {}, STATUS_VALUES = {}, OUTPUT_BY_WORKFLOW = {};
const STATUS_VALUE_LABELS = STATUS_VALUES;
const statusValue = v => { const s = String(v ?? ''); return STATUS_VALUE_LABELS[s] ?? STATUS_VALUE_LABELS[s.toLowerCase()] ?? s; };
const wfLabel = id => WORKFLOW_LABELS[id] ?? (id ? id.replace(/[._]/g, ' ') : '');
let writeTools = null, labelsFor = '';
async function loadLabels(workflowId) {
  if (!pluginOrigin || labelsFor === workflowId) return;
  labelsFor = workflowId;
  try {
    const r = await fetch(pluginOrigin + '/klein/labels?bundle=' + encodeURIComponent(workflowId), { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return;
    const j = await r.json();
    for (const [target, src] of [[NODE_LABELS, j.node], [WORKFLOW_LABELS, j.workflow], [FIELD_LABELS, j.field], [OUTPUT_LABELS, j.output], [STATUS_VALUES, j.statusValue]]) Object.assign(target, src ?? {});
    if (Array.isArray(j.writeTools)) writeTools = j.writeTools;
    if (j.outputByWorkflow && typeof j.outputByWorkflow === 'object') Object.assign(OUTPUT_BY_WORKFLOW, j.outputByWorkflow);
    // The pipeline AND the results card were most likely built before this
    // fetch resolved — the pipeline with raw node ids, the results with every
    // node counted as a write because writeTools was still unknown. Both only
    // rebuild when their own key changes; invalidate them once so the labels
    // and the real write set land, then repaint.
    const pipe = document.getElementById('pipe'); if (pipe) delete pipe.dataset.key;
    const rows = document.getElementById('output-rows'); if (rows) delete rows.dataset.k;
    if (latest) render(latest);
  } catch { /* labels are optional */ }
}

const CTA = {
  WAITING_USER: { title: '✋ AI 停下了，等你决定', steps: ['在右边的网页里填写/选择缺失的内容', '填好后回到这里点「交还继续」'] },
  HUMAN_ACTIVE: { title: '👤 现在由你操作', steps: ['在网页里完成你的部分', '完成后点「交还继续」，AI 接着跑'] },
  RECOVERY_REQUIRED: { title: '⚠️ 需要处理', steps: ['查看网页上的实际状态，确认是否已提交', '不要重复提交；点「结束」后重新启动'] },
  RUNNING: { title: '🤖 AI 正在操作网页', steps: ['不用做任何事，看右边的网页即可', '需要你决定时 AI 会自动停下'] },
};

async function send(message) {
  const r = await chrome.runtime.sendMessage(message);
  if (!r?.ok) throw Error(r?.error ?? '连接已断开');
  return r.data;
}
function showError(msg) { const e = $('error'); e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
const fmtTime = iso => { try { return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return ''; } };

function render(data) {
  latest = data;
  const s = data.state, connected = data.connection === 'connected';
  if (s?.workflow_id && labelsFor !== s.workflow_id) void loadLabels(s.workflow_id);
  // ---- strip ----
  const dot = $('conn-dot'), txt = $('conn-txt');
  dot.className = 'dot ' + (connected ? 'on' : data.connection === 'connecting' ? 'connecting' : '');
  const stripTxt = connected ? `<b>已连接</b> · ${escapeHtml(data.tab?.title ?? '目标网页')}` : data.connection === 'connecting' ? '<b>连接中…</b>' : '<b>未连接</b> · 等待工作流';
  if (txt.dataset.k !== stripTxt) { txt.dataset.k = stripTxt; txt.innerHTML = stripTxt; }
  $('tab-url').textContent = data.tab?.url ?? '';
  // ---- panels ----
  $('setup').classList.toggle('show', !connected && data.connection !== 'connecting');
  $('session').style.display = connected ? 'contents' : 'none';
  $('actions').style.display = (data.connection !== 'disconnected') ? 'flex' : 'none';
  if (data.error) showError(data.error);
  if (!s) return;

  const meta = META[s.state] ?? { label: s.state, icon: '❓', cls: '' };
  if (!seeded && data.definition) { $('input').value = data.draft ?? JSON.stringify(data.definition.initial_input ?? {}, null, 2); seeded = true; }
  // A new run (engine back in PREFLIGHT with a fresh handoff) re-arms the button.
  if (s.state === 'PREFLIGHT') askAgentSent = false;

  // ---- hero ----
  const hero = $('hero'); hero.className = 'hero ' + meta.cls;
  $('hero-icon').textContent = meta.icon;
  // definition is only present in PREFLIGHT; after auto-start the engine's
  // workflow_id is all we have, so map it to a name instead of showing the id.
  $('workflow').textContent = shortName(data.definition?.description ?? wfLabel(s.workflow_id));
  $('wf-id').textContent = wfLabel(s.workflow_id);
  const badge = $('status'); badge.textContent = meta.label; badge.className = 'badge ' + meta.cls;

  // ---- progress bar ----
  const nodes = s.nodes ?? [];
  const done = nodes.filter(n => n.status === 'completed').length;
  const skipped = nodes.filter(n => n.status === 'skipped').length;
  // a skipped step is resolved, not done: count it for the bar, explain it in words
  const pct = nodes.length ? (done + skipped) / nodes.length : 0;
  const fill = $('bar-fill'); fill.style.width = (pct * 100) + '%'; fill.classList.toggle('done', s.state === 'COMPLETED');
  $('progress-txt').textContent = skipped
    ? `${done} / ${nodes.length} 节点 · ${skipped} 步按条件跳过${s.state === 'COMPLETED' ? ' · 已结束' : ''}`
    : `${done} / ${nodes.length} 节点${s.state === 'COMPLETED' ? ' · 全部完成' : ''}`;
  if (['RUNNING', 'WAITING_USER', 'HUMAN_ACTIVE', 'RECONCILING'].includes(s.state)) {
    if (!runStartedAt) runStartedAt = Date.now();
    if (!elapsedTimer) startElapsed();
  }
  if (s.state === 'COMPLETED' && elapsedTimer) stopElapsed(Math.round((Date.now() - (runStartedAt ?? Date.now())) / 1000));

  // ---- pipeline (DOM reused: rebuild only when the node set changes; otherwise
  // update text in place so 350ms state pushes do not replay the slide-in) ----
  const events = (s.events ?? []);
  const isHuman = s.state === 'HUMAN_ACTIVE', isWait = s.state === 'WAITING_USER';
  const nodeKey = nodes.map(n => n.id).join('|');
  if ($('pipe').dataset.key !== nodeKey) {
    $('pipe').dataset.key = nodeKey;
    $('pipe').replaceChildren(...nodes.map((n, i) => {
      const row = document.createElement('div'); row.className = 'node'; row.dataset.node = n.id;
      const rail = document.createElement('div'); rail.className = 'rail';
      const icon = document.createElement('div'); icon.className = 'icon';
      rail.appendChild(icon);
      const body = document.createElement('div'); body.className = 'body';
      const name = document.createElement('div'); name.className = 'name';
      const label = document.createElement('span'); label.textContent = NODE_LABELS[n.id] ?? n.id;
      const st = document.createElement('span'); st.className = 'state';
      name.append(label, st);
      const evs = document.createElement('div'); evs.className = 'events';
      body.append(name, evs);
      row.append(rail, body);
      return row;
    }));
  }
  const prevEventCount = lastEventCount;
  nodes.forEach((n, i) => {
    const isDone = n.status === 'completed', isActive = n.id === s.current_node && !isDone;
    const isError = isActive && s.state === 'RECOVERY_REQUIRED';
    const row = $('pipe').querySelector(`[data-node="${CSS.escape(n.id)}"]`); if (!row) return;
    row.className = 'node ' + (isDone ? 'done' : isActive ? 'active' : '') + (isActive && isWait ? ' wait' : '') + (isActive && isHuman ? ' human' : '') + (isError ? ' error' : '');
    const icon = row.querySelector('.icon');
    let iconKey;
    if (isDone) iconKey = 'done'; else if (isActive && isWait) iconKey = 'wait'; else if (isActive && isHuman) iconKey = 'human';
    else if (isActive && (s.state === 'RUNNING' || s.state === 'RECONCILING')) iconKey = 'spin'; else if (isError) iconKey = 'err'; else iconKey = 'n' + (i + 1);
    if (icon.dataset.k !== iconKey) {
      icon.dataset.k = iconKey;
      icon.textContent = '';
      if (iconKey === 'done') icon.textContent = '✓';
      else if (iconKey === 'wait') icon.textContent = '✋';
      else if (iconKey === 'human') icon.textContent = '👤';
      else if (iconKey === 'spin') { const sp = document.createElement('div'); sp.className = 'spin'; icon.appendChild(sp); }
      else if (iconKey === 'err') icon.textContent = '!';
      else icon.textContent = String(i + 1);
    }
    const st = row.querySelector('.state');
    const stTxt = isDone ? '已完成' : isActive ? (isWait ? '等你填写' : isHuman ? '由你操作' : isError ? '出错' : s.state === 'RECONCILING' ? '核对中' : '执行中') : n.status === 'skipped' ? '已跳过' : '待执行';
    if (st.textContent !== stTxt) st.textContent = stTxt;
    // events: only append new ones; never rebuild
    const evs = row.querySelector('.events');
    const nodeEvents = events.filter(e => e.node === n.id).slice(-4);
    const showEvents = nodeEvents.length && (isActive || isDone);
    evs.style.display = showEvents ? 'flex' : 'none';
    if (showEvents) {
      const have = evs.children.length;
      for (let k = have; k < nodeEvents.length; k++) {
        const e = nodeEvents[k];
        const ev = document.createElement('div'); ev.className = 'ev' + (k === nodeEvents.length - 1 && events.indexOf(e) >= prevEventCount ? ' new' : '');
        ev.innerHTML = `<span class="t">${fmtTime(e.at)}</span>${escapeHtml(prettyEvent(e.type))}${e.detail ? ' · ' + escapeHtml(String(e.detail).slice(0, 40)) : ''}`;
        evs.appendChild(ev);
      }
      // drop the .new highlight after a moment so it does not stay lit
      evs.querySelectorAll('.ev.new').forEach(el => setTimeout(() => el.classList.remove('new'), 1500));
    }
  });
  lastEventCount = events.length;

  // ---- runtime context card ----
  const env = document.querySelector('.env');
  if (env) {
    env.classList.add('show');
    const set = (id, v) => { const el = $(id); if (el && el.textContent !== v) el.textContent = v; };
    set('env-url', data.tab?.url ? data.tab.url.replace(/^https?:\/\//, '').slice(0, 60) : '—');
    const tabTitle = data.tab?.title ?? '';
    set('env-user', tabTitle ? tabTitle.split(' - ').pop() : '—');
    set('env-pair', connected ? '已配对 · 调试通道就绪' : '未配对');
    set('env-wf', wfLabel(s.workflow_id));
  }

  // ---- CTA (rebuild only when state or missing set changes) ----
  const cta = CTA[s.state];
  $('cta').classList.toggle('show', !!cta);
  if (cta) {
    const missing = s.handoff?.missing ?? [];
    const ctaKey = s.state + '|' + missing.join(',');
    if ($('cta').dataset.key !== ctaKey) {
      $('cta').dataset.key = ctaKey;
      $('cta-title').textContent = cta.title;
      $('cta-steps').replaceChildren(...cta.steps.map((t, i) => { const d = document.createElement('div'); d.className = 'cta-step'; d.innerHTML = `<span class="cta-num">${i + 1}</span><span>${escapeHtml(t)}</span>`; return d; }));
      $('chips').replaceChildren(...missing.map(f => { const c = document.createElement('span'); c.className = 'chip'; c.textContent = FIELD_LABELS[f] ?? f; return c; }));
    }
  }

  // ---- input / output ----
  const pre = s.state === 'PREFLIGHT';
  $('input-card').classList.toggle('show', pre);
  if (pre) { $('description').textContent = data.definition?.description ?? ''; $('input').disabled = false; $('start').disabled = busy; }

  const outs = s.outputs ?? {};
  // Prefer the LAST write's read-back (the outcome the user waited for).
  // Only WRITE nodes' outputs count as results: a form node's output is its
  // verify read-back (the record AFTER the write). Read nodes hold pre-write
  // snapshots and would show stale states. Which tools write is declared by the
  // bundle catalog (/klein/labels → writeTools); until that is known every node
  // with an object output counts.
  const writeIds = new Set((s.nodes ?? []).filter(n => !writeTools || writeTools.includes(n.tool)).map(n => n.id));
  const writeOuts = Object.entries(outs).filter(([k, d]) => writeIds.has(k) && d && typeof d === 'object' && !('items' in d));
  const scalar = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && typeof v !== 'object'));
  // A form node's output is the verify read-back: the WHOLE record after the
  // write, not just the fields the human typed. Showing every scalar dumps
  // ids and timestamps the visitor never asked for. What to show is the
  // site-pack's call, in this order: labels.json `outputByWorkflow[<id>]`
  // (exact fields for this workflow), else every field with an `output`
  // label, else id/ticket_id + status.
  const pick = o => {
    const s2 = scalar(o);
    const declared = OUTPUT_BY_WORKFLOW[s.workflow_id];
    const keys = Array.isArray(declared) && declared.length ? declared.filter(k => k in s2)
      : Object.keys(OUTPUT_LABELS).filter(k => k in s2);
    const shown = keys.length ? keys : ['id', 'ticket_id', 'status'].filter(k => k in s2);
    return Object.fromEntries(shown.map(k => [k, s2[k]]));
  };
  let filtered;
  if (writeOuts.length > 1) {
    // A multi-write workflow (a lifecycle, say) is a story of several records:
    // one line per write, in order, named after the step — so the visitor sees
    // everything that was done, not only the last one.
    filtered = {};
    for (const [nodeId, out] of writeOuts) {
      const s2 = scalar(out);
      const id = s2.id ?? s2.ticket_id ?? '';
      const label = NODE_LABELS[nodeId] ?? nodeId;
      filtered[label] = [id, statusValue(s2.status)].filter(Boolean).join(' · ') || JSON.stringify(s2).slice(0, 60);
    }
  } else {
    filtered = writeOuts.length ? pick(writeOuts[writeOuts.length - 1][1]) : {};
  }
  const hasOut = s.state === 'COMPLETED' && Object.keys(filtered).length > 0;
  $('output').classList.toggle('show', hasOut);
  if (hasOut) {
    const outKey = JSON.stringify(filtered);
    if ($('output-rows').dataset.k !== outKey) {
      $('output-rows').dataset.k = outKey;
      const rows = [];
      for (const [k, v] of Object.entries(filtered)) {
        const kk = document.createElement('span'); kk.className = 'k'; kk.textContent = OUTPUT_LABELS[k] ?? k;
        const vv = document.createElement('span'); vv.className = 'v'; vv.textContent = statusValue(v);
        rows.push(kk, vv);
      }
      $('output-rows').replaceChildren(...rows);
    }
  }

  // ---- buttons ----
  if (s.state !== 'RUNNING') takeoverRequested = false;
  // A gate hands the page to the visitor immediately: no "我来填写" click.
  // The engine only unlocks the page in HUMAN_ACTIVE, so the panel claims the
  // handoff the moment WAITING_USER arrives. One claim per handoff id; a
  // hand-back that bounces back to WAITING_USER (field still missing) gets a
  // fresh id and is claimed again. Only a mid-run grab (RUNNING) stays manual.
  if (s.state === 'WAITING_USER' && s.handoff?.id && s.handoff.id !== autoClaimed) {
    autoClaimed = s.handoff.id;
    send({ type: 'action', action: 'takeover' }).then(() => send({ type: 'focus' })).catch(() => { autoClaimed = null; });
  }
  $('focus').hidden = !['WAITING_USER', 'HUMAN_ACTIVE'].includes(s.state);
  $('takeover').hidden = s.state !== 'RUNNING';
  $('takeover').disabled = takeoverRequested;
  $('takeover').textContent = takeoverRequested ? '等待结清…' : '✋ 我要接管';
  $('back').hidden = $('confirm').hidden = s.state !== 'HUMAN_ACTIVE';
  $('back').disabled = $('confirm').disabled = busy;
  // "结束" is available in every settled state — including WAITING_USER, where
  // a visitor may want to walk away mid-demo. Only RUNNING hides it: ending
  // while the engine is writing would leave an unknown outcome.
  $('disconnect').hidden = !['COMPLETED', 'RECOVERY_REQUIRED', 'PREFLIGHT', 'WAITING_USER', 'HUMAN_ACTIVE'].includes(s.state);
  $('disconnect').textContent = s.state === 'RECOVERY_REQUIRED' ? '结束运行' : (s.state === 'COMPLETED' ? '结束并关闭' : '放弃并结束');
  $('disconnect').disabled = busy;
  // "让 AI 看看": only when the run stopped abnormally. Hands the failure to the
  // chat (same dsh session) so the model explains it in plain words and offers
  // the next step. Hidden once asked, so it cannot be spammed.
  $('ask-agent').hidden = s.state !== 'RECOVERY_REQUIRED' || askAgentSent;
  $('ask-agent').disabled = busy;
}

let askAgentSent = false;
$('ask-agent').onclick = async () => {
  askAgentSent = true; render(latest);
  $('error').textContent = '已请 AI 诊断这次中断，请看 dsh 聊天窗口里的回复。';
  try {
    const r = await fetch(pluginOrigin + '/klein/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: pluginSession, kind: 'ask' }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) $('error').textContent = j.error ? `没能请到 AI：${j.error}` : `没能请到 AI（${r.status}）`;
  } catch (e) { $('error').textContent = '没能请到 AI：' + (e.message || e); }
};

// "[tag] 任务名：细节…" → "任务名"
function shortName(desc) { const s = (desc ?? '').replace(/^\[[^\]]*\]\s*/, '').split(/[:：]/)[0]; return s.trim() || '当前任务'; }
function prettyEvent(t) {
  return ({ 'page.bound': '页面已就位', 'mcp.read': '读取接口', 'mcp.form': '提交表单', 'write.observed': '写入已捕获', 'node.verified': '回读核验通过', 'handoff.required': '需要人工', 'runtime.stopped': '已停止', 'handoff.claimed': '已接管', 'handoff.returned': '已交还' })[t] ?? t;
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function startElapsed() { stopElapsed(null); elapsedTimer = setInterval(() => { if (runStartedAt) { const s = Math.round((Date.now() - runStartedAt) / 1000); $('elapsed').textContent = `用时 ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; } }, 1000); }
function stopElapsed(finalSec) { if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; } if (finalSec != null) $('elapsed').textContent = `用时 ${Math.floor(finalSec / 60)}:${String(finalSec % 60).padStart(2, '0')}`; }

async function action(fn) { try { showError(''); await fn(); } catch (e) { showError(e.message); } }
async function busyAction(fn) { busy = true; render(latest); try { await fn(); } finally { busy = false; render(latest); } }

$('connect').onclick = () => action(() => send({ type: 'connect', token: $('token').value.trim(), endpoint: $('endpoint').value.trim() }));
$('focus').onclick = () => action(() => send({ type: 'focus' }));
$('input').oninput = () => send({ type: 'draft', value: $('input').value }).catch(e => showError(e.message));
$('start').onclick = () => action(() => busyAction(() => send({ type: 'action', action: 'start', args: { input: JSON.parse($('input').value) } })));
$('takeover').onclick = () => action(async () => {
  takeoverRequested = true; render(latest);
  try { await send({ type: 'action', action: 'takeover' }); await send({ type: 'focus' }); }
  catch (e) { takeoverRequested = false; render(latest); throw e; }
});
for (const id of ['back', 'confirm']) $(id).onclick = () => action(() => busyAction(async () => {
  const s = (await send({ type: 'snapshot' })).state;
  await send({ type: 'action', action: 'return', args: { handoff_id: s.handoff?.id, expected_state_version: s.state_version, accept_current_content: id === 'confirm' } });
}));
$('disconnect').onclick = () => action(async () => {
  // "结束" ends the whole run: the plugin snapshots the engine's last state
  // (so the chat can report COMPLETED/ABORTED), kills the bridge and closes
  // this browser. It never falls back to the bridge's `release`, which would
  // just drop back to the PREFLIGHT form and leave the browser open.
  showError('');
  // A completed run goes back to the chat as a result first, while the engine
  // is still up to be read: the model then knows what was achieved (ticket ids,
  // final states) and can answer follow-ups from the outcome, not from memory.
  // Abandoned/failed runs carry nothing worth reporting — the abort snapshot
  // still records ABORTED for workflow_status.
  const completed = latest?.state?.state === 'COMPLETED';
  if (completed && pluginOrigin) {
    const rep = await fetch(pluginOrigin + '/klein/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: pluginSession, kind: 'result' }) }).catch(() => null);
    if (!rep?.ok) showError('结果没能带回聊天（' + (rep?.status ?? '网络') + '），关闭后仍可在聊天里问「完成了吗」。');
  }
  const r = pluginOrigin
    ? await fetch(pluginOrigin + '/klein/abort', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: pluginSession }) }).catch(() => null)
    : null;
  if (r?.ok) { renderEnded(); return; }
  // Plugin unreachable (e.g. auto-launch did not run): local teardown instead.
  try { await send({ type: 'disconnect' }); } catch { /* already gone */ }
  renderEnded();
});
function renderEnded() {
  pairedOnce = true; // block autoPair from re-pairing
  latest = { ...latest, connection: 'disconnected', state: null, ended: true };
  const txt = document.getElementById('conn-txt'); txt.dataset.k = 'ended'; txt.innerHTML = '<b>已结束</b> · 运行已关闭';
  document.getElementById('conn-dot').className = 'dot';
  document.getElementById('session').style.display = 'none';
  document.getElementById('setup').classList.remove('show');
  document.getElementById('actions').style.display = 'none';
  const idle = document.createElement('div'); idle.className = 'card show'; idle.id = 'ended-card';
  idle.innerHTML = '<h3 style="color:var(--text)">运行已结束</h3><div class="sub">浏览器即将关闭。结果已回传到 dsh 聊天。</div>';
  document.getElementById('setup').before(idle);
}

chrome.runtime.onMessage.addListener(m => { if (m.type === 'update') render(m.data); });
const saved = await chrome.storage.session.get(['pairingToken', 'autoPair']);
$('token').value = saved.pairingToken ?? '';
render(await send({ type: 'snapshot' }));
document.documentElement.dataset.ready = 'true';

// ---- auto-launch: pair + start by ourselves when instructed via storage ----
// The docked panel may already be instantiated (Chrome pre-renders side
// panels) before the launcher writes autoPair, so read once at load AND
// subscribe to storage changes. A lock keeps two instances from consuming
// the same instruction.
let pairing = false, pairedOnce = false;
async function tryAutoPair(ap) {
  if (!ap || ap.consumed || pairedOnce || pairing) return;
  // Each browser instance has its own storage.session, so an autoPair here
  // is always for this browser — no cross-session filtering needed.
  pairing = true;
  try {
    pluginOrigin = ap.pluginOrigin || ''; pluginSession = ap.session || '';
    void loadLabels(latest?.state?.workflow_id ?? '');
    $('endpoint').value = ap.endpoint; $('token').value = ap.token;
    runStartedAt = Date.now();
    // The bridge starts the engine on hello; on a cold start that can exceed the
    // extension's connect timeout. Retry a few times before giving up — the
    // pairing token stays valid as long as the bridge is up.
    let paired = false;
    for (let attempt = 1; attempt <= 4 && !paired; attempt++) {
      try { await send({ type: 'connect', token: ap.token, endpoint: ap.endpoint }); paired = true; }
      catch (e) { showError(`连接中（第 ${attempt} 次）：${e.message}`); await new Promise(r => setTimeout(r, 3000)); }
    }
    if (paired) {
      pairedOnce = true;
      showError('');
      await chrome.storage.session.set({ autoPair: { ...ap, consumed: true } });
      if (ap.autoStart) {
        // Wait for the bridge's first state push to render PREFLIGHT (the
        // Start button only exists then), up to ~20s; cold engines are slow.
        for (let i = 0; i < 40; i++) {
          if ($('input-card').classList.contains('show') && !$('start')?.hidden) break;
          await new Promise(r => setTimeout(r, 500));
        }
        if ($('input-card').classList.contains('show')) await action(() => busyAction(() => send({ type: 'action', action: 'start', args: { input: ap.input ?? JSON.parse($('input').value) } })));
      }
    }
  } finally { pairing = false; }
}
await tryAutoPair(saved.autoPair);
chrome.storage.session.onChanged.addListener((ch) => { if (ch.autoPair?.newValue) void tryAutoPair(ch.autoPair.newValue); });
