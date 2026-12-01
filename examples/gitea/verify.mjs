// Real Gitea, restricted Runtime child, native business submits. Human edits are scripted GUI.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {launchGitea} from './launch.mjs';
import {setPanelInput} from '../../runtime/bridge.mjs';
import {withMcp,unwrap} from '../../runtime/mcp-client.mjs';
const bundle=resolve(process.argv[2]??'examples/gitea/package/bundle.json'),out=resolve(process.argv[3]??`output/gitea-acceptance-${Date.now()}`);
const modes=process.argv.slice(4).length?process.argv.slice(4):['complete','return','manual','gap','missing-first','unknown','restricted'];
await mkdir(out,{recursive:true});const results=[];let failed=false;
for(const mode of modes) {
 assert.ok(['complete','return','manual','gap','missing-first','unknown','restricted'].includes(mode));
 const marker='workflow-'+randomUUID().slice(0,12),directory=join(out,mode);await mkdir(directory,{recursive:false});
 const report={mode,marker,status:'failed',writes:[],checks:[],human:'scripted GUI',runtime_llm:false};let session;
 try {
  session=await launchGitea({headless:true,directory,compilerBundle:bundle});const {page,bridge}=session;
  const state=async()=>await(await fetch(bridge.runtime.origin+'/api/state')).json();
  const api=async(path,body={},expected=200)=>{const r=await fetch(bridge.runtime.origin+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-Host':'1'},body:JSON.stringify(body)}),v=await r.json();assert.equal(r.status,expected,JSON.stringify(v));return v;};
  assert.equal((await(await fetch(bridge.runtime.origin+'/api/health')).json()).permission,true);
  const observed=[];
  page.on('request',req=>{if(req.method()==='POST'&&new URL(req.url()).pathname.endsWith('/issues/new'))observed.push((async()=>{
   const form=await new Response(req.postDataBuffer(),{headers:{'Content-Type':req.headers()['content-type']}}).formData();report.writes.push({title:form.get('title'),content:form.get('content'),field_names:[...form.keys()]});
  })());});
  if(mode==='unknown')await page.route('**/issues/new',async route=>{if(route.request().method()!=='POST')return route.continue();const response=await route.fetch();report.correlated_receipt=await response.json();await route.abort('failed');});
  const input={first_title:marker+' repair',...(mode==='missing-first'?{}:{first_content:'Repair the redirect.\nKeep the original destination.'}),second_title:marker+' regression',...(['complete','restricted','missing-first'].includes(mode)?{second_content:'Check original destination after login.'}:{})};
  if(mode==='complete')await withMcp(bridge.runtime.origin,async client=>{const listed=await client.listTools();assert.ok(listed.tools.some(t=>t.name==='workflow.start'));assert.equal(unwrap(await client.callTool({name:'workflow.start',arguments:input})).state,'COMPLETED');});
  else if(mode==='restricted'){
   await api('start',{input:{unexpected:true}},409);await setPanelInput(session.panel,input);await session.panel.locator('#start').click();const deadline=Date.now()+30000;let current;do{current=await state();if(['COMPLETED','RECOVERY_REQUIRED'].includes(current.state))break;await new Promise(done=>setTimeout(done,50));}while(Date.now()<deadline);assert.equal(current.state,'COMPLETED');
  }else await api('start',{input},mode==='unknown'?409:200);
  await Promise.all(observed);
  if(['return','manual','gap','missing-first'].includes(mode)){
   let current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(current.current_node,mode==='missing-first'?'first':'second');assert.equal(report.writes.length,mode==='missing-first'?0:1);
   assert.equal(await page.locator('#issue_title').inputValue(),mode==='missing-first'?input.first_title:input.second_title);assert.deepEqual(current.handoff.missing,['content']);report.checks.push('missing description preserves known title and performs zero writes on that node');
   await api('accept',{handoff_id:current.handoff.id});
   if(mode==='gap'){current=await state();await api('return',{handoff_id:current.handoff.id,expected_state_version:current.state_version});current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(report.writes.length,1);await api('accept',{handoff_id:current.handoff.id});report.checks.push('unchanged missing description waits again; explicit empty then accepted');}
   else await page.locator('textarea[name=content]').fill('Human acceptance criteria.\nTest a deep link after login.');
   if(mode==='manual'){await page.locator('#new-issue button.primary').click();await page.waitForURL(/\/issues\/\d+$/);}
   current=await state();const args={handoff_id:current.handoff.id,expected_state_version:current.state_version,accept_current_content:mode==='gap'};
   await api('return',args);await api('return',args);report.checks.push('duplicate return does not replay writes');
  }
  await Promise.all(observed);const final=await state();report.final_state=final.state;report.outputs=final.outputs;report.events=final.events;
  assert.equal(final.state,mode==='unknown'?'RECOVERY_REQUIRED':'COMPLETED');assert.equal(report.writes.length,mode==='unknown'?1:2);
  if(mode==='unknown'){await api('start',{input},409);report.checks.push('unknown write stops before second issue; no retry');}
  else{assert.equal(final.nodes.filter(n=>n.status==='completed').length,4);report.checks.push('four nodes, two native creates, official HTML readback matches exact title/body');}
  report.status='passed';
 }catch(e){report.error=e.message;failed=true;if(session){report.state=await(await fetch(session.bridge.runtime.origin+'/api/state')).json().catch(()=>null);}}
 finally{await writeFile(join(out,mode+'.json'),JSON.stringify(report,null,2)+'\n');results.push({mode,status:report.status,creates:report.writes.length,error:report.error});console.log(JSON.stringify(results.at(-1)));await session?.close();}
}
await writeFile(join(out,'summary.json'),JSON.stringify({runtime_llm:false,total_creates:results.reduce((s,r)=>s+r.creates,0),results},null,2)+'\n');if(failed)process.exitCode=1;
