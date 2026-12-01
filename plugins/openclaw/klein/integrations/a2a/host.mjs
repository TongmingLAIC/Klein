import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,appendFile,open} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readGraphCatalog,catalogView,validateDispatchFields} from './graphs.mjs';
import {TaskStore,a2aTask,buildArtifact} from './task-store.mjs';

// A2A host for the Klein OpenClaw plugin. A thin supervision layer in
// front of the repository runtime: JSON-RPC SendMessage/GetTask plus a
// graphs/list catalog method on 127.0.0.1, bearer token auth, tasks persisted
// under output/a2a. The runtime itself (bridge, extension, restricted server
// child) is untouched and never sees chat input beyond validated fields.
//
// One active task at a time per machine: the sidebar extension pairs with a
// single local bridge on its fixed port, so concurrent dispatches cannot both
// drive a browser. Credential-like values never enter messages, tasks or
// artifacts — login is manual in the opened browser.

export const PLUGIN_ROOT=resolve(fileURLToPath(new URL('../../',import.meta.url)));
const DEFAULT_PORT=4621;
const RPC_PATH='/a2a/v1';
// Machine-wide singletons every launcher child binds: the bridge's fixed
// port (startBridge's default in runtime/bridge.mjs; the sidebar extension
// hardcodes the same ws://127.0.0.1:4319/extension) and, because profiles
// are shared per origin, the profile directory itself. Dispatching checks
// both are actually free before spawning a child.
const BRIDGE_PORT=4319;
const MAX_BODY=1024*1024;
const CONTEXT_ID=/^[A-Za-z0-9._:-]{1,128}$/;
const READ_ONLY_NOTE='（依据侧栏状态与 Runtime 回读，未独立复核）';

export async function startA2AHost({
  port=Number(process.env.WORKFLOW_A2A_PORT)||DEFAULT_PORT,
  root=process.env.WORKFLOW_A2A_ROOT?resolve(process.env.WORKFLOW_A2A_ROOT):PLUGIN_ROOT,
  graphsDir=process.env.WORKFLOW_A2A_GRAPHS_DIR?resolve(process.env.WORKFLOW_A2A_GRAPHS_DIR):join(root,'graphs'),
  dataDir=process.env.WORKFLOW_A2A_DATA_DIR?resolve(process.env.WORKFLOW_A2A_DATA_DIR):join(root,'output','a2a'),
  headless=process.env.WORKFLOW_A2A_HEADLESS==='1',
  browserChannel=process.env.WORKFLOW_A2A_BROWSER_CHANNEL||null,
  loginTimeoutMs=Number(process.env.WORKFLOW_A2A_LOGIN_TIMEOUT_MS)||undefined
}={}){
  await mkdir(dataDir,{recursive:true});
  const tokenPath=join(dataDir,'token');
  let token;
  try{token=(await readFile(tokenPath,'utf8')).trim();}
  catch{token=randomBytes(32).toString('hex');await writeFile(tokenPath,token+'\n','utf8');}
  // Loopback-only identity in the public card: lets a client detect that the
  // answering host belongs to a different token/data directory than its own
  // (stale manually-started host, another plugin copy on the same port)
  // instead of failing every call with an opaque 401. A prefix of the hash
  // only — the token itself never leaves the file.
  const tokenHint=createHash('sha256').update(token).digest('hex').slice(0,12);
  const log=async line=>{await appendFile(join(dataDir,'host.log'),`${new Date().toISOString()} ${line}\n`,'utf8').catch(()=>{});};
  const store=new TaskStore(join(dataDir,'tasks'));
  const recovered=await store.load();
  if(recovered)await log(`recovered ${recovered} orphaned working task(s) as failed(host_restarted)`);
  const children=new Map();
  let closed=false;

  const card=async()=>({
    name:'Klein Runtime Host',
    description:'派发已接入 Web App 的任务图：Agent 填写已知字段，缺信息时停在原网页等用户接管补充，回读核验后继续；用户明确表示要自己在浏览器填写的字段可声明后留空派发（点名用 manual_fields，概括性自填用 defer_missing）。登录由用户在打开的浏览器中手动完成。',
    url:`http://127.0.0.1:${server.address().port}${RPC_PATH}`,
    version:'1.0.0',protocolVersion:'1.0',
    pid:process.pid,
    tokenHint,
    capabilities:{pushNotifications:false},
    defaultInputModes:['text'],defaultOutputModes:['text'],
    skills:await skills()
  });
  async function skills(){
    const graphs=await readGraphCatalog({graphsDir,runtimeRoot:root});
    return catalogView(graphs).filter(entry=>!entry.error)
      .map(entry=>({id:entry.name,name:`${entry.name} 任务图`,description:entry.description,tags:[entry.name,'web-app-workflow']}));
  }

  const server=http.createServer(async(req,res)=>{
    try{
      if(!isLoopback(req.socket.remoteAddress))return json(res,403,{error:'forbidden'});
      if(req.method==='GET'&&(req.url==='/.well-known/agent-card.json'||req.url==='/.well-known/agent.json'))return json(res,200,await card());
      if(req.method==='POST'&&new URL(req.url,'http://127.0.0.1').pathname===RPC_PATH){
        if(req.headers.authorization!==`Bearer ${token}`)return json(res,401,{jsonrpc:'2.0',id:null,error:{code:-32000,message:'unauthorized'}});
        return await handleRpc(req,res);
      }
      return json(res,404,{error:'not found'});
    }catch(error){
      return json(res,200,{jsonrpc:'2.0',id:null,error:{code:-32603,message:error.message??'internal error'}});
    }
  });
  server.requestTimeout=0;
  server.headersTimeout=60_000;
  await new Promise((done,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',done);});
  await log(`host listening on 127.0.0.1:${server.address().port} graphs=${graphsDir}`);

  async function handleRpc(req,res){
    const raw=await readBody(req);
    let request;
    try{request=JSON.parse(raw);}catch{return json(res,200,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'parse error'}});}
    if(Array.isArray(request)||request===null||typeof request!=='object'||typeof request.method!=='string'){
      return json(res,200,{jsonrpc:'2.0',id:null,error:{code:-32600,message:'invalid request'}});
    }
    const{id=null,method,params={}}=request;
    const reply=(error,result)=>json(res,200,error?{jsonrpc:'2.0',id,error}:{jsonrpc:'2.0',id,result});
    try{
      if(method==='SendMessage'||method==='message/send')return await onSendMessage(params,reply);
      if(method==='GetTask'||method==='tasks/get')return onGetTask(params,reply);
      if(method==='graphs/list')return await onGraphsList(reply);
      if(method==='CancelTask'||method==='tasks/cancel')return reply({code:-32004,message:'task cancellation is not supported'});
      return reply({code:-32601,message:`method not found: ${method}`});
    }catch(error){
      return reply({code:-32603,message:error.message??'internal error'});
    }
  }

  // SendMessage: text part = 用户问题原文（仅用于侧栏任务说明回显）；data part =
  // {graph, fields}（fields 为聊天侧从自然语言提取的业务字段，本方法再做契约校验）。
  async function onSendMessage(params,reply){
    const invalid=message=>({code:-32602,message});
    const message=params?.message;
    if(!message||typeof message!=='object'||!Array.isArray(message.parts))return reply(invalid('params.message.parts 缺失'));
    const messageId=message.messageId;
    if(typeof messageId!=='string'||!messageId||messageId.length>256)return reply(invalid('params.message.messageId 无效'));
    if(message.taskId!==undefined){
      const known=store.get(message.taskId);
      return reply(known?{code:-32004,message:'task continuation is not supported'}:{code:-32001,message:'unknown task id'});
    }
    let contextId=message.contextId;
    if(contextId!==undefined&&(typeof contextId!=='string'||!CONTEXT_ID.test(contextId)))return reply(invalid('params.message.contextId 无效'));
    contextId??=`c-${randomUUID()}`;

    const existing=store.getByMessage(messageId);
    if(existing){await log(`dedupe messageId=${messageId} -> ${existing.id}`);return reply(null,{task:a2aTask(existing)});}

    let query='',data=null;
    for(const part of message.parts){
      if(part===null||typeof part!=='object')continue;
      if(typeof part.text==='string'&&part.kind!=='data')query=(query?query+'\n':'')+part.text;
      if(part.kind==='data'&&part.data&&typeof part.data==='object')data??=part.data;
    }
    if(query.length>64*1024)query=query.slice(0,64*1024)+'…[truncated]';
    const graphName=data?.graph;
    const rejectTask=async(code,failureMessage)=>{
      const task=store.create({graph:typeof graphName==='string'?graphName:undefined,query:query||undefined,params:data??{},contextId,messageId});
      task.state='rejected';task.phase='rejected';
      task.error={code,message:failureMessage};
      await store.update(task,{});
      await log(`task ${task.id} rejected: ${code}`);
      return reply(null,{task:a2aTask(task)});
    };

    if(typeof graphName!=='string'||!graphName)return reply(invalid('params.data.graph 缺失'));
    // Scalar shape gate before contract validation: rejectTask keeps the
    // feedback task-shaped so the chat side renders it like any failure.
    if(data?.fields!==undefined&&data?.fields!==null){
      if(typeof data.fields!=='object'||Array.isArray(data.fields))return await rejectTask('invalid_fields','params.data.fields 需为对象');
      for(const [key,value] of Object.entries(data.fields)){
        if(typeof key!=='string'||!key||key.length>64)return await rejectTask('invalid_fields','params.data.fields 键无效（需为非空字符串，≤64 字符）');
        // Values retain JSON types; the installed graph's schema validates them.
      }
    }
    // manual_fields: required fields the user explicitly deferred to the
    // browser. Shape-gated here like fields; the contract check (known,
    // non-derived, deferrable) happens in validateDispatchFields.
    if(data?.manual_fields!==undefined&&data?.manual_fields!==null){
      if(!Array.isArray(data.manual_fields)||!data.manual_fields.every(name=>typeof name==='string'&&name&&name.length<=64))
        return await rejectTask('invalid_fields','params.data.manual_fields 需为字段名数组（非空字符串）');
    }
    // defer_missing: the user's blanket self-fill statement ("其他信息我自己
    // 填") — every still-missing required field defers at once. Shape-gated
    // here; the contract check (schema-forced fields stay chat-only) happens
    // in validateDispatchFields.
    if(data?.defer_missing!==undefined&&data?.defer_missing!==null&&typeof data.defer_missing!=='boolean')
      return await rejectTask('invalid_fields','params.data.defer_missing 需为布尔值（true/false）');
    const graphs=await readGraphCatalog({graphsDir,runtimeRoot:root});
    const entry=graphs.get(graphName);
    if(!entry)return await rejectTask('graph_not_installed',
      `图 ${graphName} 未安装。已安装：${[...graphs.keys()].join('、')||'（无）'}。接入新网站需要在 Klein 仓库内完成 web-app-workflow 后安装图包；本插件只运行已编译的图。`);
    if(entry.error)return await rejectTask('graph_unloadable',`图 ${graphName} 无法加载：${entry.error}`);
    let dispatch;
    try{dispatch=validateDispatchFields(entry,data?.fields??{},{manualFields:data?.manual_fields??[],deferMissing:data?.defer_missing===true});}
    catch(error){return await rejectTask('invalid_fields',error.message);}
    const input=dispatch.input;
    // Declared-but-also-provided fields keep the chat value; only the actually
    // absent ones stay deferred to the user in the browser. Any deferral
    // (blanket or named) also unlocks the "fill yourself if you want" hint for
    // the optional fields this dispatch left out.
    const deferredFields=dispatch.deferred;
    const openFields=dispatch.deferred.length||data?.defer_missing===true?dispatch.open:[];
    // Single active task machine-wide: the sidebar extension pairs with one
    // fixed local bridge port, so a second browser cannot be driven anyway.
    const active=store.active();
    if(active)return await rejectTask('scenario_busy',`已有活动任务 ${active.id}（图 ${active.graph}）正在运行，侧栏桥接同一时间只支持一个任务，请先用 workflow_task 查询其结果。`);

    // A terminal task's launcher keeps its browser open for inspection; that
    // window holds the graph's persistent profile directory and the fixed
    // bridge port, so a fresh launcher would lose the race to a locked
    // profile. Completed tasks are closed automatically here — the task
    // record already carries the verified result. A failed task's window is
    // the scene the user must verify by hand and is never touched: the new
    // dispatch is rejected with instructions instead.
    for(const [id,child] of [...children]){
      const finished=store.get(id);
      if(finished?.state!=='completed')continue;
      await endChild(child);
      await store.update(finished,{note:[finished.note,'新任务派发时已自动关闭本任务保留的浏览器窗口。'].filter(Boolean).join(' ')});
      await log(`task ${id} child auto-closed for new dispatch`);
    }
    const heldForVerification=[...children.keys()].map(id=>store.get(id)).filter(task=>task?.state==='failed');
    if(heldForVerification.length){
      const held=heldForVerification.map(task=>`${task.id}（图 ${task.graph}）`).join('、');
      return await rejectTask('browser_held_for_verification',
        `停止的任务 ${held} 仍保留着浏览器窗口等待人工核实（存在未核实写入或失败现场）。请先在该浏览器窗口核实实际保存结果（核实前不要重复提交），完成后关闭该窗口或断开侧栏连接以释放浏览器，再重新派发。`);
    }

    // Verified release before spawning: the child binds the fixed bridge
    // port and the shared per-origin profile directory. A leftover browser
    // (leaked window from a killed launcher, a child still shutting down)
    // would otherwise kill the new task mid-flow — EADDRINUSE right after a
    // manual login, or a Chrome profile lock — so wait for both resources
    // to be actually free and reject with instructions instead.
    const browserProfile=browserProfileFor(dataDir,entry.scenario.targetUrl);
    if(!await waitBrowserReleased({port:BRIDGE_PORT,profile:browserProfile})){
      return await rejectTask('browser_busy',
        `浏览器尚未就绪：本地桥接端口 ${BRIDGE_PORT} 或共享登录档案 ${browserProfile} 仍被占用（通常是上一任务的浏览器窗口尚未完全退出，或存在残留窗口）。请关闭不需要的浏览器窗口后重新派发。`);
    }

    const task=store.create({graph:graphName,query:query||undefined,params:{graph:graphName},contextId,messageId});
    const directory=join(dataDir,'sessions',task.id);
    await store.update(task,{phase:'waiting_browser',targetUrl:entry.scenario.targetUrl,deferredFields,openFields,
      note:'正在打开浏览器并连接侧栏…'});
    await launch(task,entry,directory,query,input);
    await log(`task ${task.id} dispatched graph=${graphName} directory=${directory}`);

    const configuration=params?.configuration??{};
    if(configuration.returnImmediately)return reply(null,{task:a2aTask(task)});
    const deadline=Date.now()+clampReplyTimeout(configuration.replyTimeoutMs);
    while(task.state==='working'&&Date.now()<deadline)await new Promise(done=>setTimeout(done,250));
    return reply(null,{task:a2aTask(task)});
  }

  function onGetTask(params,reply){
    const id=params?.id??params?.taskId;
    if(typeof id!=='string'||!id)return reply({code:-32602,message:'params.id 缺失'});
    const task=store.get(id);
    if(!task)return reply({code:-32001,message:'unknown task id'});
    return reply(null,{task:a2aTask(task)});
  }

  async function onGraphsList(reply){
    const graphs=await readGraphCatalog({graphsDir,runtimeRoot:root});
    return reply(null,{graphs:catalogView(graphs)});
  }

  async function launch(task,entry,directory,query,input){
    const spec={
      runtimeRoot:root,graph:task.graph,graphsDir,
      directory,targetUrl:entry.scenario.targetUrl,
      bundlePath:join(entry.directory,'bundle.json'),
      browserProfile:browserProfileFor(dataDir,entry.scenario.targetUrl),
      taskDisplay:entry.scenario.taskDisplay??{},
      deferredLabels:(task.deferredFields??[]).map(f=>f.label),
      openLabels:(task.openFields??[]).map(f=>f.label),
      ...(query?{query}:{}),input,
      ...(headless?{headless:true}:{}),
      ...(browserChannel?{browserChannel}:{}),
      ...(loginTimeoutMs?{loginTimeoutMs}:{})
    };
    const child=spawn(process.execPath,[fileURLToPath(new URL('./launch-child.mjs',import.meta.url))],{
      cwd:root,detached:true,windowsHide:true,stdio:['pipe','pipe','pipe'],
      env:{...process.env,WORKFLOW_LAUNCH_SPEC:JSON.stringify(spec)}
    });
    children.set(task.id,child);
    let buffer='';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      buffer+=chunk;
      let index;
      while((index=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,index).trim();
        buffer=buffer.slice(index+1);
        if(line)void onChildEvent(task,line);
      }
    });
    let errBuffer='';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',chunk=>{
      errBuffer=(errBuffer+chunk).slice(-8192);
      void log(`child ${task.id} stderr: ${chunk.trim().slice(0,500)}`);
    });
    child.on('error',async error=>{await finalize(task,'failed',{code:'spawn_failed',message:error.message});});
    child.on('exit',async(code,signal)=>{
      children.delete(task.id);
      if(task.state==='working'){
        await finalize(task,'failed',{code:'launcher_exited',message:`启动器进程提前退出（code=${code} signal=${signal}）${errBuffer?`；stderr 末尾：${errBuffer.trim().slice(-400)}`:''}`});
      }
    });
  }

  async function onChildEvent(task,line){
    let event;
    try{event=JSON.parse(line);}catch{return void log(`child ${task.id} stdout(non-json): ${line.slice(0,500)}`);}
    switch(event.type){
      case 'launched':
        return await store.update(task,{phase:'waiting_user',evidence:event.directory,
          ...(event.targetUrl?{targetUrl:event.targetUrl}:{}),
          prefill:null,
          note:'侧栏已就绪；任务说明与预填参数已送达，等待用户在侧栏点击开始。'+deferredNote(task)});
      case 'runtime':
        return await store.update(task,{runtimeOrigin:event.origin});
      case 'prefilled':
        return await store.update(task,{prefill:event.fields?.length?{fields:event.fields}:{skipped:true}});
      case 'waiting_login':
        return await store.update(task,{phase:'waiting_login',note:event.note});
      case 'phase':
        if(task.state!=='working')return;
        return await store.update(task,{phase:event.phase,note:event.note??task.note});
      case 'completed':
        return await finalize(task,'completed',null,event);
      case 'failed':
        return await finalize(task,'failed',{code:event.code,message:event.message});
      case 'exiting':
        return void log(`child ${task.id} exiting: ${event.reason}`);
      default:
        return void log(`child ${task.id} event ${event.type} ignored`);
    }
  }

  async function finalize(task,state,error,completedEvent=null){
    if(task.state!=='working')return;
    if(state==='completed'){
      const view=completedEvent?.view??null;
      const summary=`图 ${task.graph} 任务完成：工作流已达终态 COMPLETED${view?.outputs&&Object.keys(view.outputs).length?'；节点输出见 artifacts。':''}。`;
      task.artifact=buildArtifact({graph:task.graph,summary,evidence:task.evidence,view});
      await store.update(task,{state:'completed',phase:'completed',note:summary+READ_ONLY_NOTE});
    }else{
      await store.update(task,{state:'failed',phase:'failed',error});
    }
    await log(`task ${task.id} ${state}${error?` (${error.code})`:''}`);
  }

  // A JSON shutdown line asks the child to shut the scenario down through
  // its own handlers (bridge first, then browser) so Chrome exits cleanly
  // and releases both the port and the profile lock; EOF on stdin remains
  // the fallback signal. kill() is the last resort only: terminating the
  // launcher on Windows leaks its Playwright-launched Chrome window, which
  // waitBrowserReleased then has to catch before the next dispatch.
  async function endChild(child){
    try{child.stdin?.write(`${JSON.stringify({type:'shutdown'})}\n`);child.stdin?.end();}
    catch{/* pipe already gone */}
    if(!await exitWithin(child,15000)){
      try{child.kill();}catch{/* already gone */}
      await exitWithin(child,5000);
    }
  }

  async function close(){
    if(closed)return;
    closed=true;
    for(const child of [...children.values()])await endChild(child);
    children.clear();
    await new Promise(done=>server.close(done));
    server.closeAllConnections();
  }

  return {port:server.address().port,token,dataDir,graphsDir,store,close,log};
}

// Deferred fields ride along on the task so the chat side keeps seeing which
// inputs the user promised to fill themselves after clicking 开始; open fields
// are the optional ones this dispatch left out, hinted as fill-if-wanted.
function deferredNote(task){
  const deferred=task.deferredFields??[],open=task.openFields??[];
  return [
    deferred.length?`用户已表示要自己在浏览器中补充：${deferred.map(f=>f.label).join('、')}。点击"开始"后任务会停在对应表单等待用户接管补填。`:'',
    open.length?`可自行补充（留空则不填）：${open.map(f=>f.label).join('、')}。`:''
  ].filter(Boolean).join('');
}

function exitWithin(child,ms){
  if(child.exitCode!==null||child.signalCode!==null)return Promise.resolve(true);
  return new Promise(done=>{
    const timer=setTimeout(()=>{child.removeListener('exit',onExit);done(false);},ms);
    const onExit=()=>{clearTimeout(timer);done(true);};
    child.once('exit',onExit);
  });
}

// One persistent browser profile per target origin, shared by every graph
// installed for the same app: the manual login (cookies, localStorage) then
// survives across tasks and across graphs, while different apps never see
// each other's sessions. Kept under dataDir (runtime data, gitignored), so
// installed graph directories stay pure compile artifacts with no user data.
export function browserProfileFor(dataDir,targetUrl){
  const name=new URL(targetUrl).origin.replace(/^[a-z]+:\/\//i,'').replace(/[^a-zA-Z0-9.-]+/g,'_');
  return join(dataDir,'profiles',name||'default');
}

// Poll until both machine-wide resources are free: no listener left on the
// bridge port, and no live holder of the profile's lock files. Chromium
// deletes its lockfile on a clean exit; after a hard kill the file survives
// but the OS releases the handle, so an open-for-write probe tells a live
// browser apart from a stale lock.
const RELEASE_TIMEOUT_MS=15000,RELEASE_POLL_MS=250;
async function waitBrowserReleased({port,profile}){
  const deadline=Date.now()+RELEASE_TIMEOUT_MS;
  for(;;){
    if(await portFree(port)&&await profileFree(profile))return true;
    if(Date.now()>=deadline)return false;
    await new Promise(done=>setTimeout(done,RELEASE_POLL_MS));
  }
}
function portFree(port){
  return new Promise(done=>{
    const probe=net.createServer();
    probe.once('error',()=>done(false));
    probe.listen(port,'127.0.0.1',()=>probe.close(()=>done(true)));
  });
}
async function profileFree(profile){
  for(const name of ['lockfile','SingletonLock','SingletonSocket']){
    try{const handle=await open(join(profile,name),'r+');await handle.close();}
    catch(error){if(error.code!=='ENOENT')return false;}
  }
  return true;
}

function clampReplyTimeout(value){
  const ms=Number(value);
  if(!Number.isFinite(ms))return 120_000;
  return Math.min(Math.max(ms,5_000),600_000);
}

function isLoopback(address){return address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';}

async function readBody(req){
  let size=0,body='';
  req.setEncoding('utf8');
  for await(const chunk of req){
    size+=chunk.length;
    if(size>MAX_BODY)throw Error('request body too large');
    body+=chunk;
  }
  return body;
}

function json(res,status,payload){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(payload));}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const host=await startA2AHost();
  await writeFile(join(host.dataDir,'host.json'),JSON.stringify({port:host.port,pid:process.pid,startedAt:new Date().toISOString()},null,2),'utf8');
  console.log(`A2A host ready on http://127.0.0.1:${host.port}${RPC_PATH}`);
  console.log(`Agent card: http://127.0.0.1:${host.port}/.well-known/agent-card.json`);
  console.log(`Token file: ${join(host.dataDir,'token')}  Graphs: ${host.graphsDir}  Log: ${join(host.dataDir,'host.log')}`);
  const stop=async()=>{await host.close();process.exit(0);};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
