// Generic launcher child for the A2A host. Unlike the per-example launchers
// in this repository it knows nothing about a specific Web App: it opens the
// graph's target URL in a persistent browser profile shared by every graph of
// the same app (login state survives across tasks and graphs; the first task
// waits for a manual login), pairs the sidebar extension, prefills the
// chat-extracted fields into the folded input editor (never submitting —
// 开始 stays with the user), then supervises the runtime through its public
// /api/state view and reports the state machine as JSON lines on stdout.
// The host shuts it down with a JSON {type:"shutdown"} line on stdin (EOF is
// the fallback); killing it instead would leak the Chrome window on Windows.
//
// The runtime snapshot (bridge, extension, server) is imported dynamically
// from runtimeRoot because it exists only after `npm run plugin:pack`.
import {chromium} from 'playwright';
import {join,resolve} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {readFile,writeFile,rename} from 'node:fs/promises';

const PHASE_OF_STATE={
  PREFLIGHT:'waiting_user',
  RUNNING:'running',QUIESCING:'running',RECONCILING:'running',VERIFYING:'running',
  WAITING_USER:'waiting_user',HUMAN_ACTIVE:'waiting_user',PAUSED:'waiting_user',
  COMPLETED:'completed',RECOVERY_REQUIRED:'failed'
};
const sleep=ms=>new Promise(done=>setTimeout(done,ms));

// Session cookies (no expiry — e.g. a JSP app's JSESSIONID) die with the
// browser process, which would force a manual login for every task even
// though the profile itself is shared (verified: Chrome drops them on clean
// exit even with restore-on-startup prefs, in and out of automation mode).
// The launcher therefore snapshots the live cookie jar into the profile
// directory — user data beside Chrome's own cookie store, gitignored, never
// logged or emitted anywhere else — and replays it into each fresh context.
// Server-side expiry self-heals: a stale session just lands on the login
// page and waiting_login proceeds as on a first run.
const COOKIE_FIELDS=['name','value','domain','path','expires','httpOnly','secure','sameSite'];
const cookieSnapshotPath=profile=>join(profile,'session-cookies.json');
async function restoreCookies(context,profile){
  let saved;
  try{saved=JSON.parse(await readFile(cookieSnapshotPath(profile),'utf8'));}
  catch{return;}
  const now=Math.floor(Date.now()/1000);
  for(const cookie of Array.isArray(saved)?saved:[]){
    if(!cookie||typeof cookie.name!=='string'||!cookie.name||typeof cookie.value!=='string'
      ||typeof cookie.domain!=='string'||!cookie.domain)continue;
    const picked={name:cookie.name,value:cookie.value,domain:cookie.domain,
      path:typeof cookie.path==='string'?cookie.path:'/'};
    // expires<=0 or absent means a session cookie: leave expires unset so
    // addCookies recreates it as one; drop already-expired persistent ones.
    if(typeof cookie.expires==='number'&&cookie.expires>0){
      if(cookie.expires<=now)continue;
      picked.expires=cookie.expires;
    }
    if(typeof cookie.httpOnly==='boolean')picked.httpOnly=cookie.httpOnly;
    if(typeof cookie.secure==='boolean')picked.secure=cookie.secure;
    if(['Strict','Lax','None'].includes(cookie.sameSite))picked.sameSite=cookie.sameSite;
    // One malformed entry must not block the rest (a fresh login follows
    // only for the sites whose cookie failed to replay).
    await context.addCookies([picked]).catch(()=>{});
  }
}
async function snapshotCookies(context,profile){
  try{
    const cookies=await context.cookies();
    const temp=`${cookieSnapshotPath(profile)}.tmp`;
    await writeFile(temp,JSON.stringify(cookies.map(cookie=>Object.fromEntries(COOKIE_FIELDS.map(field=>[field,cookie[field]])))));
    await rename(temp,cookieSnapshotPath(profile));
  }catch{/* a browser already closing has nothing left to save */}
}

async function snapshotBridge(runtimeRoot){
  return await import(pathToFileURL(join(runtimeRoot,'runtime','bridge.mjs')).href);
}
// Stop-code wording is shared with the sidebar: the renderer lives with the
// packed extension assets (runtimeRoot/runtime/extension) so the browser panel
// and this Node supervision explain the same failure with the same words.
const errorTexts=runtimeRoot=>import(pathToFileURL(join(runtimeRoot,'runtime','extension','errors.js')).href);

// Manual-login friendly wait: the tab must sit exactly on targetUrl before
// pairing (the pairing hello enforces the same match). Until then the user
// may need to log in inside the opened browser; the waiting_login phase tells
// the chat side.
//
// Many apps do not return to the requested URL after login (a teacher
// portal may land on /home/{id}), so waiting for the URL alone
// strands the user on the home page. The login landing URL is learned from
// the first redirect after the initial goto; the tab leaving that landing on
// its own — login submitted and the app redirected, or any navigation the
// user performed — is the signal that the user acted, and the launcher then
// navigates the tab to targetUrl itself. A goto that bounces back to a new
// page re-learns the landing, and retries are throttled, so a still-logged-
// out detour can never turn into a navigation loop over a form the user may
// be typing into. No credential, form field or page content is ever read.
async function waitForTargetTab(page,targetUrl,timeoutMs,emit){
  const wanted=new URL(targetUrl).href;
  const pathOf=url=>{try{return new URL(url).origin+new URL(url).pathname}catch{return url}};
  const deadline=Date.now()+timeoutMs;
  let announced=false,loginLanding=null,lastAutoGoto=0;
  while(page.url()!==wanted){
    if(Date.now()>deadline)throw Error(`LOGIN_TIMEOUT: ${timeoutMs/1000}s 内未能进入 ${wanted}。请确认已在浏览器中完成登录后重新派发。`);
    if(!announced){announced=true;emit({type:'waiting_login',note:`等待在浏览器中完成登录（人工登录，凭据不经过本插件）；检测到登录后将自动进入 ${wanted}。`});}
    if(loginLanding===null&&page.url()!=='about:blank')loginLanding=pathOf(page.url());
    if(pathOf(page.url())!==loginLanding&&Date.now()-lastAutoGoto>=5000){
      lastAutoGoto=Date.now();
      await page.goto(targetUrl,{waitUntil:'domcontentloaded',timeout:60000}).catch(()=>{});
      if(page.url()!==wanted&&pathOf(page.url())!==loginLanding)loginLanding=pathOf(page.url());
      continue;
    }
    await sleep(1000);
  }
}

// The sidebar task card carries the deferral contract in prose: required
// fields the user took on (the task stops at the form and waits for their
// takeover) plus the optional fields this dispatch left out (fill if wanted,
// leaving them empty is legal). No deferral → exactly the old description.
export function sidebarDescription(spec){
  return [
    `${spec.taskDisplay?.description??''}${spec.query?`\n本次请求：${spec.query}`:''}`.trim(),
    ...(spec.deferredLabels?.length?[`以下必填字段等你补填（点击"开始"后任务会停在对应表单）：${spec.deferredLabels.join('、')}`]:[]),
    ...(spec.openLabels?.length?[`以下字段可自行补充（留空则不填）：${spec.openLabels.join('、')}`]:[])
  ].filter(Boolean).join('\n');
}

export async function runScenario(spec,{emit}){
  const [{startBridge,pairPanel,sidebarLaunchOptions,setPanelInput,openNativeSidebar,minimizeWindow},errors]=await Promise.all([snapshotBridge(spec.runtimeRoot),errorTexts(spec.runtimeRoot)]);
  const channel=spec.browserChannel??process.env.BROWSER_CHANNEL??(spec.headless?'chromium':undefined);
  let context;
  try{
    context=await chromium.launchPersistentContext(spec.browserProfile,{
      headless:!!spec.headless,...(channel?{channel}:{}),...sidebarLaunchOptions({headless:!!spec.headless})
    });
  }catch(error){
    // Most often the shared profile is still held by a leftover browser
    // window; the first line keeps the launcher detail either way.
    throw Error(`PROFILE_BUSY: 无法用共享登录档案 ${spec.browserProfile} 启动浏览器（上一任务的浏览器窗口可能尚未退出，或该目录被其他浏览器占用）：${String(error.message).split('\n')[0]}`);
  }
  await restoreCookies(context,spec.browserProfile);
  let bridge=null,stopped=false;
  // The cadence starts before supervision so the manual-login window is
  // covered; even a browser the user closes by hand keeps its last snapshot.
  const cookieTimer=setInterval(()=>void snapshotCookies(context,spec.browserProfile),10000);
  cookieTimer.unref?.();
  const close=async()=>{
    if(stopped)return;stopped=true;
    clearInterval(cookieTimer);
    await snapshotCookies(context,spec.browserProfile);
    await bridge?.close().catch(()=>{});
    await context.close().catch(()=>{});
  };
  try{
    const page=context.pages()[0]??await context.newPage();
    try{await page.goto(spec.targetUrl,{waitUntil:'domcontentloaded',timeout:60000});}
    catch(error){throw Error(`TARGET_UNREACHABLE: 无法打开 ${spec.targetUrl}（${error.message}）`);}
    await waitForTargetTab(page,spec.targetUrl,spec.loginTimeoutMs??600000,emit);
    const taskDisplay={
      ...spec.taskDisplay,
      description:sidebarDescription(spec)
    };
    try{
      bridge=await startBridge({directory:join(spec.directory,'bridge'),targetUrl:spec.targetUrl,
        compilerBundle:spec.bundlePath,taskDisplay});
    }catch(error){
      if(/EADDRINUSE/.test(String(error.message)))
        throw Error(`BRIDGE_PORT_BUSY: 本地桥接端口仍被上一任务的浏览器占用。请关闭残留的浏览器窗口后重新派发。`);
      throw error;
    }
    const panel=await pairPanel(context,bridge,page);
    if(spec.input&&Object.keys(spec.input).length)await setPanelInput(panel,spec.input);
    // The native side panel needs headed Chrome; headless runs keep the
    // panel tab as the drivable UI instead (same fallback as the examples).
    const sidebar=spec.headless?{opened:false,error:'HEADLESS_NO_SIDEBAR'}:await openNativeSidebar(panel);
    if(sidebar.opened)await panel.close();
    emit({type:'launched',directory:spec.directory,targetUrl:spec.targetUrl,nativeSidebar:sidebar.opened});
    emit({type:'runtime',origin:bridge.runtime.origin});
    emit({type:'prefilled',fields:Object.keys(spec.input??{}),nativeSidebar:sidebar.opened});
    return {
      context,page,bridge,errors,
      panel:sidebar.opened?null:panel,
      directory:spec.directory,
      get runtimeOrigin(){return bridge?.runtime?.origin??null},
      // The finished task folds its browser window into the taskbar (headed
      // only; headless has no window to fold). supervise calls it when the
      // runtime reaches COMPLETED; a failure keeps the window untouched.
      minimizeOnDone:spec.headless?null:()=>minimizeWindow(page),
      close
    };
  }catch(error){
    await close();
    throw error;
  }
}

// Read-only supervision through the same public view the sidebar renders.
// A disconnect (release) drops the runtime session; a re-pair through the
// panel starts a fresh one on a new port, so the origin is re-read per tick
// instead of cached. Terminal COMPLETED/RECOVERY keeps the browser open for
// inspection until the context closes or the host shuts this child down; a
// completed task's window is minimized (the result is already on the chat
// side), a failed task's window stays visible for the manual verification.
export async function supervise(handle,{emit}){
  const {describeError,labelOf}=handle.errors;
  let lastKey=null,misses=0,nullSince=null,terminal=null;
  const closed=new Promise(done=>handle.context.on('close',done));
  const timer=setInterval(async()=>{
    if(terminal)return;
    const origin=handle.runtimeOrigin;
    if(!origin){
      misses=0;
      if(!nullSince){
        nullSince=Date.now();
        emit({type:'phase',phase:'waiting_user',runtimeState:'DISCONNECTED',note:'侧栏连接已断开；如需继续请在侧栏重新连接当前标签页。'});
      }else if(Date.now()-nullSince>120000){
        terminal={type:'failed',code:'released',message:'侧栏连接断开超过 2 分钟，任务监督结束。页面已交还用户；结果未核验。'};
        emit(terminal);clearInterval(timer);
      }
      return;
    }
    nullSince=null;
    let view;
    try{
      const response=await fetch(`${origin}/api/state`,{signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw Error(`HTTP ${response.status}`);
      view=await response.json();misses=0;
    }catch{
      if(++misses>20){
        terminal={type:'failed',code:'runtime_unreachable',message:'Runtime /api/state 持续不可达，监督中断。'};
        emit(terminal);clearInterval(timer);
      }
      return;
    }
    const phase=PHASE_OF_STATE[view.state]??'running';
    const note=phase==='waiting_user'?noteFor(view,{labelOf}):null;
    const key=`${phase}|${note??''}`;
    if(key!==lastKey){lastKey=key;emit({type:'phase',phase,runtimeState:view.state,...(note?{note}:{})});}
    if(phase==='completed'||phase==='failed'){
      clearInterval(timer);
      if(phase==='completed'){
        // Fold the finished task's window into the taskbar after the result
        // has been reported: fire-and-forget so the terminal event is never
        // delayed by (or broken by) a window that refuses to minimize.
        handle.minimizeOnDone?.().catch(()=>{});
        terminal={type:'completed',directory:handle.directory??null,view:summarize(view)};
        emit(terminal);
      }else{
        const events=[...(view.events??[])];
        const stopped=[...events].reverse().find(event=>event.type==='runtime.stopped');
        const wrote=events.some(event=>event.type==='write.observed');
        terminal={type:'failed',code:'recovery_required',
          message:`Runtime 已进入恢复状态（RECOVERY_REQUIRED）并停止后续执行${view.error?`：${describeError(view.error,view)}`:''}${stopped?.message&&stopped.message!==view.error?`（停止原因：${describeError(stopped.message,view)}）`:''}。${wrote?'已观察到业务写入，请人工核实业务结果后再决定是否重试。':'未观察到业务写入，业务状态应未改变；请按侧栏状态处理后重新发起。'}`};
        emit(terminal);
      }
    }
  },1500);
  await closed;
  clearInterval(timer);
  if(!terminal){
    terminal={type:'failed',code:'browser_closed',message:'浏览器在任务终态前被关闭。'};
    emit(terminal);
  }
  return terminal;
}

function noteFor(view,{labelOf}){
  if(view.state==='WAITING_USER')return view.handoff?.missing?.length
    ?`缺少字段：${view.handoff.missing.map(name=>labelOf(view,name)).join('、')}。等待用户接管网页后补充。`
    :'Agent 请求接管。';
  if(view.state==='HUMAN_ACTIVE')return '用户已接管网页，等待修改后交还。';
  if(view.state==='PAUSED')return '任务已暂停。';
  return '侧栏已就绪，等待用户点击开始。';
}

function summarize(view){
  return {state:view.state,workflow_id:view.workflow_id,nodes:view.nodes,outputs:view.outputs,handoff:view.handoff??null};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const emit=event=>console.log(JSON.stringify(event));
  const spec=JSON.parse(process.env.WORKFLOW_LAUNCH_SPEC);
  let handle=null,stopping=false;
  const stop=async reason=>{
    if(stopping)return;stopping=true;
    emit({type:'exiting',reason});
    await handle?.close().catch(()=>{});
    process.exit(0);
  };
  process.on('SIGINT',()=>void stop('signal'));
  process.on('SIGTERM',()=>void stop('signal'));
  // The host's graceful shutdown arrives as a JSON line on stdin; EOF
  // (close/end) remains the fallback with the same semantics.
  let stdinBuffer='';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data',chunk=>{
    stdinBuffer+=chunk;
    let index;
    while((index=stdinBuffer.indexOf('\n'))>=0){
      const line=stdinBuffer.slice(0,index).trim();
      stdinBuffer=stdinBuffer.slice(index+1);
      if(!line)continue;
      try{if(JSON.parse(line).type==='shutdown')void stop('host_shutdown');}
      catch{/* ignore non-JSON input */}
    }
  });
  process.stdin.on('close',()=>void stop('stdin_closed'));
  process.stdin.on('end',()=>void stop('stdin_closed'));
  process.stdin.resume();
  try{
    handle=await runScenario(spec,{emit});
    const terminal=await supervise(handle,{emit});
    await stop(terminal.type);
  }catch(error){
    const code=[['LOGIN_TIMEOUT','login_timeout'],['TARGET_UNREACHABLE','target_unreachable'],
      ['PROFILE_BUSY','profile_busy'],['BRIDGE_PORT_BUSY','bridge_port_busy']]
      .find(([prefix])=>error.message.startsWith(prefix))?.[1]??'launcher_error';
    emit({type:'failed',code,message:error.message});
    await stop('launch_failed');
  }
}
