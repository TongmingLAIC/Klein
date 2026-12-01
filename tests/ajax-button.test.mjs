import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {GraphRuntime} from '../runtime/engine.mjs';
import {digest} from '../runtime/package.mjs';
import {validateBindings} from '../runtime/contract.mjs';
import {collectGraphPage,validateGraphProposal,responseShape} from '../adaptation/run.mjs';
// Mirrors the scripted-submit pattern: a form that never submits natively and
// a type=button trigger outside it whose original click handler issues XHR JSON.
const catalog={tools:[
 {name:'me',effect:'read',request:{method:'GET',path:'/me',response:{format:'json',fields:{user:{pointer:'/user'}}}}},
 {name:'create',request:{method:'POST',path:'/storage',body:{label:{arg:'label'},qty:{arg:'qty'}},response:{format:'json',fields:{result:{pointer:'/result'}}}}},
 {name:'list',effect:'read',request:{method:'GET',path:'/storages',response:{format:'json',fields:{items:{pointer:'/items'}}}}}]};
const plan={schema:'mcp.workflow/2',id:'fixture.ajax',input_schema:{type:'object',properties:{label:{type:'string'},qty:{type:'string'}},required:['label']},
 nodes:[{id:'storage',type:'form',tool:'create',fields:{label:{schema:{type:'string'},intent:'required'},qty:{schema:{type:'string'},intent:'confirm'}},
  input:{label:{from:'input',path:'/label'},qty:{from:'input',path:'/qty'}},arguments:{label:{from:'fields',path:'/label'},qty:{from:'fields',path:'/qty'}},
  verify:{tool:'list',arguments:{},pointer:'/items/0',equals:{label:'/label',qty:'/qty'}},output:''}]};
const binding={page:{path:'/new'},driver:'ajax-button',form:'#storage_form',submitter:'#add_modal_submit',
 fields:{label:{selector:'#storage_label',codec:'string'},qty:{selector:'#storage_qty',codec:'string'}},navigation:'none'};
async function setup() {
 const records=[];
 const server=http.createServer(async(req,res)=>{
  if(req.url==='/me'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({user:'u1'}));}
  if(req.url==='/new'){res.setHeader('Content-Type','text/html');return res.end(`<!doctype html><form id="storage_form">
    <input id="storage_label"><input id="storage_qty"></form>
    <button type="button" id="add_modal_submit">提交</button><script>
    document.querySelector('#add_modal_submit').addEventListener('click',function(){
      const data={label:document.querySelector('#storage_label').value,qty:document.querySelector('#storage_qty').value};
      const x=new XMLHttpRequest();x.open('POST','/storage');x.setRequestHeader('Content-Type','application/json');x.send(JSON.stringify(data));
    });</script>`);}
  if(req.url==='/storages'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({items:records.slice(-1)}));}
  if(req.method==='POST'&&req.url==='/storage'){const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());records.push(body);
   res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({result:'success'}));}
  res.statusCode=404;res.end('not found');
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin=`http://127.0.0.1:${server.address().port}`;
 const browser=await chromium.launch({headless:true}),page=await browser.newPage();await page.goto(origin+'/new');
 await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/ajax-'));
 const bindings={schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/user']},nodes:{storage:binding}},content={plan,catalog,bindings};
 const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page,evidenceDir:dir,operationTimeout:2000});await runtime.attach();
 return {runtime,page,records,bindings,async close(){await runtime.close();await browser.close();server.closeAllConnections();await new Promise(done=>server.close(done));}};
}
test('ajax-button fills fields and clicks the original trigger with complete input',{timeout:30000},async()=>{
 const s=await setup();try{
  await s.runtime.start({label:'bolt',qty:'5'});assert.equal(s.runtime.state,'COMPLETED');
  assert.equal(s.records.length,1);assert.deepEqual(s.records[0],{label:'bolt',qty:'5'});
  assert.deepEqual(s.runtime.results.storage,{label:'bolt',qty:'5'});
 }finally{await s.close()}
});
test('missing field waits with zero writes; handback auto-clicks once and verifies',{timeout:30000},async()=>{
 const s=await setup();try{
  await s.runtime.start({label:'bolt'});assert.equal(s.runtime.state,'WAITING_USER');assert.deepEqual(s.runtime.handoff.missing,['qty']);assert.equal(s.records.length,0);
  await s.runtime.accept();await s.page.locator('#storage_qty').fill('7');
  await s.runtime.handBack(s.runtime.handoff.id,s.runtime.version);
  assert.equal(s.runtime.state,'COMPLETED');assert.equal(s.records.length,1);assert.deepEqual(s.records[0],{label:'bolt',qty:'7'});
 }finally{await s.close()}
});
test('human trigger click reconciles readback without a repeated write',{timeout:30000},async()=>{
 const s=await setup();try{
  await s.runtime.start({label:'bolt'});await s.runtime.accept();
  await s.page.locator('#storage_qty').fill('9');await s.page.locator('#add_modal_submit').click();
  await s.runtime.handBack(s.runtime.handoff.id,s.runtime.version);
  assert.equal(s.runtime.state,'COMPLETED');assert.equal(s.records.length,1);assert.deepEqual(s.records[0],{label:'bolt',qty:'9'});
 }finally{await s.close()}
});
test('duplicate human clicks stop in recovery instead of guessing',{timeout:30000},async()=>{
 const s=await setup();try{
  await s.runtime.start({label:'bolt'});await s.runtime.accept();
  await s.page.locator('#storage_qty').fill('9');await s.page.locator('#add_modal_submit').click();await s.page.locator('#add_modal_submit').click();
  await assert.rejects(s.runtime.handBack(s.runtime.handoff.id,s.runtime.version),/MULTIPLE_WRITES/);
  assert.equal(s.runtime.state,'RECOVERY_REQUIRED');assert.equal(s.records.length,2);
 }finally{await s.close()}
});
test('trigger evidence is collected and adaptation refuses fabricated or absent triggers',async()=>{
 const s=await setup();try{
  const item=await collectGraphPage(s.page,'storage',{triggers:['#add_modal_submit']});
  assert.deepEqual(item.triggers,['#add_modal_submit']);
  assert.equal(item.forms.find(f=>f.selector==='#storage_form').fields.length,2);
  const source={id:'source',kind:'source',text:'fixture source'};source.sha256=digest(source.text);
  const network=(id,tool,request,shape)=>({id,kind:'network',tool,method:request.method,path_template:request.path,response_shape:shape});
  const build=page=>({schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items:[page,source,
   network('identity','me',catalog.tools[0].request,{user:'string'}),network('list','list',catalog.tools[2].request,responseShape({items:[{label:'a',qty:'1'}]}))]});
  const proposal=(evidence,bindings=structuredClone(s.bindings))=>({bindings,evidence_refs:{identity:['identity'],storage:[evidence.items[0].id,'source','list']}});
  validateGraphProposal(proposal(build(item)),plan,catalog,build(item));
  const bare=build(await collectGraphPage(s.page,'storage'));
  assert.throws(()=>validateGraphProposal(proposal(bare),plan,catalog,bare),/TRIGGER_EVIDENCE_REQUIRED/);
  const invented=structuredClone(s.bindings);invented.nodes.storage.submitter='#invented';
  assert.throws(()=>validateGraphProposal(proposal(build(item),invented),plan,catalog,build(item)),/TRIGGER_EVIDENCE_REQUIRED/);
  const broken=structuredClone(s.bindings);delete broken.nodes.storage.submitter;
  assert.throws(()=>validateBindings(plan,catalog,broken),/SUBMITTER_REQUIRED/);
 }finally{await s.close()}
});
// A page whose form sits behind an ordered entrance chain (panel, then modal).
test('ordered page.open entrance list reaches forms behind multiple navigation clicks',{timeout:30000},async()=>{
 const records=[];
 const server=http.createServer(async(req,res)=>{
  if(req.url==='/me'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({user:'u1'}));}
  if(req.url==='/deep'){res.setHeader('Content-Type','text/html');return res.end(`<!doctype html><div id="panel" style="display:none">
    <form id="storage_form"><input id="storage_label"><input id="storage_qty"></form>
    <button type="button" id="add_modal_submit">提交</button></div>
    <button type="button" id="open_panel">panel</button>
    <button type="button" id="open_modal" style="display:none">modal</button><script>
    document.querySelector('#open_panel').addEventListener('click',function(){
      document.querySelector('#panel').style.display='';document.querySelector('#open_modal').style.display='';});
    document.querySelector('#open_modal').addEventListener('click',function(){
      document.querySelector('#storage_form').style.visibility='visible';});
    document.querySelector('#storage_form').style.visibility='hidden';
    document.querySelector('#add_modal_submit').addEventListener('click',function(){
      const data={label:document.querySelector('#storage_label').value,qty:document.querySelector('#storage_qty').value};
      const x=new XMLHttpRequest();x.open('POST','/storage');x.setRequestHeader('Content-Type','application/json');x.send(JSON.stringify(data));});</script>`);}
  if(req.url==='/storages'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({items:records.slice(-1)}));}
  if(req.method==='POST'&&req.url==='/storage'){const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());records.push(body);
   res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({result:'success'}));}
  res.statusCode=404;res.end('not found');
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin=`http://127.0.0.1:${server.address().port}`;
 const browser=await chromium.launch({headless:true}),page=await browser.newPage();await page.goto(origin+'/deep');
 const deepBindings={schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/user']},nodes:{storage:{...structuredClone(binding),page:{path:'/deep',open:['#open_panel','#open_modal']}}}};
 const content={plan,catalog,bindings:deepBindings};
 await mkdir('output',{recursive:true});
 const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page,evidenceDir:await mkdtemp(resolve('output/ajax-deep-')),operationTimeout:3000});await runtime.attach();
 try{
  validateBindings(plan,catalog,deepBindings);
  await runtime.start({label:'nut',qty:'3'});assert.equal(runtime.state,'COMPLETED');
  assert.equal(records.length,1);assert.deepEqual(records[0],{label:'nut',qty:'3'});
  const item=await collectGraphPage(page,'storage',{entrances:['#open_panel','#open_modal'],triggers:['#add_modal_submit']});
  assert.deepEqual(item.entrances,['#open_panel','#open_modal']);
  const source={id:'source',kind:'source',text:'fixture source'};source.sha256=digest(source.text);
  const network=(id,tool,request,shape)=>({id,kind:'network',tool,method:request.method,path_template:request.path,response_shape:shape});
  const evidence={schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items:[item,source,
   network('identity','me',catalog.tools[0].request,{user:'string'}),network('list','list',catalog.tools[2].request,responseShape({items:[{label:'a',qty:'1'}]}))]};
  const ok=structuredClone(deepBindings);
  validateGraphProposal({bindings:ok,evidence_refs:{identity:['identity'],storage:['page-storage','source','list']}},plan,catalog,evidence);
  const unobserved=structuredClone(deepBindings);unobserved.nodes.storage.page.open=['#open_panel','#not_observed'];
  assert.throws(()=>validateGraphProposal({bindings:unobserved,evidence_refs:{identity:['identity'],storage:['page-storage','source','list']}},plan,catalog,evidence),/ENTRANCE_EVIDENCE_REQUIRED/);
  const invalid=structuredClone(deepBindings);invalid.nodes.storage.page.open=[null];
  assert.throws(()=>validateBindings(plan,catalog,invalid),/PAGE_OPEN_SELECTOR/);
 }finally{await runtime.close();await browser.close();server.closeAllConnections();await new Promise(done=>server.close(done));}
});
