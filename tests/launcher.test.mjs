import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,writeFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { chromium } from 'playwright';
import { startBridge,pairPanel,sidebarArgs,sidebarLaunchOptions,minimizeWindow } from '../runtime/bridge.mjs';
import { graphFixture,startFixture } from './fixtures/graph-app.mjs';

test('the canonical service launches with file permissions behind the sidebar extension bridge',{timeout:120000},async()=>{
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/service-')),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(graphFixture()));
  const app=await startFixture();let context,bridge;
  try {
    // channel 'chromium' keeps the new headless mode, which still loads
    // extensions; the default headless shell does not.
    context=await chromium.launchPersistentContext(join(dir,'browser'),{headless:true,channel:'chromium',args:sidebarArgs()});
    const page=context.pages()[0];await page.goto(app.origin+'/lookup');
    bridge=await startBridge({directory:join(dir,'bridge'),targetUrl:page.url(),compilerBundle:bundle,
      taskDisplay:{description:'创建一个项目，再在其中创建一条任务并指派负责人。',
        parameters:[{name:'name',label:'项目名称'},{name:'quota',label:'配额'},{name:'enabled',label:'是否启用'},{name:'level',label:'等级'},{name:'tags',label:'标签'},{name:'title',label:'任务标题'},{name:'assignee',label:'负责人'}],
        done:'项目与任务已创建，官方回读核对通过。'}});
    const panel=await pairPanel(context,bridge,page,{name:'Launcher test',quota:0,enabled:false,level:'high',tags:[],title:'Follow-up'});
    // Editing the folded JSON by deleting a line leaves a trailing comma; the
    // panel must tolerate it and start anyway — missing fields hand over to
    // the user on the page instead of blocking the run.
    await panel.locator('#input').evaluate(element=>{element.value='{\n  "name": "Launcher test",\n  "quota": 0,\n  "enabled": false,\n  "level": "high",\n  "tags": [],\n  "title": "Follow-up",\n}';element.dispatchEvent(new Event('input',{bubbles:true}));});
    const health=await(await fetch(bridge.runtime.origin+'/api/health')).json();assert.equal(health.permission,true);
    // The task card reads as natural language: launcher-provided wording and
    // labeled values from the prefilled input, with JSON folded away.
    await panel.locator('#task-desc').filter({hasText:'创建一个项目'}).waitFor();
    const params=await panel.locator('#params').innerText();
    assert.match(params,/项目名称/);assert.match(params,/Launcher test/);assert.match(params,/任务标题/);assert.match(params,/Follow-up/);
    assert.equal(await panel.locator('#advanced').getAttribute('open'),null);
    // Connected: the pairing card must actually disappear ([hidden] CSS guard).
    assert.equal(await panel.evaluate(()=>getComputedStyle(document.getElementById('setup')).display),'none');
    await panel.locator('#start').click();
    await panel.locator('#status').filter({hasText:'等待你接管'}).waitFor();
    assert.ok(await panel.locator('#advanced').isHidden());
    assert.match(await panel.locator('#message').innerText(),/负责人/);
    // While the run is waiting, the page still carries the input mask.
    assert.ok(await page.evaluate(()=>document.getElementById('__runtime_input_cover')!==null));
    await panel.locator('#takeover').click();await panel.locator('#status').filter({hasText:'由你操作'}).waitFor();
    await page.locator('#assignee').fill('human');await page.getByRole('button',{name:'Save'}).click();await page.waitForURL('**/saved/1');
    // Observing the human write bumps the state version; wait for the pushed
    // update so the return below carries the current version.
    await panel.waitForFunction(()=>chrome.runtime.sendMessage({type:'snapshot'}).then(r=>r.data.state.events.some(e=>e.type==='write.observed'&&e.node==='task')));
    await panel.locator('#back').click();
    await panel.locator('#status').filter({hasText:'已完成'}).waitFor();
    // Completion reads as natural language only: the launcher's done line,
    // never the raw outputs JSON.
    const message=await panel.locator('#message').innerText();
    assert.match(message,/项目与任务已创建，官方回读核对通过。页面已交还，可自由操作。/);
    assert.doesNotMatch(message,/结果：/);
    // The page mask is removed and the extension drops its debugger attach,
    // handing the tab back while the panel keeps the final state.
    assert.equal(await page.evaluate(()=>document.getElementById('__runtime_input_cover')),null);
    await panel.waitForFunction(()=>chrome.runtime.sendMessage({type:'snapshot'}).then(r=>r.data?.released===true),null,{timeout:15000});
    assert.equal(app.records.projects.length,1);assert.equal(app.records.tasks.length,1);
  }finally{await bridge?.close();await context?.close();await app.close();}
});

test('transport loss hands the blocked page back with the recovery banner',{timeout:120000},async()=>{
  // Regression for a dead guard in the extension: the disconnect push used to
  // check window.__runtimeOwner, a global only the pre-graph runtime ever set,
  // so the condition was always false. On websocket loss the bridge closes the
  // runtime's CDP link before stopping it — the engine can no longer reach the
  // page — so only the extension's debugger-side push can downgrade the
  // input-blocking cover to the passive recovery banner.
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/service-')),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(graphFixture()));
  const app=await startFixture();let context,bridge;
  try {
    context=await chromium.launchPersistentContext(join(dir,'browser'),{headless:true,channel:'chromium',args:sidebarArgs()});
    const page=context.pages()[0];await page.goto(app.origin+'/lookup');
    bridge=await startBridge({directory:join(dir,'bridge'),targetUrl:page.url(),compilerBundle:bundle,
      taskDisplay:{description:'创建一个项目，再在其中创建一条任务并指派负责人。',
        parameters:[{name:'name',label:'项目名称'},{name:'quota',label:'配额'},{name:'enabled',label:'是否启用'},{name:'level',label:'等级'},{name:'tags',label:'标签'},{name:'title',label:'任务标题'},{name:'assignee',label:'负责人'}],
        done:'项目与任务已创建，官方回读核对通过。'}});
    const panel=await pairPanel(context,bridge,page,{name:'Transport loss',quota:0,enabled:false,level:'high',tags:[],title:'Follow-up'});
    await panel.locator('#start').click();
    await panel.locator('#status').filter({hasText:'等待你接管'}).waitFor();
    // While the run waits for takeover the cover blocks every input.
    assert.equal(await page.evaluate(()=>document.getElementById('__runtime_input_cover').style.pointerEvents),'auto');
    await bridge.close();
    await page.waitForFunction(()=>{const el=document.getElementById('__runtime_input_cover');return el&&el.style.pointerEvents==='none'&&/任务已停止/.test(el.textContent);},null,{timeout:15000});
    // Recovering pages must accept real input again: the capture-phase blockers
    // in control.js stand down for RECOVERY_REQUIRED.
    await page.locator('#assignee').fill('after-loss',{timeout:10000});
    // The pre-handoff project write stands; the task write never happened —
    // typing into the recovered page must not submit anything.
    assert.equal(app.records.projects.length,1);assert.equal(app.records.tasks.length,0);
  }finally{await bridge?.close();await context?.close();await app.close();}
});

test('handing back a schema-violating human submission names the field in task wording',{timeout:120000},async()=>{
  // Regression for the INVALID_FIELD dead end: the human fills a deferred
  // field with content the plan's pattern rejects (like "6.00" for a
  // shortest-form price) and clicks the page's own save. The write reaches
  // the server, so the engine stops in the unverified-write recovery state —
  // and the sidebar must say which field failed using the task card's own
  // wording instead of the engine's raw code.
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/service-')),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(graphFixture()));
  const app=await startFixture();let context,bridge;
  try {
    context=await chromium.launchPersistentContext(join(dir,'browser'),{headless:true,channel:'chromium',args:sidebarArgs()});
    const page=context.pages()[0];await page.goto(app.origin+'/lookup');
    bridge=await startBridge({directory:join(dir,'bridge'),targetUrl:page.url(),compilerBundle:bundle,
      taskDisplay:{description:'创建一个项目，再在其中创建一条任务并指派负责人。',
        parameters:[{name:'name',label:'项目名称'},{name:'quota',label:'配额'},{name:'enabled',label:'是否启用'},{name:'level',label:'等级'},{name:'tags',label:'标签'},{name:'title',label:'任务标题'},{name:'assignee',label:'负责人'}],
        done:'项目与任务已创建，官方回读核对通过。'}});
    const panel=await pairPanel(context,bridge,page,{name:'Invalid handback',quota:0,enabled:false,level:'high',tags:[],title:'Follow-up'});
    await panel.locator('#start').click();
    await panel.locator('#status').filter({hasText:'等待你接管'}).waitFor();
    await panel.locator('#takeover').click();await panel.locator('#status').filter({hasText:'由你操作'}).waitFor();
    // "Human!" violates the assignee pattern; the page's own Save submits it
    // natively, so the record lands before the engine ever sees the values.
    await page.locator('#assignee').fill('Human!');await page.getByRole('button',{name:'Save'}).click();await page.waitForURL('**/saved/1');
    const before=await panel.evaluate(()=>document.body.dataset.version);
    await panel.waitForFunction(v=>document.body.dataset.version!==v,before);
    await panel.locator('#back').click();
    await panel.locator('#status').filter({hasText:'需要核实'}).waitFor();
    const error=await panel.locator('#error').innerText();
    assert.match(error,/负责人/);assert.match(error,/不符合任务要求的格式/);assert.doesNotMatch(error,/INVALID_FIELD/);
    assert.doesNotMatch(await panel.locator('#detail').innerText(),/INVALID_FIELD/);
    // The native save did land server-side; the stop is the unverified-write
    // recovery, so the record exists and nothing may be resubmitted.
    assert.equal(app.records.tasks.length,1);assert.equal(app.records.tasks[0].assignee,'Human!');
  }finally{await bridge?.close();await context?.close();await app.close();}
});

// The finished demo task folds its window into the taskbar instead of
// leaving it over the desktop: minimizeWindow flips the window state to
// minimized through CDP while the browser itself stays alive (the host
// auto-closes it on the next dispatch; a human restores it from the taskbar).
// Verified under new-headless Chromium, which accepts the same state change
// on a window nobody sees — headed behavior is the same code path.
test('minimizeWindow folds the window away without closing the browser',{timeout:60000},async()=>{
  const dir=await mkdtemp(resolve('output/minimize-'));
  const context=await chromium.launchPersistentContext(join(dir,'browser'),{headless:true,channel:'chromium'});
  try{
    const page=context.pages()[0]??await context.newPage();
    const session=await context.newCDPSession(page);
    const before=await session.send('Browser.getWindowForTarget');
    await minimizeWindow(page);
    const after=await session.send('Browser.getWindowForTarget');
    assert.equal(before.bounds.windowState,'normal');
    assert.equal(after.bounds.windowState,'minimized');
    // The window is kept, not closed: the page still answers and the
    // launcher's later close() path (context.close) is untouched.
    assert.equal(await page.evaluate(()=>1),1);
    await session.detach();
  }finally{await context.close();}
});

// Demo windows track the OS window instead of Playwright's pinned default
// viewport. With the default 1280x720 emulation a window the user maximizes
// or resizes letterboxes the page in white — the page never even sees the
// resize — so the shared headed options disable viewport emulation and open
// maximized; headless keeps the pinned default for deterministic runs.
test('headed demo contexts follow the window instead of the pinned viewport',{timeout:60000},async()=>{
  const headed=sidebarLaunchOptions({headless:false});
  assert.equal(headed.viewport,null);
  assert.deepEqual(headed.args,[...sidebarArgs(),'--start-maximized']);
  assert.deepEqual(sidebarLaunchOptions({headless:true}),{args:sidebarArgs()});
  // Behavioral half under new headless (the same window code path as headed):
  // without viewport emulation the layout viewport follows the window size,
  // where the pinned default would stay 1280 regardless.
  await mkdir('output',{recursive:true});
  const dir=await mkdtemp(resolve('output/viewport-'));
  const context=await chromium.launchPersistentContext(join(dir,'browser'),{headless:true,channel:'chromium',viewport:null});
  try{
    const page=context.pages()[0]??await context.newPage();
    await page.goto('about:blank');
    const session=await context.newCDPSession(page);
    const {windowId}=await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds',{windowId,bounds:{left:0,top:0,width:900,height:700}});
    await page.waitForTimeout(300);
    const width=await page.evaluate(()=>window.innerWidth);
    assert.ok(width>800&&width<900,`innerWidth ${width} should track the resized window, not the pinned 1280`);
    await session.detach();
  }finally{await context.close();}
});
