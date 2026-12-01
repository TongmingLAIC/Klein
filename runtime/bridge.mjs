// Local pairing bridge between the browser extension (sidebar host) and the
// restricted runtime child. Ported from an earlier internal implementation;
// the embedded model gateway was removed
// because this runtime never calls an LLM, and the tab URL is matched exactly
// against the target the launcher opened instead of a per-site pattern.
//
// Transport: the extension attaches chrome.debugger to the single tab the user
// selected. This bridge exposes a virtual CDP WebSocket that Playwright's
// connectOverCDP accepts, translating browser-level commands into that one
// tab. Only the selected target is reachable; creating or attaching other
// tabs is rejected on both sides of the bridge.
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WebSocketServer,WebSocket} from 'ws';
import {launchService} from './launch.mjs';

const allowedActions=new Set(['start','takeover','return','release']);
const mainSession='runtime-tab';
export const extensionDirectory=fileURLToPath(new URL('./extension',import.meta.url));
// Persistent contexts load the sidebar extension with these args.
export const sidebarArgs=()=>[`--disable-extensions-except=${extensionDirectory}`,`--load-extension=${extensionDirectory}`];
// Headed demo windows open maximized with the page viewport following the OS
// window: Playwright's default viewport emulation pins the layout viewport to
// 1280x720, so a window the user later maximizes or resizes letterboxes the
// page in white instead of reflowing it (the page never even sees a resize).
// Headless keeps that pinned default — there is no window to follow, and the
// unattended harnesses want a deterministic page size.
export const sidebarLaunchOptions=({headless}={})=>headless
  ?{args:sidebarArgs()}
  :{viewport:null,args:[...sidebarArgs(),'--start-maximized']};
// Fixed bridge port: the sidebar extension hardcodes the same
// ws://127.0.0.1:4319/extension, and the A2A host probes this port before
// dispatching (only one bridge may exist machine-wide at a time).
export const BRIDGE_PORT=4319;

export async function startBridge({port=BRIDGE_PORT,targetUrl,compilerBundle,directory=resolve('output/bridge'),runtimePort=0,extraRead=[],env={},operationTimeout=60000,taskDisplay}={}){
  // taskDisplay is example-owned user-facing text ({description, parameters:
  // [{name,label}], done}). The pinned workflow plan keeps its own description
  // as a developer-facing fallback; example launchers may override the wording
  // and add the natural-language completion line.
  checkBridgeConfig();
  directory=resolve(directory);
  compilerBundle=resolve(compilerBundle);targetUrl=new URL(targetUrl).href;
  await mkdir(directory,{recursive:true});
  const token=randomBytes(32).toString('hex'),cdpPath=`/cdp/${randomBytes(32).toString('hex')}`;
  let extension,client,runtime,selected,closing=false,poll,sequence=0,initializing=false,stopping;
  const pending=new Map();
  const virtualSessions=new Set(),executionContexts=new Map();
  const send=(ws,data)=>{if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify(data));};
  const rpc=(method,params={},sessionId)=>new Promise((resolve_,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('EXTENSION_COMMAND_TIMEOUT'));},20000);
    pending.set(id,{resolve:resolve_,reject,timer});send(extension,{type:'command',id,method,params,sessionId});
  });
  async function stopSession(){
    if(stopping)return stopping;
    stopping=stopCurrent();
    try{await stopping;}finally{stopping=null;}
  }
  async function stopCurrent(){
    clearInterval(poll);poll=null;
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('EXTENSION_DISCONNECTED'));}pending.clear();
    client?.close();client=null;
    const current=runtime;runtime=null;selected=null;
    await current?.stop();
    virtualSessions.clear();executionContexts.clear();
  }
  async function state(){
    const current=runtime,peer=extension;if(!current)return;
    const response=await fetch(`${current.origin}/api/state`,{signal:AbortSignal.timeout(5000)});
    const value=await response.json();
    if(runtime!==current||extension!==peer)return;
    send(peer,{type:'state',state:{...value,task:taskDisplay??value.task??null}});return value;
  }
  const server=http.createServer((req,res)=>{
    res.writeHead(req.url==='/health'?200:404,{'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify({service:'runtime-bridge',connected:!!runtime}));
  });
  const wss=new WebSocketServer({noServer:true,maxPayload:2*1024*1024});
  server.on('upgrade',(req,socket,head)=>{
    const validHost=req.headers.host===`127.0.0.1:${server.address().port}`;
    const extensionOrigin=/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin||'');
    const valid=validHost&&!closing&&((req.url==='/extension'&&extensionOrigin&&!extension&&!initializing&&!stopping)||(req.url===cdpPath&&!req.headers.origin&&selected&&!client));
    if(!valid){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
    wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
  });
  wss.on('connection',(ws,req)=>{
    ws.on('error',()=>{});
    if(req.url===cdpPath){
      client=ws;
      ws.on('message',async raw=>{
        let message;
        try{
          message=JSON.parse(raw);const {method,params={},sessionId}=message;let result;
          if(method==='Browser.getVersion')result={protocolVersion:'1.3',product:'RuntimeBridge',userAgent:'Runtime-Bridge/0.1'};
          else if(method==='Target.attachToBrowserTarget')result={sessionId:'runtime-browser'};
          else if(method==='Target.detachFromTarget'&&params.sessionId==='runtime-browser')result={};
          else if(method==='Target.attachToTarget'){
            if(params.targetId!==selected.targetInfo.targetId)throw new Error('TAB_SCOPE_REJECTED');
            const id=`runtime-aux-${++sequence}`;virtualSessions.add(id);result={sessionId:id};
          }
          else if(method==='Target.detachFromTarget'&&virtualSessions.has(params.sessionId)){virtualSessions.delete(params.sessionId);result={};}
          else if(method==='Browser.setDownloadBehavior')result={};
          else if(method==='Target.getBrowserContexts')result={browserContextIds:[]};
          else if(method==='Target.setAutoAttach'&&!sessionId){
            send(ws,{method:'Target.attachedToTarget',params:{sessionId:mainSession,targetInfo:{...selected.targetInfo,attached:true},waitingForDebugger:false}});result={};
          }else if(method==='Target.getTargets')result={targetInfos:[selected.targetInfo]};
          else if(method==='Target.getTargetInfo'&&(!sessionId||sessionId===mainSession))result={targetInfo:selected.targetInfo};
          else if(virtualSessions.has(sessionId)){
            // chrome.debugger cannot attach a second session to the same tab. The
            // engine's read/binding sessions share the existing Runtime domain.
            if(method==='Target.getTargetInfo')result={targetInfo:selected.targetInfo};
            else if(method==='Runtime.enable'){
              for(const context of executionContexts.values())send(ws,{sessionId,method:'Runtime.executionContextCreated',params:{context}});result={};
            }else if(['Runtime.disable','Runtime.runIfWaitingForDebugger'].includes(method))result={};
            else if(['Runtime.addBinding','Runtime.removeBinding','Runtime.evaluate'].includes(method))result=await rpc(method,params,mainSession);
            else throw new Error('AUXILIARY_COMMAND_UNSUPPORTED');
          }else result=await rpc(method,params,sessionId==='runtime-browser'?undefined:sessionId);
          send(ws,{id:message.id,sessionId:message.sessionId,result});
        }catch(e){if(message)send(ws,{id:message.id,sessionId:message.sessionId,error:{message:e.message}});else ws.close();}
      });
      ws.on('close',()=>{if(client===ws)client=null;});return;
    }
    extension=ws;
    let authenticated=false;
    const authTimer=setTimeout(()=>{if(!authenticated)ws.close(1008,'PAIRING_REQUIRED');},5000);
    ws.on('message',async raw=>{
      let m;
      try{
        m=JSON.parse(raw);
        if(!authenticated){
          if(m.type!=='hello'||m.token!==token||m.tab?.url!==targetUrl||m.targetInfo?.type!=='page'||m.targetInfo?.url!==m.tab.url||!m.targetInfo?.targetId){ws.close(1008,'PAIRING_REJECTED');return;}
          authenticated=true;clearTimeout(authTimer);initializing=true;selected={tab:m.tab,targetInfo:m.targetInfo};
          try{
            const sessionDir=join(directory,`session-${Date.now()}`);
            runtime=await launchService({directory:join(sessionDir,'runtime'),port:runtimePort,extraRead:[dirname(compilerBundle),...extraRead],
              env:{TARGET_URL:m.tab.url,CDP_ENDPOINT:`ws://127.0.0.1:${server.address().port}${cdpPath}`,COMPILER_BUNDLE:compilerBundle,
                ...(operationTimeout?{RUNTIME_OPERATION_TIMEOUT:String(operationTimeout)}:{}),...env}});
            if(ws.readyState!==WebSocket.OPEN){await stopSession();return;}
            await writeFile(join(sessionDir,'session.json'),JSON.stringify({target:m.tab.url,targetId:m.targetInfo.targetId,runtime:{pid:runtime.pid,origin:runtime.origin},transport:'extension-debugger'},null,2));
            await state();poll=setInterval(()=>state().catch(()=>{}),350);
          }finally{initializing=false;}
        }else if(m.type==='command-result'){
          const p=pending.get(m.id);if(!p)return;clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(new Error(m.error)):p.resolve(m.result);
        }else if(m.type==='cdp-event'){
          if(m.sessionId===mainSession&&m.method.startsWith('Runtime.')){
            if(m.method==='Runtime.executionContextCreated')executionContexts.set(m.params.context.id,m.params.context);
            if(m.method==='Runtime.executionContextDestroyed')executionContexts.delete(m.params.executionContextId);
            if(m.method==='Runtime.executionContextsCleared')executionContexts.clear();
            for(const sessionId of virtualSessions)send(client,{method:m.method,params:m.params,sessionId});
          }
          // Manual sessions to the selected page originate at the browser root for Playwright.
          const rootEvent=m.method==='Target.attachedToTarget'&&m.params.targetInfo?.targetId===selected?.targetInfo.targetId;
          send(client,{method:m.method,params:m.params,sessionId:rootEvent?'runtime-browser':m.sessionId});
        }else if(m.type==='action'){
          if(!runtime||!allowedActions.has(m.action))throw new Error('ACTION_REJECTED');
          const response=await fetch(`${runtime.origin}/api/${m.action}`,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-Host':'1'},body:JSON.stringify(m.args||{}),signal:AbortSignal.timeout(175000)});
          const result=await response.json();if(!response.ok)throw new Error(result.code||'RUNTIME_ERROR');
          if(m.action==='release'){await stopSession();send(ws,{type:'result',id:m.id,result});return;}
          await state();send(ws,{type:'result',id:m.id,result});
        }
      }catch(e){
        send(ws,m?.type==='action'?{type:'result',id:m.id,error:e.message}:{type:'error',error:e.message});
        if(m?.type==='hello'){await stopSession();ws.close(1011,'BINDING_FAILED');}
      }
    });
    ws.on('close',()=>{clearTimeout(authTimer);if(extension===ws){extension=null;void stopSession();}});
  });
  await new Promise((done,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',done);});
  await writeFile(join(directory,'connection.json'),JSON.stringify({port:server.address().port,target:targetUrl},null,2));
  function checkBridgeConfig(){
    if(!/^https?:/.test(targetUrl??''))throw Error('TARGET_URL_REQUIRED');
    if(!compilerBundle)throw Error('COMPILER_BUNDLE_REQUIRED');
  }
  return {port:server.address().port,token,directory,get runtime(){return runtime;},async close(){
    if(closing)return;closing=true;extension?.close();await stopSession();for(const ws of wss.clients)ws.terminate();await new Promise(done=>wss.close(done));server.closeAllConnections();await new Promise(done=>server.close(done));
  }};
}

// Minimize the browser window holding `page`, for headed demo runs whose task
// just finished: the result has already reached the chat side and the kept-
// open window is only for later inspection, so tuck it into the taskbar
// instead of leaving it over the user's desktop. The window itself stays
// alive (the host still auto-closes it on the next dispatch; the user can
// restore it with a normal taskbar click). New-headless runs observe the same
// state change on a window nobody sees. Callers treat a failure as cosmetic:
// a window that refuses to minimize changes no task outcome.
export async function minimizeWindow(page){
  const session=await page.context().newCDPSession(page);
  try{
    const {windowId}=await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'minimized'}});
  }finally{await session.detach();}
}

// Scripted pairing for launchers and tests: open the extension's sidepanel
// page as a tab, bind it to the target page, wait for the first state push.
export async function pairPanel(context,bridge,page,input){
  const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');
  const panel=await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
  await panel.locator('#token').fill(bridge.token);
  // Pairing binds the active tab, so the target page must be in front.
  await page.bringToFront();
  await panel.evaluate(()=>document.querySelector('#connect').click());
  await panel.locator('#status').filter({hasText:'准备就绪'}).waitFor({timeout:45000});
  if(input!==undefined)await setPanelInput(panel,input);
  return panel;
}
// Fill the folded JSON editor without expanding it for the user.
export async function setPanelInput(panel,input){
  await panel.locator('#input').evaluate((element,value)=>{element.value=value;element.dispatchEvent(new Event('input',{bubbles:true}));},JSON.stringify(input,null,2));
}
// Move the tab-shaped panel into the browser's native side panel, as the
// earlier Edge demo did: the launcher performs the button click itself and
// a trusted input event satisfies the sidePanel user-gesture requirement, so
// no manual step is left to the user. Headed runs only; headless has no side
// panel UI and this returns opened:false.
export async function openNativeSidebar(panel){
  try{await panel.locator('#open-sidebar').click({timeout:5000});}catch{return {opened:false,error:'PANEL_NOT_READY'};}
  await panel.waitForTimeout(500);
  const error=(await panel.locator('#error').textContent().catch(()=>''))||'';
  return error?{opened:false,error}:{opened:true};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [compilerBundle,targetUrl]=process.argv.slice(2);
  const bridge=await startBridge({compilerBundle,targetUrl,directory:resolve(`output/bridge-${Date.now()}`)});
  console.log(`Load runtime/extension in Edge, open the target tab and pair with: ${bridge.token}`);
  const stop=async()=>{await bridge.close();process.exit(0)};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
