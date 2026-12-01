import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {chromium} from 'playwright';
import {mkdtemp,mkdir,writeFile,rm,access} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startA2AHost,browserProfileFor} from '../integrations/a2a/host.mjs';
import {runScenario,supervise,sidebarDescription} from '../integrations/a2a/launch-child.mjs';
import {graphFixture,startFixture} from '../../../../tests/fixtures/graph-app.mjs';

// Full-stack acceptance over the real shared runtime: the first half drives
// the A2A host like the OpenClaw plugin does (dispatch → headless browser +
// extension pairing → prefilled sidebar → waiting_user), the second half runs
// the generic launcher as a library, clicks the sidebar's 开始 (the only step
// that always belongs to the user) and supervises to the verified terminal
// state. Requires the runtime snapshot (`npm run plugin:pack`).
const pluginRoot=fileURLToPath(new URL('../',import.meta.url));
await mkdir(join(pluginRoot,'output'),{recursive:true});
const snapshotReady=await access(join(pluginRoot,'runtime','bridge.mjs')).then(()=>true,()=>false);

async function rpc(host,method,params){
  const response=await fetch(`http://127.0.0.1:${host.port}/a2a/v1`,{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${host.token}`},
    body:JSON.stringify({jsonrpc:'2.0',id:`test-${randomUUID()}`,method,params})
  });
  return await response.json();
}
async function installGraph(graphsDir,targetUrl,name='fixture'){
  const directory=join(graphsDir,name);
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'bundle.json'),JSON.stringify(graphFixture()));
  await writeFile(join(directory,'scenario.json'),JSON.stringify({schema:'openclaw.graph/1',name,targetUrl,
    taskDisplay:{description:'创建一个项目，再在其中创建一条任务。',
      parameters:[{name:'name',label:'项目名称'},{name:'title',label:'任务标题'},{name:'assignee',label:'负责人'}],
      done:'项目与任务已创建，官方回读核对通过。'}}));
  return directory;
}
// Chat-side fields are scalars only (the plugin tool schema has no arrays);
// the host coerces them against the bundle contract before launch.
const CHAT_FIELDS={name:'Plugin dispatch',quota:'2',enabled:'false',level:'high',tags:'[]',title:'Follow-up',assignee:'plugin'};
const FULL_INPUT={name:'Plugin dispatch',quota:2,enabled:false,level:'high',tags:[],title:'Follow-up',assignee:'plugin'};
// The same dispatch with the confirm-intent field (assignee) deferred: the
// user said in chat they will fill it themselves in the browser.
const DEFERRED_CHAT_FIELDS={...CHAT_FIELDS};delete DEFERRED_CHAT_FIELDS.assignee;
const DEFERRED_INPUT={...FULL_INPUT};delete DEFERRED_INPUT.assignee;

test('a dispatch reaches the paired sidebar with prefilled fields',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','dispatch-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  try{
    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'帮我创建一个项目并加一条任务'},{kind:'data',data:{graph:'fixture',fields:CHAT_FIELDS}}]},
      configuration:{returnImmediately:true}});
    const taskId=sent.result.task.id;
    assert.equal(sent.result.task.status.state,'TASK_STATE_WORKING');
    // The child opens the headless browser, pairs the sidebar and prefills
    // the folded editor; poll the task until the sidebar is up.
    const deadline=Date.now()+120000;
    let task;
    while(Date.now()<deadline){
      task=(await rpc(host,'GetTask',{id:taskId})).result.task;
      if(task.extensions.workflowRuntime.phase!=='waiting_browser')break;
      await new Promise(done=>setTimeout(done,1000));
    }
    const extension=task.extensions.workflowRuntime;
    assert.equal(extension.phase,'waiting_user');
    assert.deepEqual(extension.prefill.fields.sort(),Object.keys(CHAT_FIELDS).sort());
    assert.equal(extension.targetUrl,`${app.origin}/lookup`);
    await access(extension.evidence); // session evidence directory exists
    assert.match(task.status.message.parts[0].text,/等待用户在侧栏点击开始/);
  }finally{
    await host.close(); // stdin EOF → child closes browser through its handlers
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('the generic launcher completes a fully-specified graph after the user clicks 开始',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','scenario-'));
  const graphsDir=join(base,'graphs');
  const directory=await installGraph(graphsDir,`${app.origin}/lookup`);
  const events=[];
  const emit=event=>events.push(event);
  let handle;
  try{
    handle=await runScenario({
      runtimeRoot:pluginRoot,graph:'fixture',graphsDir,
      directory:join(base,'session'),targetUrl:`${app.origin}/lookup`,
      bundlePath:join(directory,'bundle.json'),browserProfile:join(graphsDir,'fixture','browser'),
      taskDisplay:{description:'创建一个项目，再在其中创建一条任务。',parameters:[{name:'name',label:'项目名称'}],done:'项目与任务已创建。'},
      query:'帮我创建一个项目并加一条任务',input:FULL_INPUT,headless:true
    },{emit});
    // Headless has no native sidebar, so the panel stays a tab the test can
    // drive — exactly the step a human performs in the real flow.
    assert.ok(handle.panel,'panel tab should remain in headless mode');
    const types=()=>events.map(event=>event.type);
    assert.ok(types().includes('launched'));
    assert.ok(types().includes('prefilled'));
    await handle.panel.locator('#start').click();
    const terminal=new Promise(done=>{
      const check=setInterval(()=>{
        const found=events.find(event=>event.type==='completed'||event.type==='failed');
        if(found){clearInterval(check);done(found);}
      },200);
    });
    const supervision=supervise(handle,{emit});
    const outcome=await withTimeout(terminal,180000,'terminal event not observed within 180s');
    await handle.close();
    assert.equal((await supervision).type,'completed');
    assert.equal(outcome.type,'completed');
    // Phases are 1.5s samples, not a trace: a fast run may jump straight to
    // the terminal sample, so only require well-formed phase events.
    for(const event of events.filter(event=>event.type==='phase'))
      assert.ok(['waiting_user','running','completed','failed'].includes(event.phase));
    assert.equal(app.records.projects.length,1);
    assert.equal(app.records.tasks.length,1);
  }finally{
    await handle?.close().catch(()=>{});
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('after the manual login the launcher brings the tab to the target itself',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  // The gated fixture mirrors apps that stranded users on the
  // home page: an unauthenticated GET of the target redirects to /login, and
  // the login POST lands on /home — the app itself never returns to the
  // originally requested URL. Only the launcher's own navigation can bring
  // the tab back to the target; the auto-submitting login form stands in for
  // the human the launcher must not touch while waiting.
  const app=await startFixture({loginGate:true});
  const base=await mkdtemp(resolve(pluginRoot,'output','login-gate-'));
  const graphsDir=join(base,'graphs');
  const directory=await installGraph(graphsDir,`${app.origin}/lookup`);
  const events=[];
  let handle;
  try{
    handle=await runScenario({
      runtimeRoot:pluginRoot,graph:'fixture',graphsDir,
      directory:join(base,'session'),targetUrl:`${app.origin}/lookup`,
      bundlePath:join(directory,'bundle.json'),browserProfile:join(graphsDir,'fixture','browser'),
      taskDisplay:{description:'创建一个项目。',parameters:[{name:'name',label:'项目名称'}],done:'项目与任务已创建。'},headless:true
    },{emit:event=>events.push(event)});
    const loginWait=events.find(event=>event.type==='waiting_login');
    assert.ok(loginWait,'waiting_login should be announced while logged out');
    assert.match(loginWait.note,/自动进入/);
    assert.equal(handle.page.url(),`${app.origin}/lookup`);
    assert.ok(events.some(event=>event.type==='launched'));
  }finally{
    await handle?.close().catch(()=>{});
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('a dispatch deferring a required field reaches the sidebar and names it for the user',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','deferred-view-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  try{
    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'帮我创建一个项目并加一条任务，负责人我自己填'},{kind:'data',data:{graph:'fixture',fields:DEFERRED_CHAT_FIELDS,manual_fields:['assignee']}}]},
      configuration:{returnImmediately:true}});
    const taskId=sent.result.task.id;
    assert.equal(sent.result.task.status.state,'TASK_STATE_WORKING');
    const deadline=Date.now()+120000;
    let task;
    while(Date.now()<deadline){
      task=(await rpc(host,'GetTask',{id:taskId})).result.task;
      if(task.extensions.workflowRuntime.phase!=='waiting_browser')break;
      await new Promise(done=>setTimeout(done,1000));
    }
    const extension=task.extensions.workflowRuntime;
    assert.equal(extension.phase,'waiting_user');
    // The deferred field is visible to the chat model and excluded from the
    // prefill the child delivered to the sidebar editor.
    assert.deepEqual(extension.deferred,['assignee']);
    assert.deepEqual(extension.prefill.fields.sort(),Object.keys(DEFERRED_CHAT_FIELDS).sort());
    assert.match(task.status.message.parts[0].text,/要自己在浏览器中补充：负责人/);
    assert.match(task.status.message.parts[0].text,/等待用户在侧栏点击开始/);
  }finally{
    await host.close();
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('a blanket-deferral dispatch (defer_missing) defers every missing required field without naming them',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','deferred-blanket-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  try{
    // "其他信息我自己填": no manual_fields list, just the blanket switch —
    // the still-missing required field (assignee) defers all by itself.
    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'帮我创建一个项目并加一条任务，其他信息我自己填'},{kind:'data',data:{graph:'fixture',fields:DEFERRED_CHAT_FIELDS,defer_missing:true}}]},
      configuration:{returnImmediately:true}});
    const taskId=sent.result.task.id;
    assert.equal(sent.result.task.status.state,'TASK_STATE_WORKING');
    const deadline=Date.now()+120000;
    let task;
    while(Date.now()<deadline){
      task=(await rpc(host,'GetTask',{id:taskId})).result.task;
      if(task.extensions.workflowRuntime.phase!=='waiting_browser')break;
      await new Promise(done=>setTimeout(done,1000));
    }
    const extension=task.extensions.workflowRuntime;
    assert.equal(extension.phase,'waiting_user');
    assert.deepEqual(extension.deferred,['assignee']);
    assert.deepEqual(extension.prefill.fields.sort(),Object.keys(DEFERRED_CHAT_FIELDS).sort());
    assert.match(task.status.message.parts[0].text,/要自己在浏览器中补充：负责人/);
  }finally{
    await host.close();
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

// Pure composition check for the sidebar task card: the deferral contract in
// prose (runs without the runtime snapshot).
test('sidebar description names deferred required fields and open optional fields',{timeout:30000},()=>{
  const description=sidebarDescription({
    taskDisplay:{description:'新增一道试题。'},
    query:'帮我新增一道简答题',
    deferredLabels:['试题名称','答案'],
    openLabels:['选项A','选项B','答案解析']
  });
  assert.match(description,/新增一道试题。/);
  assert.match(description,/本次请求：帮我新增一道简答题/);
  assert.match(description,/以下必填字段等你补填[^\n]*试题名称、答案/);
  assert.match(description,/以下字段可自行补充[^\n]*选项A、选项B、答案解析/);
  // No deferral declared → exactly the old single-block description.
  assert.equal(sidebarDescription({taskDisplay:{description:'x'},query:'q'}),'x\n本次请求：q');
  assert.equal(sidebarDescription({taskDisplay:{description:'x'}}),'x');
});

test('a deferred required field stops the started task at the original form until the user takes over',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','deferred-takeover-'));
  const graphsDir=join(base,'graphs');
  const directory=await installGraph(graphsDir,`${app.origin}/lookup`);
  const events=[];
  const emit=event=>events.push(event);
  let handle;
  try{
    handle=await runScenario({
      runtimeRoot:pluginRoot,graph:'fixture',graphsDir,
      directory:join(base,'session'),targetUrl:`${app.origin}/lookup`,
      bundlePath:join(directory,'bundle.json'),browserProfile:join(graphsDir,'fixture','browser'),
      taskDisplay:{description:'创建一个项目，再在其中创建一条任务。',parameters:[{name:'name',label:'项目名称'},{name:'assignee',label:'负责人'}],done:'项目与任务已创建。'},
      query:'帮我创建一个项目并加一条任务，负责人我自己填',input:DEFERRED_INPUT,headless:true
    },{emit});
    assert.ok(handle.panel,'panel tab should remain in headless mode');
    await handle.panel.locator('#start').click();
    // The project node completes automatically; the task form keeps the
    // filled title and stops for the deferred assignee.
    await handle.panel.locator('#message').filter({hasText:'缺少字段：负责人'}).waitFor({timeout:60000});
    assert.match(handle.page.url(),/\/tasks\/new/);
    assert.equal(app.records.projects.length,1);
    assert.equal(app.records.tasks.length,0);
    await handle.panel.locator('#takeover').click();
    // The page keeps its input mask until the engine confirms HUMAN_ACTIVE;
    // filling earlier races the mask's beforeinput blocker and the typed text
    // is dropped (the same sync the launcher suite does via #status).
    await handle.panel.locator('#status').filter({hasText:'由你操作'}).waitFor({timeout:60000});
    await handle.page.locator('#assignee').fill('human-takeover');
    await handle.panel.locator('#back').click();
    const terminal=new Promise(done=>{
      const check=setInterval(()=>{
        const found=events.find(event=>event.type==='completed'||event.type==='failed');
        if(found){clearInterval(check);done(found);}
      },200);
    });
    const supervision=supervise(handle,{emit});
    const outcome=await withTimeout(terminal,180000,'terminal event not observed within 180s');
    await handle.close();
    assert.equal(outcome.type,'completed');
    assert.equal((await supervision).type,'completed');
    assert.equal(app.records.tasks.length,1);
    assert.equal(app.records.tasks[0].assignee,'human-takeover');
    assert.equal(app.records.tasks[0].title,'Follow-up');
  }finally{
    await handle?.close().catch(()=>{});
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

// Bridge port the launcher's bridge listens on while its browser is alive.
const portOpen=port=>new Promise(done=>{
  const socket=net.connect({port,host:'127.0.0.1'});
  socket.once('connect',()=>{socket.destroy();done(true)});
  socket.once('error',()=>done(false));
});
// A node:test timeout never settles the test body, so its finally-cleanup
// would not run and the browser + bridge port would leak into later tests.
// Bounded waits turn a hung flow into a failing one that still cleans up.
const withTimeout=(promise,ms,message)=>{
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms);});
  return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer));
};
// Dispatch through the host like the plugin does and wait for the spawned
// child to reach a phase past waiting_browser (sidebar paired = waiting_user).
async function dispatchToSidebar(host,text,graph='fixture'){
  const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
    parts:[{kind:'text',text},{kind:'data',data:{graph,fields:CHAT_FIELDS}}]},
    configuration:{returnImmediately:true}});
  const taskId=sent.result.task.id;
  const deadline=Date.now()+120000;
  let task=sent.result.task;
  while(task.extensions.workflowRuntime.phase==='waiting_browser'&&Date.now()<deadline){
    await new Promise(done=>setTimeout(done,1000));
    task=(await rpc(host,'GetTask',{id:taskId})).result.task;
  }
  return task;
}

test('a new dispatch auto-closes a completed task\'s kept-open browser and reuses the shared profile',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','sequential-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  // Two graphs of the same app: they must share one login archive, keyed by
  // the target origin under dataDir rather than living in the graph dirs.
  await installGraph(graphsDir,`${app.origin}/lookup`);
  await installGraph(graphsDir,`${app.origin}/lookup`,'fixture-b');
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  const sharedProfile=browserProfileFor(dataDir,`${app.origin}/lookup`);
  try{
    // First dispatch: a real child opens the headless browser and pairs the
    // sidebar; its launcher, browser and bridge stay alive afterwards.
    const first=await dispatchToSidebar(host,'帮我创建一个项目并加一条任务');
    assert.equal(first.extensions.workflowRuntime.phase,'waiting_user');
    await access(sharedProfile); // the shared archive was created and used
    assert.ok(!resolve(sharedProfile).startsWith(resolve(graphsDir)));

    // Record the terminal state exactly as the child's completed event would
    // (点击“开始” belongs to the user inside the child's browser, out of test
    // reach): the record turns completed while the child keeps running — the
    // real post-completion state, since the launcher waits for the browser to
    // close before exiting.
    await host.store.update(host.store.get(first.id),{state:'completed',phase:'completed',note:'图 fixture 任务完成。'});

    // The second dispatch on the other graph of the same app must end the
    // first child first: without that its browser keeps the shared profile
    // directory and the fixed bridge port locked and the new launcher dies
    // at startup. Reaching the paired sidebar proves both were released.
    const second=await dispatchToSidebar(host,'再帮我创建一个项目并加一条任务','fixture-b');
    assert.equal(second.extensions.workflowRuntime.phase,'waiting_user');
    assert.notEqual(second.id,first.id);
    // The closed task says so, for the chat side reading it later.
    assert.match(host.store.get(first.id).note,/自动关闭/);
  }finally{
    await host.close();
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('a recovery task keeps its browser; a new dispatch is rejected with verification instructions',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','recovery-held-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  try{
    const first=await dispatchToSidebar(host,'帮我创建一个项目并加一条任务');
    assert.equal(first.extensions.workflowRuntime.phase,'waiting_user');

    // Simulate the recovery terminal state as the child's failed event would
    // record it: the launcher deliberately keeps browser + bridge open so the
    // user can verify the unverified write on the real page.
    await host.store.update(host.store.get(first.id),{state:'failed',phase:'failed',
      error:{code:'recovery_required',message:'Runtime 已进入恢复状态（RECOVERY_REQUIRED）并停止后续执行。'}});

    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'再帮我创建一个项目'},{kind:'data',data:{graph:'fixture',fields:CHAT_FIELDS}}]},
      configuration:{returnImmediately:true}});
    const second=sent.result.task;
    assert.equal(second.status.state,'TASK_STATE_REJECTED');
    assert.equal(second.extensions.workflowRuntime.error.code,'browser_held_for_verification');
    assert.match(second.status.message.parts[0].text,new RegExp(first.id));
    assert.match(second.status.message.parts[0].text,/核实实际保存结果/);

    // The recovery scene is untouched: its bridge port is still listening and
    // its task record carries no auto-close note.
    assert.equal(await portOpen(4319),true);
    assert.doesNotMatch(host.store.get(first.id).note??'',/自动关闭/);
  }finally{
    await host.close();
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('a dispatch is rejected with browser_busy while the fixed bridge port is held',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','port-held-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  // Anything still listening on the bridge port (a launcher that has not
  // exited yet) must stop the dispatch up front instead of letting the new
  // task die on EADDRINUSE right after the user's manual login.
  const blocker=net.createServer();
  await new Promise(done=>blocker.listen(4319,'127.0.0.1',done));
  try{
    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'帮我创建一个项目并加一条任务'},{kind:'data',data:{graph:'fixture',fields:CHAT_FIELDS}}]},
      configuration:{returnImmediately:true}});
    const task=sent.result.task;
    assert.equal(task.status.state,'TASK_STATE_REJECTED');
    assert.equal(task.extensions.workflowRuntime.error.code,'browser_busy');
    assert.match(task.status.message.parts[0].text,/4319/);
    assert.match(task.status.message.parts[0].text,/浏览器窗口/);
  }finally{
    await new Promise(done=>blocker.close(done));
    await host.close();
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});

test('a dispatch blocked by a foreign browser on the shared profile recovers once it closes',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','profile-held-'));
  const graphsDir=join(base,'graphs'),dataDir=join(base,'data');
  await installGraph(graphsDir,`${app.origin}/lookup`);
  const host=await startA2AHost({port:0,root:pluginRoot,graphsDir,dataDir,headless:true});
  // A browser this host never launched holds the shared login archive:
  // Chromium keeps the profile's lockfile exclusively while it runs, which
  // is exactly what the release check must detect.
  const sharedProfile=browserProfileFor(dataDir,`${app.origin}/lookup`);
  const foreign=await chromium.launchPersistentContext(sharedProfile,{headless:true,channel:'chromium'});
  try{
    const sent=await rpc(host,'SendMessage',{message:{messageId:`m-${randomUUID()}`,role:'ROLE_USER',
      parts:[{kind:'text',text:'帮我创建一个项目并加一条任务'},{kind:'data',data:{graph:'fixture',fields:CHAT_FIELDS}}]},
      configuration:{returnImmediately:true}});
    const task=sent.result.task;
    assert.equal(task.status.state,'TASK_STATE_REJECTED');
    assert.equal(task.extensions.workflowRuntime.error.code,'browser_busy');
    assert.match(task.status.message.parts[0].text,/登录档案/);
  }finally{
    await foreign.close();
  }
  // Once the foreign browser is gone the same dispatch proceeds normally —
  // the launcher opens the shared profile (lockfile released) and the
  // sidebar reaches the paired state.
  const task=await dispatchToSidebar(host,'再帮我创建一个项目并加一条任务');
  assert.equal(task.extensions.workflowRuntime.phase,'waiting_user');
  await host.close();
  await app.close();
  await rm(base,{recursive:true,force:true}).catch(()=>{});
});

test('the launcher snapshots and restores session cookies across browser restarts',{timeout:240000,skip:snapshotReady?false:'runtime 快照缺失：先运行 npm run plugin:pack'},async()=>{
  const app=await startFixture();
  const base=await mkdtemp(resolve(pluginRoot,'output','cookies-'));
  const graphsDir=join(base,'graphs');
  const directory=await installGraph(graphsDir,`${app.origin}/lookup`);
  const profile=join(base,'profile');
  const scenario=extra=>({runtimeRoot:pluginRoot,graph:'fixture',graphsDir,
    targetUrl:`${app.origin}/lookup`,bundlePath:join(directory,'bundle.json'),
    browserProfile:profile,taskDisplay:{description:'创建一个项目。'},headless:true,...extra});
  let handle;
  try{
    handle=await runScenario(scenario({directory:join(base,'session')}),{emit:()=>{}});
    // A session cookie in the live context stands in for the manual login:
    // no expiry, exactly the kind Chrome drops when the browser exits.
    await handle.context.addCookies([{name:'PLUGIN-SESSION',value:'token-1',url:`${app.origin}/`}]);
    await handle.close();
    await access(join(profile,'session-cookies.json')); // close-time snapshot exists
    handle=await runScenario(scenario({directory:join(base,'session-2')}),{emit:()=>{}});
    const cookies=await handle.context.cookies(`${app.origin}/`);
    const session=cookies.find(cookie=>cookie.name==='PLUGIN-SESSION');
    assert.ok(session&&session.value==='token-1'&&session.expires===-1,
      'the session cookie should be replayed into the fresh context');
  }finally{
    await handle?.close().catch(()=>{});
    await app.close();
    await rm(base,{recursive:true,force:true}).catch(()=>{});
  }
});
