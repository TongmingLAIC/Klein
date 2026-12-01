// Sidebar host for the shared runtime. Element ids (#input/#start/#takeover/
// #back/#confirm/#status) intentionally match the retired console page so
// launchers and verify scripts keep one way to drive the host UI.
import {describeError,labelOf} from './errors.js';
import {parseTaskInput} from './input.js';
const $=id=>document.getElementById(id);
let latest,renderedState,busy=false,takeoverPending=false;
const labels={PREFLIGHT:'准备就绪',RUNNING:'Agent 执行中',WAITING_USER:'等待你接管',HUMAN_ACTIVE:'由你操作',RECONCILING:'核对修改中',COMPLETED:'已完成',RECOVERY_REQUIRED:'需要核实'};
async function send(message){const r=await chrome.runtime.sendMessage(message);if(!r.ok)throw new Error(r.error);return r.data;}
// Engine stop codes reach the panel as plain strings (409 code → bridge →
// background → here); describeError renders them with the same plain-language
// wording the OpenClaw chat side reports, falling back to the raw string for
// unknown codes.
function showError(message){const text=describeError(message,latest?.state);$('error').textContent=text;$('error').hidden=!text;}
// Deleting a whole line commonly leaves a trailing comma behind. Tolerate that
// single editing artifact so removing a parameter still starts the task; the
// engine then hands the genuinely missing field to the user on the page.
const parseInput=()=>{try{return parseTaskInput($('input').value);}catch{return null;}};
// Users read the task as natural language; raw JSON stays folded under
// "advanced". Values come from the engine after start, from the local
// editor before that.
function renderParams(s){
  const values=s.input??(s.state==='PREFLIGHT'?parseInput():null);
  $('params').replaceChildren(...(s.task?.parameters??[]).map(p=>{
    const li=document.createElement('li'),name=document.createElement('span'),value=document.createElement('span');
    const v=values?.[p.name];name.textContent=p.label;
    value.textContent=v===undefined||v===null?'待填':typeof v==='object'?JSON.stringify(v):String(v);
    li.append(name,value);return li;}));
}
function render(data){
  latest=data;const s=data.state,connected=data.connection==='connected';
  $('setup').hidden=connected;$('session').hidden=!connected;
  $('connect').disabled=data.connection==='connecting';$('connect').textContent=data.connection==='connecting'?'正在绑定网页…':'连接当前标签页';
  if(data.error)showError(data.error);if(!s)return;
  document.body.dataset.version=s.state_version;
  $('focus').textContent=data.tab?.url||'';
  $('status').textContent=labels[s.state]||s.state;
  $('task-desc').textContent=s.task?.description||'';
  renderParams(s);
  const inputting=s.state==='PREFLIGHT';
  $('advanced').hidden=!inputting;$('input').disabled=!inputting;$('start').hidden=!inputting;$('start').disabled=busy;
  if(s.state!==renderedState){takeoverPending=false;renderedState=s.state;}
  $('takeover').hidden=!['RUNNING','WAITING_USER'].includes(s.state);$('takeover').disabled=takeoverPending;
  $('takeover').textContent=s.state==='WAITING_USER'?'开始接管网页':'我要接管网页';
  $('back').hidden=s.state!=='HUMAN_ACTIVE';$('back').disabled=busy;
  $('confirm').hidden=s.state!=='HUMAN_ACTIVE'||!s.handoff?.missing?.length;$('confirm').disabled=busy;
  $('disconnect').disabled=busy||!['PREFLIGHT','COMPLETED','RECOVERY_REQUIRED'].includes(s.state);
  const messages={PREFLIGHT:'确认任务内容后点击开始。Agent 使用已登录的原网页。',RUNNING:'可以在左侧查看变化，也可以随时点击接管。',HUMAN_ACTIVE:'现在可以直接修改左侧网页。完成后点击交还，Agent 会以最新内容继续。',RECONCILING:'正在核对你修改后的内容与保存结果。',COMPLETED:'任务已完成，保存结果已通过官方回读核验。页面已交还，可自由操作。',RECOVERY_REQUIRED:'存在未核实的写入，已停止后续执行。页面已交还：请在左侧核实实际保存结果，核实前不要重复提交；核实后断开本连接，再决定是否重新发起。'};
  $('message').textContent=s.state==='WAITING_USER'?(s.handoff?.missing?.length?`缺少字段：${s.handoff.missing.map(name=>labelOf(s,name)).join('、')}。接管后在原网页补充。`:'Agent 请求接管。'):(messages[s.state]||labels[s.state]||'');
  // Raw outputs are engine-level data users cannot read; the launcher's done
  // line (taskDisplay.done) or the generic verified message says it instead.
  if(s.state==='COMPLETED'&&s.task?.done)$('message').textContent=`${s.task.done}页面已交还，可自由操作。`;
  $('nodes').replaceChildren(...s.nodes.map(n=>{const d=document.createElement('div');d.className='node';const left=document.createElement('span'),right=document.createElement('span');left.textContent=`${n.id} · ${n.tool}`;right.textContent={completed:'✓',skipped:'跳过',pending:n.id===s.current_node?'执行中':'待执行'}[n.status]??n.status;d.append(left,right);return d;}));
  // Raw JSON stays for support, but the two values a user actually reads —
  // the missing-field list and the stop reason — use task-card wording.
  const detail=s.handoff&&{...s.handoff,missing:s.handoff.missing?.map(name=>labelOf(s,name)),reason:{missing_input:'缺少字段',requested:'用户请求接管'}[s.handoff.reason]??s.handoff.reason};
  $('detail').textContent=JSON.stringify({handoff:detail??null,error:s.error?describeError(s.error,s):null},null,2);
}
async function action(operation){try{showError('');await operation();}catch(e){showError(e.message);}}
$('connect').onclick=()=>action(()=>send({type:'connect',token:$('token').value.trim()}));
$('focus').onclick=()=>action(()=>send({type:'focus'}));
$('start').onclick=()=>action(async()=>{let input;try{input=parseTaskInput($('input').value);}catch(e){throw new Error(`任务参数 JSON 有语法错误（${e.message}）。删除整行时请同时去掉上一行末尾的逗号；缺少的字段可以直接留空，开始后会由你在原网页补充。`);}busy=true;render(latest);try{await send({type:'action',action:'start',args:{input}});}finally{busy=false;render(latest);}});
$('takeover').onclick=()=>action(async()=>{takeoverPending=true;render(latest);try{await send({type:'action',action:'takeover'});}catch(error){takeoverPending=false;render(latest);throw error;}});
const handBack=(accept_current_content=false)=>action(async()=>{const s=latest.state;busy=true;render(latest);try{await send({type:'action',action:'return',args:{handoff_id:s.handoff?.id,expected_state_version:s.state_version,accept_current_content}});}finally{busy=false;render(latest);}});
$('back').onclick=()=>handBack();
$('confirm').onclick=()=>handBack(true);
$('disconnect').onclick=()=>action(()=>send({type:'disconnect'}));
chrome.runtime.onMessage.addListener(m=>{if(m.type==='update')render(m.data);});
const {pairingToken,panelInput}=await chrome.storage.session.get(['pairingToken','panelInput']);
$('token').value=pairingToken||'';
// Remember the last edited task input for this pairing so a reopened panel
// (native sidebar after the launcher's tab) does not fall back to {}.
if(panelInput&&panelInput.token===pairingToken)$('input').value=panelInput.value;
$('input').addEventListener('input',()=>{void chrome.storage.session.set({panelInput:{token:$('token').value,value:$('input').value}}).catch(()=>{});
  if(latest?.state?.state==='PREFLIGHT')renderParams(latest.state);});
render(await send({type:'snapshot'}));
document.documentElement.dataset.ready='true';
// Opening sidepanel.html as a plain tab (scripted pairing/demos) offers the
// same UI; this button moves it into the browser's native side panel.
const ownTab=await chrome.tabs.getCurrent();
if(ownTab){$('open-sidebar').hidden=false;$('open-sidebar').onclick=()=>action(async()=>{await chrome.sidePanel.open({windowId:ownTab.windowId});await send({type:'focus'});});}
