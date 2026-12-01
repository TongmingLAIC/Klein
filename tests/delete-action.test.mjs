import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {GraphRuntime} from '../runtime/engine.mjs';
import {digest} from '../runtime/package.mjs';
import {validateGraph,validateBindings} from '../runtime/contract.mjs';
import {collectGraphPage,validateGraphProposal,responseShape} from '../adaptation/run.mjs';
// Fieldless action write: the original page has no <form> at all — a button
// opens a confirm dialog whose trigger element performs the write through a
// GET navigation (mirrors layer.confirm-style confirm dialogs). The graph
// node declares no fields; verification is absence of the
// located row in the official scan surface.
const scan={row:'tr.rowDetail',page:'p',pages:{pattern:'totalPages:\\s*"([0-9]+)"',type:'integer'},
  criteria:[{arg:'itemId',cell:'td:nth-child(1)',equals:true},{arg:'name',cell:'td:nth-child(2)',equals:true}],
  fields:{itemId:{attribute:'rel',type:'integer'},name:{cell:'td:nth-child(2)'}}};
const catalog={tools:[
  {name:'me',effect:'read',request:{method:'GET',path:'/me'}},
  {name:'locate',effect:'read',request:{method:'GET',path:'/items',response:{format:'html',scan}}},
  {name:'delete',effect:'write',description:'Delete one item through the original page confirm dialog GET navigation; reviewed against the fixture controller.',request:{method:'GET',path:'/api/delete/{id}'}}]};
const plan={schema:'mcp.workflow/2',id:'fixture.delete',
  description:'Locate one item in the paginated list, then delete it through the original page confirm dialog and verify it is gone.',
  input_schema:{type:'object',additionalProperties:false,
    properties:{itemId:{type:'integer',minimum:1},name:{type:'string',minLength:1}},
    allOf:[{anyOf:[{required:['itemId']},{required:['name']}]}]},
  nodes:[
    {id:'locate',type:'read',tool:'locate',
      arguments:{itemId:{from:'input',path:'/itemId'},name:{from:'input',path:'/name'}},output:''},
    {id:'delete',type:'form',tool:'delete',depends_on:['locate'],fields:{},input:{},
      arguments:{id:{from:'locate',path:'/itemId'}},
      verify:{tool:'locate',arguments:{itemId:{from:'locate',path:'/itemId'},name:{from:'locate',path:'/name'}},absent:true,pointer:'',equals:{}},output:''}]};
const bindings={schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/id']},nodes:{
  locate:{page:{path:'/items'}},
  delete:{page:{path:'/records/{id}',open:['#delBtn']},driver:'ajax-button',form:'#confirm_dialog',fields:{},submitter:'.confirm-yes',navigation:'document'}}};
async function setup({paceDetail=false,noDelete=false}={}) {
  const state={items:Array.from({length:14},(_,i)=>({id:i+1,name:'Item '+(i+1)}))};
  const listReads=[],deleteReads=[];
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname==='/me'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({id:7}));}
    if(url.pathname==='/items'){
      // Only explicit ?p=N fetches count as scan reads; the post-delete
      // document navigation lands on /items without a page parameter.
      if(url.searchParams.has('p'))listReads.push(url.searchParams.get('p'));
      const rows=state.items,per=10,total=Math.max(1,Math.ceil(rows.length/per));
      const number=Math.min(Math.max(1,Number(url.searchParams.get('p')??1)||1),total);
      res.setHeader('Content-Type','text/html');
      return res.end(`<html><body><table><tbody>${rows.slice((number-1)*per,number*per).map(r=>`<tr class="rowDetail" rel="${r.id}"><td>&nbsp; ${r.id}</td><td>${r.name}</td></tr>`).join('')}</tbody></table><script>$('#pagination-demo').twbsPagination({totalPages: "${total}"});</script></body></html>`);
    }
    const detail=url.pathname.match(/^\/records\/(\d+)$/);
    if(detail&&req.method==='GET'){
      if(paceDetail)await new Promise(done=>setTimeout(done,1200));
      res.setHeader('Content-Type','text/html');
      return res.end(`<!doctype html><html><body><h1 id="title">Item ${detail[1]}</h1>
      <button type="button" id="delBtn">删除</button>
      <div id="confirm_dialog" hidden><a class="confirm-yes" href="javascript:;">确定</a><a class="confirm-no" href="javascript:;">取消</a></div>
      <script>
        const dialog=document.getElementById('confirm_dialog');
        document.getElementById('delBtn').addEventListener('click',function(){setTimeout(()=>{dialog.hidden=false;},30);});
        dialog.querySelector('.confirm-yes').addEventListener('click',function(){window.location.href='/api/delete/${detail[1]}';});
        dialog.querySelector('.confirm-no').addEventListener('click',function(){dialog.remove();});
      </script></body></html>`);
    }
    const del=url.pathname.match(/^\/api\/delete\/(\d+)$/);
    if(del&&req.method==='GET'){
      deleteReads.push(Number(del[1]));
      if(!noDelete)state.items=state.items.filter(r=>r.id!==Number(del[1]));
      res.writeHead(302,{Location:'/items'});return res.end();
    }
    res.statusCode=404;res.end('not found');
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({headless:true}),page=await browser.newPage();await page.goto(origin+'/items');
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/delete-action-'));
  const content={plan,catalog,bindings};
  const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page,evidenceDir:dir,operationTimeout:4000});await runtime.attach();
  return {runtime,page,browser,origin,state,listReads,deleteReads,async close(){await runtime.close();await browser.close();server.closeAllConnections();await new Promise(done=>server.close(done));}};
}
test('fieldless GET-navigation delete clicks the original confirm trigger and verifies absence',{timeout:30000},async()=>{
  const s=await setup();try{
    await s.runtime.start({name:'Item 12'});assert.equal(s.runtime.state,'COMPLETED');
    // The write happened exactly once, as the page's own confirm-click navigation.
    assert.deepEqual(s.deleteReads,[12]);
    assert.equal(s.state.items.find(r=>r.id===12),undefined,'the row must be gone');
    assert.deepEqual(s.runtime.results.locate,{itemId:12,name:'Item 12'});
    assert.deepEqual(s.runtime.results.delete,{redirect:'/items'},'redirect URL receipt');
    // Item 12 lives on page 2: both the locating scan and the absence
    // verification walked every page the list declared.
    assert.deepEqual(s.listReads,['1','2','1','2']);
  }finally{await s.close()}
});
test('requested takeover stops with the dialog prepared; the human confirm click is verified once',{timeout:30000},async()=>{
  const s=await setup({paceDetail:true});try{
    const started=s.runtime.start({name:'Item 12'});
    await new Promise(done=>setTimeout(done,300));
    s.runtime.requestTakeover();
    const state=await started;
    assert.equal(state.state,'WAITING_USER');assert.equal(state.handoff.reason,'requested');
    assert.equal(s.deleteReads.length,0,'takeover must stop before the write');
    // The runtime prepared the page to the last step before the write: the
    // confirm dialog is open, exactly what a human needs to finish.
    assert.ok(await s.page.locator('#confirm_dialog').isVisible());
    await s.runtime.accept();
    await s.page.locator('.confirm-yes').click();
    await s.runtime.handBack(s.runtime.handoff.id,s.runtime.version);
    assert.equal(s.runtime.state,'COMPLETED');
    assert.deepEqual(s.deleteReads,[12]);assert.equal(s.state.items.find(r=>r.id===12),undefined);
  }finally{await s.close()}
});
test('a human cancelling the confirm dialog stops for review instead of re-triggering the delete',{timeout:30000},async()=>{
  const s=await setup({paceDetail:true});try{
    const started=s.runtime.start({name:'Item 12'});
    await new Promise(done=>setTimeout(done,300));
    s.runtime.requestTakeover();
    const state=await started;
    await s.runtime.accept();
    await s.page.locator('.confirm-no').click();
    await assert.rejects(s.runtime.handBack(state.handoff.id,s.runtime.version),/SELECTOR_NOT_UNIQUE/);
    assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
    assert.equal(s.deleteReads.length,0,'no write may happen after the human dismissed the dialog');
    assert.ok(s.state.items.find(r=>r.id===12),'the row must still exist');
  }finally{await s.close()}
});
test('a write that does not remove the row fails absence verification loudly',{timeout:30000},async()=>{
  const s=await setup({noDelete:true});try{
    await assert.rejects(s.runtime.start({name:'Item 12'}),/READBACK_STILL_PRESENT/);
    assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
    assert.deepEqual(s.deleteReads,[12],'the write reached the server — the failure is the readback');
    await assert.rejects(s.runtime.start({name:'Item 12'}),/RUN_ALREADY_STARTED/);
  }finally{await s.close()}
});
test('locating a missing row stops with zero writes',{timeout:30000},async()=>{
  const s=await setup();try{
    await assert.rejects(s.runtime.start({name:'No Such Item'}),/SCAN_MATCH_NOT_FOUND/);
    assert.equal(s.runtime.state,'RECOVERY_REQUIRED');assert.deepEqual(s.deleteReads,[]);
  }finally{await s.close()}
});
test('contract rejects unmarked GET writes, write tools as reads, fieldless shapes and absent misuse',()=>{
  const fresh=()=>structuredClone({plan,catalog,bindings});
  const unmarked=fresh();unmarked.catalog.tools[2].effect=undefined;
  assert.throws(()=>validateGraph(unmarked.plan,unmarked.catalog),/FORM_REQUIRES_WRITE/);
  const asRead=fresh();asRead.plan.nodes[1]={id:'delete',type:'read',tool:'delete',arguments:{id:{from:'locate',path:'/itemId'}},output:''};
  assert.throws(()=>validateGraph(asRead.plan,asRead.catalog),/READ_EFFECT_UNPROVEN/);
  const bodied=fresh();bodied.catalog.tools[2].request.body={reason:{arg:'reason'}};
  assert.throws(()=>validateGraph(bodied.plan,bodied.catalog),/FIELDLESS_WRITE_ARGUMENTS/);
  const withInput=fresh();withInput.plan.nodes[1].input={reason:{from:'input',path:'/reason'}};
  assert.throws(()=>validateGraph(withInput.plan,withInput.catalog),/FIELDLESS_INPUT/);
  const noScan=fresh();noScan.plan.nodes[1].verify={tool:'me',arguments:{},absent:true,pointer:'',equals:{}};
  assert.throws(()=>validateGraph(noScan.plan,noScan.catalog),/VERIFY_ABSENT_SCAN_REQUIRED/);
  const withEquals=fresh();withEquals.plan.nodes[1].verify.absent=false;
  assert.throws(()=>validateGraph(withEquals.plan,withEquals.catalog),/VERIFY_ABSENT_RULE/);
  const noAbsent=fresh();delete noAbsent.plan.nodes[1].verify.absent;
  assert.throws(()=>validateGraph(noAbsent.plan,noAbsent.catalog),/VERIFICATION_REQUIRED/);
  const badDriver=fresh();badDriver.bindings.nodes.delete.driver='native-form';
  assert.throws(()=>validateBindings(badDriver.plan,badDriver.catalog,badDriver.bindings),/FIELDLESS_DRIVER/);
});
test('containers evidence backs the fieldless binding; invented containers are refused',async()=>{
  const s=await setup();try{
    // Evidence pages carry no runtime instrumentation: a fresh page in the
    // same browser, like a prepare script's discovery tab.
    const page=await s.browser.newPage();
    await page.goto(s.origin+'/items');
    const locatePage=await collectGraphPage(page,'locate');
    await page.goto(s.origin+'/records/12');
    await page.locator('#delBtn').click();
    await page.locator('#confirm_dialog').waitFor({state:'visible'});
    const deletePage=await collectGraphPage(page,'delete',{entrances:['#delBtn'],triggers:['.confirm-yes'],containers:['#confirm_dialog']});
    assert.deepEqual(deletePage.containers,['#confirm_dialog']);
    assert.deepEqual(deletePage.triggers,['.confirm-yes']);
    assert.deepEqual(deletePage.entrances,['#delBtn']);
    assert.equal(deletePage.forms.length,0,'the page has no form element at all');
    const source={id:'source-delete',kind:'source',text:'fixture source'};source.sha256=digest(source.text);
    const network=(id,tool,request,shape)=>({id,kind:'network',tool,method:request.method,path_template:request.path,response_shape:shape});
    const evidence={schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items:[locatePage,deletePage,source,
      network('net-me','me',catalog.tools[0].request,{id:'number'}),
      network('net-locate','locate',catalog.tools[1].request,responseShape({itemId:12,name:'Item 12'}))]};
    const evidence_refs={identity:['net-me'],locate:[locatePage.id,'source-delete','net-locate'],delete:[deletePage.id,'source-delete','net-locate']};
    assert.deepEqual(validateGraphProposal({bindings,evidence_refs},plan,catalog,evidence),bindings);
    const invented=structuredClone(bindings);invented.nodes.delete.form='#invented_dialog';
    assert.throws(()=>validateGraphProposal({bindings:invented,evidence_refs},plan,catalog,evidence),/CONTAINER_EVIDENCE_REQUIRED/);
    const noTrigger=structuredClone(bindings);noTrigger.nodes.delete.submitter='.invented-yes';
    assert.throws(()=>validateGraphProposal({bindings:noTrigger,evidence_refs},plan,catalog,evidence),/TRIGGER_EVIDENCE_REQUIRED/);
    // The container is only observable while the dialog is open: collecting
    // after the human cancels refuses the selector instead of guessing.
    await page.locator('.confirm-no').click();
    await page.locator('#confirm_dialog').waitFor({state:'detached'});
    await assert.rejects(collectGraphPage(page,'delete',{containers:['#confirm_dialog']}),/CONTAINER_NOT_UNIQUE/);
    await page.close();
  }finally{await s.close()}
});
