import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startA2AHost} from '../integrations/a2a/host.mjs';
import {graphFixture} from '../../../../tests/fixtures/graph-app.mjs';

// A2A host protocol behaviour without launching a browser: agent card, token
// auth, catalog listing and the task-shaped rejections the chat side relies on.
const pluginRoot=fileURLToPath(new URL('../',import.meta.url));
await mkdir(join(pluginRoot,'output'),{recursive:true});

async function rpc(host,token,method,params){
  const response=await fetch(`http://127.0.0.1:${host.port}/a2a/v1`,{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
    body:JSON.stringify({jsonrpc:'2.0',id:`test-${randomUUID()}`,method,params})
  });
  return {status:response.status,body:await response.json()};
}
const message=(graph,fields,extra={})=>({message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
  parts:[{kind:'text',text:'帮我新增一条库存'},...(graph||fields||Object.keys(extra).length?[{kind:'data',data:{...(graph?{graph}:{}),...(fields?{fields}:{}),...extra}}]:[])]},
  configuration:{returnImmediately:true}});

test('host serves the card, lists graphs and rejects invalid dispatches task-shaped',{timeout:60000},async()=>{
  const base=await mkdtemp(resolve(pluginRoot,'output','host-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  const directory=join(graphsDir,'fixture');
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'bundle.json'),JSON.stringify(graphFixture()));
  await writeFile(join(directory,'scenario.json'),JSON.stringify({schema:'openclaw.graph/1',name:'fixture',targetUrl:'http://127.0.0.1:1/lookup',
    taskDisplay:{description:'创建一个项目，再在其中创建一条任务。',parameters:[{name:'name',label:'项目名称'}]}}));
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir});
  try{
    const card=await(await fetch(`http://127.0.0.1:${host.port}/.well-known/agent-card.json`)).json();
    assert.equal(card.name,'Klein Runtime Host');
    assert.deepEqual(card.skills.map(s=>s.id),['fixture']);
    // The card identifies the answering host instance so plugin clients can
    // detect a token/data-directory mismatch (e.g. a stale host left on the
    // port) before their first RPC turns it into an opaque 401.
    assert.equal(card.pid,process.pid);
    assert.equal(card.tokenHint,createHash('sha256').update(host.token).digest('hex').slice(0,12));
    // Wrong or missing bearer token never reaches JSON-RPC.
    assert.equal((await rpc(host,'wrong','graphs/list',{})).status,401);
    const listed=await rpc(host,host.token,'graphs/list',{});
    assert.equal(listed.body.result.graphs[0].name,'fixture');
    // Unknown graph → rejected task carrying the installation hint.
    const unknown=await rpc(host,host.token,'SendMessage',message('missing',{}));
    assert.equal(unknown.body.result.task.status.state,'TASK_STATE_REJECTED');
    assert.equal(unknown.body.result.task.extensions.workflowRuntime.error.code,'graph_not_installed');
    assert.match(unknown.body.result.task.extensions.workflowRuntime.error.message,/未安装/);
    // Missing required fields → rejected with the labels to collect in chat.
    const missing=await rpc(host,host.token,'SendMessage',message('fixture',{}));
    const error=missing.body.result.task.extensions.workflowRuntime.error;
    assert.equal(error.code,'invalid_fields');
    assert.match(error.message,/缺少必填字段：项目名称/);
    // Supplied empty numeric text is rejected as well, never silently coerced to zero.
    const emptyNumber=await rpc(host,host.token,'SendMessage',message('fixture',{quota:''}));
    assert.equal(emptyNumber.body.result.task.extensions.workflowRuntime.error.code,'invalid_fields');
    assert.match(emptyNumber.body.result.task.extensions.workflowRuntime.error.message,/空文本不能视为 0/);
    // User-deferred required fields: only an explicit per-field declaration
    // opens the gate — bad shape, unknown names or partially deferred sets
    // stay rejected so the browser never opens on a lazy deferral.
    const badShape=await rpc(host,host.token,'SendMessage',message('fixture',{},{manual_fields:'assignee'}));
    assert.equal(badShape.body.result.task.extensions.workflowRuntime.error.code,'invalid_fields');
    assert.match(badShape.body.result.task.extensions.workflowRuntime.error.message,/manual_fields 需为字段名数组/);
    const unknownManual=await rpc(host,host.token,'SendMessage',message('fixture',{},{manual_fields:['nope']}));
    assert.match(unknownManual.body.result.task.extensions.workflowRuntime.error.message,/nope 未在图中定义/);
    const partiallyDeferred=await rpc(host,host.token,'SendMessage',message('fixture',{},{manual_fields:['assignee']}));
    assert.match(partiallyDeferred.body.result.task.extensions.workflowRuntime.error.message,/缺少必填字段：项目名称/);
    // Blanket deferral (defer_missing) is boolean-gated, then defers every
    // still-missing required field in one statement — see it pass validation
    // below by reaching the busy check, not invalid_fields.
    const badBlanket=await rpc(host,host.token,'SendMessage',message('fixture',{},{defer_missing:'yes'}));
    assert.equal(badBlanket.body.result.task.extensions.workflowRuntime.error.code,'invalid_fields');
    assert.match(badBlanket.body.result.task.extensions.workflowRuntime.error.message,/defer_missing 需为布尔值/);
    // Retrying the same messageId dedupes to the same task.
    assert.equal((await rpc(host,host.token,'GetTask',{id:'t-none'})).body.error.code,-32001);
    const dedupeMessage=message('fixture',{name:'x'});
    const first=await rpc(host,host.token,'SendMessage',dedupeMessage);
    const second=await rpc(host,host.token,'SendMessage',dedupeMessage);
    assert.equal(second.body.result.task.id,first.body.result.task.id);
    // A busy machine rejects a second dispatch while one task is working; the
    // dispatch itself must pass field validation first.
    host.store.create({graph:'fixture',params:{},contextId:'c',messageId:`busy-${randomUUID()}`});
    const busy=await rpc(host,host.token,'SendMessage',message('fixture',{name:'x',quota:1,enabled:false,level:'high',tags:'[]',title:'t',assignee:'a'}));
    assert.equal(busy.body.result.task.extensions.workflowRuntime.error.code,'scenario_busy');
    // A dispatch that defers a required field to the user passes validation
    // (reaching the busy check, not invalid_fields) once the field is
    // explicitly declared in manual_fields.
    const deferred=await rpc(host,host.token,'SendMessage',message('fixture',{name:'x',quota:1,enabled:false,level:'high',tags:'[]',title:'t'},{manual_fields:['assignee']}));
    assert.equal(deferred.body.result.task.extensions.workflowRuntime.error.code,'scenario_busy');
    // The blanket form defers every missing required field at once.
    const blanket=await rpc(host,host.token,'SendMessage',message('fixture',{name:'x',quota:1,enabled:false,level:'high',tags:'[]',title:'t'},{defer_missing:true}));
    assert.equal(blanket.body.result.task.extensions.workflowRuntime.error.code,'scenario_busy');
  }finally{await host.close();await rm(base,{recursive:true,force:true});}
});
