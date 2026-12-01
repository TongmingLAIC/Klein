// Real Edge side panel + original Gitea. Human GUI input is scripted.
import assert from 'node:assert/strict';import {mkdir,writeFile} from 'node:fs/promises';import {resolve,join} from 'node:path';import {randomUUID} from 'node:crypto';
import {launchGitea} from './launch.mjs';import {openNativeSidebar} from '../../runtime/bridge.mjs';import {attachSidebar} from '../../tests/edge/panel.mjs';
const out=resolve(process.argv[2]??`output/edge-gitea-${Date.now()}`);await mkdir(out,{recursive:true});const results=[];
for(const mode of ['return','manual']){
 const marker='edge-'+randomUUID().slice(0,12),directory=join(out,mode);const report={mode,marker,status:'failed',writes:[],checks:[],human:'scripted GUI',runtime_llm:false};let s,panel;const observed=[];
 try{
  s=await launchGitea({directory});const sidebar=await openNativeSidebar(s.panel);assert.equal(sidebar.opened,true);await s.panel.close();panel=await attachSidebar(s.context);
  s.page.on('request',req=>{if(req.method()==='POST'&&new URL(req.url()).pathname.endsWith('/issues/new'))observed.push((async()=>{const form=await new Response(req.postDataBuffer(),{headers:{'Content-Type':req.headers()['content-type']}}).formData();report.writes.push({title:form.get('title'),content:form.get('content')});})());});
  const state=async()=>await(await fetch(s.bridge.runtime.origin+'/api/state')).json();
  const wait=async expected=>{const deadline=Date.now()+60000;while(Date.now()<deadline){const v=await state();if(v.state===expected)return v;if(v.state==='RECOVERY_REQUIRED')throw Error(v.error);await new Promise(done=>setTimeout(done,100));}throw Error('STATE_TIMEOUT: '+expected);};
  const input={first_title:marker+' repair',first_content:'Preserve the login destination. Literal ,} and , ] must stay unchanged.',second_title:marker+' regression'};
  await panel.evaluate(`document.querySelector('#input').value=${JSON.stringify(JSON.stringify(input))}`);await panel.click('#start');await wait('WAITING_USER');await Promise.all(observed);assert.equal(report.writes.length,1);assert.equal(report.writes[0].content,input.first_content);
  assert.equal(await s.page.locator('#issue_title').inputValue(),input.second_title);report.checks.push('first saved, second title preserved, missing body has zero writes');
  await new Promise(done=>setTimeout(done,400));await panel.click('#takeover');await wait('HUMAN_ACTIVE');await s.page.locator('textarea[name=content]').fill('Human criteria from Edge side panel.');
  await s.page.screenshot({path:join(directory,'original-page.png')});const screenshot=await panel.send('Page.captureScreenshot',{format:'png'});await writeFile(join(directory,'native-sidepanel.png'),Buffer.from(screenshot.data,'base64'));
  if(mode==='manual'){await s.page.locator('#new-issue button.primary').click();await s.page.waitForURL(/\/issues\/\d+$/);const deadline=Date.now()+10000;while(!await panel.evaluate("chrome.runtime.sendMessage({type:'snapshot'}).then(r=>r.data.state.events.some(e=>e.type==='write.observed'&&e.node==='second'))")){if(Date.now()>deadline)throw Error('HUMAN_WRITE_STATE_TIMEOUT');await new Promise(done=>setTimeout(done,50));}}
  await panel.click('#back');const final=await wait('COMPLETED');await Promise.all(observed);assert.equal(report.writes.length,2);assert.equal(final.nodes.filter(n=>n.status==='completed').length,4);
  report.final_state=final.state;report.outputs=final.outputs;report.checks.push('native original-page submit, official HTML readback, exactly two issues');
  await new Promise(done=>setTimeout(done,400));await panel.click('#disconnect');await new Promise(done=>setTimeout(done,400));assert.equal(await s.page.locator('#__runtime_input_cover').isVisible(),false);report.checks.push('finished session releases page input');report.status='passed';
 }catch(e){report.error=e.message;if(s)report.state=await(await fetch(s.bridge.runtime.origin+'/api/state')).json().catch(()=>null);}
 finally{await Promise.all(observed);await writeFile(join(out,mode+'.json'),JSON.stringify(report,null,2)+'\n');results.push({mode,status:report.status,creates:report.writes.length,error:report.error});console.log(JSON.stringify(results.at(-1)));await panel?.close();await s?.close();}
}
await writeFile(join(out,'summary.json'),JSON.stringify({runtime_llm:false,total_creates:results.reduce((n,r)=>n+r.creates,0),results},null,2)+'\n');if(results.some(r=>r.status!=='passed'))process.exitCode=1;
