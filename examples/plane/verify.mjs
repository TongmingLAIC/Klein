import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {launchPlane} from './launch.mjs';
import {setPanelInput} from '../../runtime/bridge.mjs';
import {withMcp,unwrap} from '../../runtime/mcp-client.mjs';
const bundle=resolve(process.argv[2]??'examples/plane/package/bundle.json'),out=resolve(process.argv[3]??`output/plane-acceptance-${Date.now()}`);
const modes=process.argv.slice(4).length?process.argv.slice(4):['complete','return','manual','gap','early','unknown','panel'];
await mkdir(out,{recursive:true});const results=[];let failed=false;
for(const mode of modes){
 assert.ok(['complete','return','manual','gap','early','unknown','panel'].includes(mode));
 const marker='P'+randomUUID().replaceAll('-','').slice(0,8).toUpperCase(),directory=join(out,mode);await mkdir(directory,{recursive:false});
 const report={mode,marker,status:'failed',writes:[],extra_writes:[],checks:[],human:'scripted GUI',runtime_llm:false};let session;
 try {
  session=await launchPlane({headless:true,directory,compilerBundle:bundle});const {page,bridge}=session;
  const state=async()=>await(await fetch(bridge.runtime.origin+'/api/state')).json();
  const api=async(path,body={},expected=200)=>{const r=await fetch(bridge.runtime.origin+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-Host':'1'},body:JSON.stringify(body)}),v=await r.json();assert.equal(r.status,expected,JSON.stringify(v));return v;};
  assert.equal((await(await fetch(bridge.runtime.origin+'/api/health')).json()).permission,true);
  page.on('request',req=>{if(!['POST','PATCH','PUT','DELETE'].includes(req.method()))return;const path=new URL(req.url()).pathname;if(!path.startsWith('/api/workspaces/'))return;
   if(req.method()==='POST'&&(/\/projects\/$/.test(path)||/\/projects\/[^/]+\/cycles\/$/.test(path)))report.writes.push({path,body:req.postDataJSON()});else report.extra_writes.push({method:req.method(),path});});
  if(mode==='unknown')await page.route('**/api/workspaces/*/projects/',async route=>{if(route.request().method()!=='POST')return route.continue();const response=await route.fetch({timeout:60000});report.correlated_receipt=await response.json();await route.abort('failed');});
  const input={...(mode==='early'?{}:{project_name:marker+' Login recovery'}),project_identifier:marker,project_description:'Preserve the original destination after login.',cycle_name:marker+' First delivery',...(['complete','panel','early'].includes(mode)?{cycle_description:'Test sign-in and return to a deep link.'}:{})};
  if(mode==='complete')await withMcp(bridge.runtime.origin,async client=>{assert.ok((await client.listTools()).tools.some(t=>t.name==='workflow.start'));const result=await client.callTool({name:'workflow.start',arguments:input},undefined,{timeout:240000});assert.equal(unwrap(result).state,'COMPLETED');});
  else if(mode==='panel'){
   await api('start',{input:{unexpected:true}},409);await setPanelInput(session.panel,input);await session.panel.locator('#start').click();const deadline=Date.now()+240000;let current;do{current=await state();if(['COMPLETED','RECOVERY_REQUIRED'].includes(current.state))break;await new Promise(done=>setTimeout(done,100));}while(Date.now()<deadline);assert.equal(current.state,'COMPLETED');
  }else await api('start',{input},mode==='unknown'?409:200);
  if(['return','manual','gap','early'].includes(mode)){
   let current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(current.current_node,mode==='early'?'project':'cycle');assert.equal(report.writes.length,mode==='early'?0:1);
   if(mode!=='early'){assert.equal(await page.locator('form input[name=name]').inputValue(),input.cycle_name);assert.ok(page.url().includes(current.outputs.project.id));await page.screenshot({path:join(directory,'handoff.png')});}
   report.checks.push('completed parent preserved; known values filled; missing node has zero writes');await api('accept',{handoff_id:current.handoff.id});
   if(mode==='gap'){current=await state();await api('return',{handoff_id:current.handoff.id,expected_state_version:current.state_version});current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(report.writes.length,1);await api('accept',{handoff_id:current.handoff.id});report.checks.push('unchanged missing description waits; explicit empty accepted');}
   else if(mode==='early') {await page.locator('#name').fill(marker+' Login recovery');await page.locator('#identifier').fill(marker);}
   else await page.locator('form textarea[name=description]').fill('Human objective: verify the saved destination after login.');
   if(mode==='manual'){const response=page.waitForResponse(r=>r.request().method()==='POST'&&/\/cycles\/$/.test(new URL(r.url()).pathname),{timeout:60000});await page.locator('form button[type=submit]').click();assert.equal((await response).status(),201);}
   current=await state();const args={handoff_id:current.handoff.id,expected_state_version:current.state_version,accept_current_content:mode==='gap'};await api('return',args);await api('return',args);report.checks.push('duplicate return does not replay writes');
  }
  const final=await state();report.final_state=final.state;report.outputs=final.outputs;report.events=final.events;
  assert.equal(final.state,mode==='unknown'?'RECOVERY_REQUIRED':'COMPLETED');assert.equal(report.writes.length,mode==='unknown'?1:2);assert.equal(report.extra_writes.length,0,'no unplanned cover, favorite or feature mutations');
  if(mode==='unknown'){await api('start',{input},409);report.checks.push('unknown write stops and is not replayed');}
  else{assert.equal(final.outputs.cycle.project_id,final.outputs.project.id);assert.equal(final.nodes.filter(n=>n.status==='completed').length,4);report.checks.push('four nodes, exactly one project and one child cycle; official readback and parent relationship match');}
  report.status='passed';
 }catch(e){report.error=e.code??e.message;failed=true;if(session){report.state=await(await fetch(session.bridge.runtime.origin+'/api/state')).json().catch(()=>null);report.page_url=session.page.url();await session.page.screenshot({path:join(directory,'failure.png')}).catch(()=>{});}}
 finally{await writeFile(join(out,mode+'.json'),JSON.stringify(report,null,2)+'\n');results.push({mode,status:report.status,writes:report.writes.length,error:report.error});console.log(JSON.stringify(results.at(-1)));await session?.close();}
}
await writeFile(join(out,'summary.json'),JSON.stringify({runtime_llm:false,total_writes:results.reduce((n,r)=>n+r.writes,0),results},null,2)+'\n');if(failed)process.exitCode=1;
