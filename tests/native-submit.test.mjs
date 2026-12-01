import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {GraphRuntime} from '../runtime/engine.mjs';
import {digest} from '../runtime/package.mjs';
import {validateRequest,validateBindings} from '../runtime/contract.mjs';
import {collectGraphPage,collectNativeFormSource,validateGraphProposal,responseShape} from '../adaptation/run.mjs';

// A real native form (no page-side interception): urlencoded POST answered by a
// 30x redirect to a server-rendered HTML detail page, plus a session-style
// hidden field and a label-keyed select whose wire value differs from its label.
const catalog={tools:[
 {name:'me',effect:'read',request:{method:'GET',path:'/me',response:{format:'html',fields:{uid:{selector:'#me',attribute:'data-id',type:'integer'}}}}},
 {name:'create',request:{method:'POST',path:'/new',body:{content:{arg:'content'},kind:{arg:'kind'},hard:{arg:'hard'}},native_fields:{teacherId:{opaque:true},scope:{literal:'exam'}},response:{format:'json',fields:{id:{pointer:'/redirect',pattern:'^/record/([0-9]+)$',type:'integer'}}}}},
 {name:'read',effect:'read',request:{method:'GET',path:'/record/{id}',response:{format:'html',fields:{content:{selector:'th',pattern:'^[0-9]+\\. (.*)$'},kindLabel:{selector:'.kind',pattern:'^类型: (.*)$'},hardLabel:{selector:'.hard',pattern:'^难度: (.*)$'}}}}}
]};
const plan={schema:'mcp.workflow/2',id:'fixture.native-submit',input_schema:{type:'object',additionalProperties:false,properties:{content:{type:'string'},kind:{type:'string'},hard:{type:'string'}}},nodes:[
 {id:'question',type:'form',tool:'create',
  fields:{
   content:{schema:{type:'string',minLength:1},intent:'required'},
   kind:{schema:{type:'string',minLength:1},intent:'required'},
   hard:{schema:{type:'string',minLength:1},intent:'required'}},
  input:{content:{from:'input',path:'/content'},kind:{from:'input',path:'/kind'},hard:{from:'input',path:'/hard'}},
  arguments:{content:{from:'fields',path:'/content'},kind:{from:'fields',path:'/kind'},hard:{from:'fields',path:'/hard'}},
  verify:{tool:'read',arguments:{id:{from:'receipt',path:'/id'}},pointer:'',equals:{content:'/content',kind:'/kindLabel',hard:'/hardLabel'}},
  output:''}
]};
const bindingFor=({labelInput=false}={})=>({page:{path:'/new'},driver:'native-form',form:'#form',navigation:'document',fields:{
  content:labelInput?{selector:'input[name="content"]',codec:'string',by:'label'}:{selector:'input[name="content"]',codec:'string'},
  kind:{selector:'#kind',codec:'string',by:'label'},
  hard:{selector:'#hard',codec:'string'}
}});
const bindingsFor=(options={})=>({schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/uid']},nodes:{question:bindingFor(options)}});
async function setup({nativeScope='exam',nativeTeacher='7',redirect='record'}={}) {
 const records=[];
 const kindLabel={1:'单选题',2:'多选题'};
 const server=http.createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if(req.url==='/me')return res.end('<b id="me" data-id="7">User</b>');
  const shown=req.url.match(/^\/record\/([0-9]+)$/);
  if(shown){const r=records[Number(shown[1])-1];const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;');
   return res.end(`<table><tr><th>${shown[1]}. ${esc(r.content)}</th></tr><tr><td class="kind">类型: ${esc(kindLabel[r.kind]??'')}</td></tr><tr><td class="hard">难度: ${esc(r.hard)}</td></tr></table>`);}
  if(req.method==='POST'&&req.url==='/new'){
   const chunks=[];req.on('data',c=>chunks.push(c));
   return req.on('end',()=>{const record={};for(const [k,v] of new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries())record[k]=v;records.push(record);
    const location=redirect==='record'?`/record/${records.length}`:redirect==='login'?'/login':'http://127.0.0.1:1/elsewhere';
    res.writeHead(302,{Location:location});return res.end();});
  }
  res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
   <form id="form" method="post" action="/new">
    <input type="hidden" name="teacherId" value="${nativeTeacher}">
    <input type="hidden" name="scope" value="${nativeScope}">
    <input type="text" name="content">
    <select id="kind" name="kind"><option value=""></option><option value="1">单选题</option><option value="2">多选题</option></select>
    <select id="hard" name="hard"><option value=""></option><option value="★">★</option><option value="★★">★★</option></select>
   </form></body></html>`);
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin=`http://127.0.0.1:${server.address().port}`;
 const browser=await chromium.launch({headless:true}),page=await browser.newPage();await page.goto(origin+'/new');
 await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/native-'));
 const bindings=bindingsFor(),content={plan,catalog,bindings};
 const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page,evidenceDir:dir,operationTimeout:3000});await runtime.attach();
 return {runtime,page,records,bindings,origin,browser,async close(){await runtime.close();await browser.close();server.closeAllConnections();await new Promise(done=>server.close(done));}};
}
test('urlencoded native submit, hidden native fields and 302 redirect receipt verify through the official read',async()=>{
 const s=await setup();try{
  validateBindings(structuredClone(plan),catalog,structuredClone(s.bindings));
  await s.runtime.start({content:'题目 甲：2 + 2 = ?',kind:'单选题',hard:'★★'});
  assert.equal(s.runtime.state,'COMPLETED');
  assert.equal(s.records.length,1);
  assert.deepEqual(s.records[0],{teacherId:'7',scope:'exam',content:'题目 甲：2 + 2 = ?',kind:'1',hard:'★★'});
  assert.equal(s.runtime.results.question.content,'题目 甲：2 + 2 = ?');
  assert.equal(s.runtime.results.question.kindLabel,'单选题');
  await assert.rejects(s.runtime.start({content:'again',kind:'多选题',hard:'★'}),/RUN_ALREADY_STARTED/);
  assert.equal(s.records.length,1);
 }finally{await s.close()}
});
test('an unknown option label stops before any write',async()=>{
 const s=await setup();try{
  await assert.rejects(s.runtime.start({content:'题目',kind:'填空题',hard:'★'}),/OPTION_LABEL_NOT_FOUND/);
  assert.equal(s.records.length,0);assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
 }finally{await s.close()}
});
test('changed or empty native hidden values stop the urlencoded submit before the write',async()=>{
 for(const variant of [{nativeScope:'other'},{nativeTeacher:''}]) {
  const s=await setup(variant);try{
   await assert.rejects(s.runtime.start({content:'题目',kind:'单选题',hard:'★'}),/NATIVE_FIELD_CHANGED/);
   assert.equal(s.records.length,0);assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
  }finally{await s.close()}
 }
});
test('a redirect outside the declared receipt route stops after one recorded write',async()=>{
 const s=await setup({redirect:'login'});try{
  await assert.rejects(s.runtime.start({content:'题目',kind:'单选题',hard:'★'}),/RESPONSE_PATTERN_MISMATCH/);
  assert.equal(s.records.length,1);assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
  await assert.rejects(s.runtime.start({content:'题目',kind:'单选题',hard:'★'}),/RUN_ALREADY_STARTED/);
  assert.equal(s.records.length,1);
 }finally{await s.close()}
});
test('a cross-origin redirect is never accepted as a receipt',async()=>{
 const s=await setup({redirect:'cross'});try{
  // The redirect is refused as a receipt outcome, so the pending observation
  // surfaces as an unknown write: one recorded POST, recovery, no replay.
  await assert.rejects(s.runtime.start({content:'题目',kind:'单选题',hard:'★'}),/WRITE_OUTCOME_UNKNOWN|WRITE_REDIRECT_CROSS_ORIGIN/);
  assert.equal(s.records.length,1);assert.equal(s.runtime.state,'RECOVERY_REQUIRED');
  await assert.rejects(s.runtime.start({content:'题目',kind:'单选题',hard:'★'}),/RUN_ALREADY_STARTED/);
  assert.equal(s.records.length,1);
 }finally{await s.close()}
});
test('evidence collects select labels and adaptation refuses by-label bindings without select evidence',async()=>{
 const s=await setup();try{
  const item=await collectGraphPage(s.page,'question',{});
  const kind=item.forms[0].fields.find(f=>f.selector==='#kind');
  assert.equal(kind.tag,'select');assert.deepEqual(kind.options,['','单选题','多选题']);
  // The fixture form has no buttons inside it; a submitter outside the form
  // (where requestSubmit would throw) must be refused against button evidence.
  assert.deepEqual(item.forms[0].buttons,[]);
  const source={id:'source',kind:'source',text:'fixture source'};source.sha256=digest(source.text);
  const items=[item,source,{id:'identity',kind:'network',tool:'me',method:'GET',path_template:'/me',response_shape:{uid:'number'}},
   {id:'read',kind:'network',tool:'read',method:'GET',path_template:'/record/{id}',response_shape:responseShape({content:'x',kindLabel:'x',hardLabel:'x'})}];
  const evidence={schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items};
  const proposal={bindings:structuredClone(s.bindings),evidence_refs:{identity:['identity'],question:[item.id,'source','read']}};
  validateGraphProposal(proposal,plan,catalog,evidence);
  const outsideSubmitter=structuredClone(proposal);
  outsideSubmitter.bindings.nodes.question.submitter='#addBtn';
  assert.throws(()=>validateGraphProposal(outsideSubmitter,plan,catalog,evidence),/SUBMITTER_EVIDENCE_REQUIRED/);
  const projected=await collectNativeFormSource(s.page,'#form');
  assert.ok(projected.includes('<option>单选题</option>'));assert.ok(!projected.includes('teacherId'));
  proposal.bindings=bindingsFor({labelInput:true});
  assert.throws(()=>validateGraphProposal(proposal,plan,catalog,evidence),/LABEL_SELECT_EVIDENCE_MISSING/);
  const templated={...bindingsFor(),nodes:{question:{...bindingFor({labelInput:true}),page:{path:'/new/{content}'}}}};
  assert.throws(()=>validateBindings(plan,catalog,templated),/PAGE_TEMPLATE_LABEL_FIELD/);
 }finally{await s.close()}
});
test('contract keeps native fields off reads and label keying off non-native drivers',()=>{
 assert.throws(()=>validateRequest({method:'GET',path:'/x',native_fields:{a:{opaque:true}}}),/NATIVE_FIELDS_METHOD/);
 validateRequest({method:'POST',path:'/x',body:{a:{arg:'a'}},native_fields:{t:{opaque:true}}});
 const reactBindings={schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/uid']},nodes:{question:{page:{path:'/new'},driver:'controlled-react',form:'#form',fields:{content:{selector:'input[name="content"]',codec:'string',change:'value',by:'label'},kind:{selector:'#kind',codec:'string',by:'label'},hard:{selector:'#hard',codec:'string'}},navigation:'none'}}};
 assert.throws(()=>validateBindings(plan,catalog,reactBindings),/FIELD_LABEL_MODE/);
});
test('a field without an official read face must be declared partial; the wire value is still checked',async()=>{
 const s=await setup();try{
  await s.runtime.close();
  const partialPlan=structuredClone(plan);delete partialPlan.nodes[0].verify.equals.kind;partialPlan.nodes[0].verify.partial=['kind'];
  validateBindings(partialPlan,catalog,structuredClone(s.bindings));
  const overlap=structuredClone(partialPlan);overlap.nodes[0].verify.equals.kind='/kindLabel';
  assert.throws(()=>validateBindings(overlap,catalog,structuredClone(s.bindings)),/VERIFY_PARTIAL_OVERLAP/);
  const undeclared=structuredClone(plan);delete undeclared.nodes[0].verify.equals.kind;
  assert.throws(()=>validateBindings(undeclared,catalog,structuredClone(s.bindings)),/VERIFY_ALL_FIELDS_REQUIRED/);
  const unknown=structuredClone(partialPlan);unknown.nodes[0].verify.partial=['nope'];
  assert.throws(()=>validateBindings(unknown,catalog,structuredClone(s.bindings)),/VERIFY_ALL_FIELDS_REQUIRED/);
  const content={plan:partialPlan,catalog,bindings:s.bindings};
  // A fresh page: page bindings cannot be re-registered on the same page.
  const page2=await s.browser.newPage();await page2.goto(s.origin+'/new');
  const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page:page2,evidenceDir:await mkdtemp(resolve('output/native-')),operationTimeout:3000});await runtime.attach();
  await runtime.start({content:'题目 乙：label 无读面',kind:'多选题',hard:'★'});
  assert.equal(runtime.state,'COMPLETED');
  assert.equal(s.records.length,1);
  // The partial field still writes and checks its wire (option value) value.
  assert.equal(s.records[0].kind,'2');
  await runtime.close();
 }finally{await s.close()}
});
