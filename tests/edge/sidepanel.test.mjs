import test from 'node:test';import assert from 'node:assert/strict';import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';import {join,resolve,relative} from 'node:path';
import {launchSidePanel} from './launch.mjs';import {graphFixture,startFixture} from '../fixtures/graph-app.mjs';import {attachSidebar} from './panel.mjs';
for(const mode of ['return','manual','disconnect','early'])test(`real Edge Side Panel: ${mode}, selected tab, graph handoff and release`,{timeout:120000},async()=>{
 await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/edge-test-')),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(graphFixture()));const app=await startFixture({slow:mode==='early'?1200:false});let s,panel;
 try{
  s=await launchSidePanel({compilerBundle:bundle,directory:relative(process.cwd(),dir),preparePage:page=>page.goto(app.origin+'/lookup'),initialInput:{name:'Sidebar test',quota:0,enabled:false,level:'high',tags:[],title:'Follow-up',...(mode==='early'?{assignee:'Agent'}:{})}});
  panel=await attachSidebar(s.context);assert.ok(!s.context.pages().some(p=>p.url()===s.bridge.runtime.origin+'/'),'no standalone Runtime console');
  const state=async()=>await(await fetch(s.bridge.runtime.origin+'/api/state')).json();
  const wait=async expected=>{const deadline=Date.now()+20000;while(Date.now()<deadline){const value=await state();if(value.state===expected)return value;if(value.state==='RECOVERY_REQUIRED')throw Error(value.error);await new Promise(done=>setTimeout(done,50));}throw Error('STATE_TIMEOUT: '+expected);};
  assert.equal((await(await fetch(s.bridge.runtime.origin+'/api/health')).json()).permission,true);
  if(mode==='return'){
   await panel.evaluate(`(()=>{const e=document.querySelector('#input'),v=JSON.parse(e.value);v.name='Retained draft';e.value=JSON.stringify(v);e.dispatchEvent(new Event('input'))})()`);
   await new Promise(done=>setTimeout(done,100));await panel.send('Page.reload');await new Promise(done=>setTimeout(done,500));assert.equal(await panel.evaluate(`JSON.parse(document.querySelector('#input').value).name`),'Retained draft');
  }
  await panel.click('#start');if(mode==='early'){await wait('RUNNING');const deadline=Date.now()+15000;while(!app.records.projects.length){if(Date.now()>deadline)throw Error('FIRST_WRITE_TIMEOUT');await new Promise(done=>setTimeout(done,10));}await panel.click('#takeover');}const stopped=await wait('WAITING_USER');if(mode==='early')assert.equal(stopped.handoff.reason,'requested');assert.equal(app.records.projects.length,1);assert.equal(app.records.tasks.length,0);
  await panel.click('#takeover');await wait('HUMAN_ACTIVE');await s.page.locator('#assignee').fill('Side-panel-human');
  if(mode==='disconnect'){await s.bridge.close();await new Promise(done=>setTimeout(done,500));assert.equal(app.records.projects.length,1);assert.equal(app.records.tasks.length,0);assert.equal(await s.page.locator('#__runtime_input_cover').isVisible(),true);assert.equal(await s.page.locator('#__runtime_input_cover').evaluate(e=>e.style.pointerEvents),'none');await s.page.locator('#assignee').fill('Recovered-input');assert.equal(app.records.tasks.length,0);return;}
  if(mode==='manual'){await s.page.getByRole('button',{name:'Save'}).click();await s.page.waitForURL('**/saved/1');}
  // Reopen/reload the actual side panel without changing the original tab/run.
  await panel.send('Page.reload');await new Promise(done=>setTimeout(done,600));await panel.click('#back');await wait('COMPLETED');
  assert.equal(app.records.projects.length,1);assert.equal(app.records.tasks.length,1);assert.equal(app.records.tasks[0].assignee,'Side-panel-human');
  await new Promise(done=>setTimeout(done,400));await panel.click('#disconnect');await new Promise(done=>setTimeout(done,500));
  assert.equal(await s.page.locator('#__runtime_input_cover').isVisible(),false);
 }finally{await panel?.close();await s?.close();await app.close();}
});
