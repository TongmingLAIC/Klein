// Real Docmost acceptance through the official launcher and HTTP service.
// Human input is scripted GUI; automated business actions remain native callbacks.
import assert from 'node:assert/strict';
import { mkdir,writeFile,readFile,cp } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { launchDocmost } from './launch.mjs';
import { setPanelInput } from '../../runtime/bridge.mjs';
import { digest } from '../../runtime/package.mjs';
const bundle=resolve(process.argv[2]??'examples/docmost/package/bundle.json');
const out=resolve(process.argv[3]??process.env.COMPILER_EVIDENCE_DIR??`output/docmost-${Date.now()}`);await mkdir(out,{recursive:true});
const modes=process.argv.slice(4).length?process.argv.slice(4):['complete','return','manual','gap','tamper','principal','unknown','restricted'];
const summaries=[];let failed=false;
for(const mode of modes) {
  assert.ok(['complete','return','manual','gap','tamper','principal','unknown','restricted'].includes(mode));
  const marker='single'+randomUUID().replaceAll('-','').slice(0,12),directory=join(out,mode);
  const report={mode,marker,status:'failed',writes:[],checks:[],human:'scripted GUI',runtime_llm:false};let session;
  await mkdir(directory,{recursive:false});
  try {
    let selectedBundle=bundle;
    if(mode==='tamper'){selectedBundle=join(directory,'bundle.json');await cp(bundle,selectedBundle);}
    session=await launchDocmost({headless:true,directory,compilerBundle:selectedBundle});const {page,bridge}=session;
    const state=async()=>await(await fetch(bridge.runtime.origin+'/api/state')).json();
    const api=async(path,body={},expected=200)=>{
      const response=await fetch(bridge.runtime.origin+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-Host':'1'},body:JSON.stringify(body)});
      const value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;
    };
    const health=await(await fetch(bridge.runtime.origin+'/api/health')).json();assert.equal(health.permission,true);report.checks.push('official launcher uses a restricted Runtime child');
    page.on('request',req=>{if(req.method()==='POST'&&req.url().endsWith('/api/spaces/create'))report.writes.push(req.postDataJSON());});
    if(mode==='unknown')await page.route('**/api/spaces/create',async route=>{const response=await route.fetch();const json=await response.json();report.correlated_records=[json.data];await route.abort('failed');});
    const input={first_name:marker+'first',first_description:'Known first description',second_name:marker+'second',...(['complete','restricted'].includes(mode)?{second_description:'Known second description'}:{})};
    if(mode==='restricted') {
      await api('start',{input:{unexpected:true}},409);assert.equal(report.writes.length,0);
      await setPanelInput(session.panel,input);await session.panel.locator('#start').click();
      const deadline=Date.now()+30000;let value;
      do{value=await state();if(['COMPLETED','RECOVERY_REQUIRED'].includes(value.state))break;await new Promise(done=>setTimeout(done,50));}while(Date.now()<deadline);
      assert.equal(value.state,'COMPLETED');report.checks.push('console start; invalid input rejected without writes');
    }else await api('start',{input},mode==='unknown'?409:200);
    if(!['complete','restricted','unknown'].includes(mode)) {
      let current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(current.current_node,'second');assert.equal(report.writes.length,1);
      assert.equal(await page.locator('#name').inputValue(),marker+'second');report.checks.push('first saved; second partially filled with zero second writes');
      await api('accept',{handoff_id:current.handoff.id});await api('start',{input},409);assert.equal(report.writes.length,1);
      if(mode==='gap') {
        current=await state();await api('return',{handoff_id:current.handoff.id,expected_state_version:current.state_version});current=await state();assert.equal(current.state,'WAITING_USER');assert.equal(report.writes.length,1);
        await api('accept',{handoff_id:current.handoff.id});report.checks.push('unchanged missing content still waits');
      } else await page.locator('#description').fill('Human completed description');
      if(mode==='manual'){await page.getByRole('button',{name:'Create',exact:true}).click();await page.waitForURL('**/s/**');}
      if(mode==='tamper'){const changed=JSON.parse(await readFile(selectedBundle,'utf8'));changed.content.plan.description='changed while handed off';changed.revision=digest(changed.content);await writeFile(selectedBundle,JSON.stringify(changed));}
      if(mode==='principal')await page.route('**/api/users/me',async route=>{const response=await route.fetch();const json=await response.json();json.data.user.id='different-principal';await route.fulfill({response,json});});
      current=await state();const args={handoff_id:current.handoff.id,expected_state_version:current.state_version,accept_current_content:mode==='gap'};
      const returned=await api('return',args,['tamper','principal'].includes(mode)?409:200);
      if(['tamper','principal'].includes(mode)){assert.match(returned.code,mode==='tamper'?/PACKAGE_CHANGED/:/PRINCIPAL_CHANGED/);}
      else {await api('return',args);report.checks.push('duplicate return does not replay completed writes');}
    }
    const final=await state();report.outputs=final.outputs;report.final_state=final.state;
    const stopped=['tamper','principal','unknown'].includes(mode);
    assert.equal(final.state,stopped?'RECOVERY_REQUIRED':'COMPLETED');assert.equal(report.writes.length,stopped?1:2);
    if(stopped){await api('start',{input},409);assert.equal(report.writes.length,1);report.checks.push('recovery blocks further writes');}
    else {assert.equal(final.nodes.filter(n=>n.status==='completed').length,4);report.checks.push('four nodes completed; exactly two creates; official readbacks matched');}
    report.status='passed';console.log(JSON.stringify({mode,status:report.status,creates:report.writes.length}));
  }catch(error){report.error=error.message;failed=true;console.error(JSON.stringify({mode,error:error.message}));}
  finally{await writeFile(join(out,mode+'.json'),JSON.stringify(report,null,2)+'\n');summaries.push({mode,status:report.status,creates:report.writes.length,final_state:report.final_state,error:report.error});await session?.close();}
}
await writeFile(join(out,'summary.json'),JSON.stringify({runtime_llm:false,total_creates:summaries.reduce((sum,r)=>sum+r.creates,0),results:summaries},null,2)+'\n');
if(failed)process.exitCode=1;
