import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {GraphRuntime} from '../runtime/engine.mjs';
import {digest} from '../runtime/package.mjs';
import {decodeResponse,scanPage} from '../runtime/response.mjs';
import {verifyRequestBody} from '../runtime/form-data.mjs';
import {validateRequest,validateWidget,validateArguments,requestFor} from '../runtime/contract.mjs';
import {collectGraphPage,collectNativeFormSource,validateGraphProposal,responseShape} from '../adaptation/run.mjs';
const widget={path:['_editor'],read:'value',write:'value',container:'.editor'};
const catalog={tools:[{name:'me',effect:'read',request:{method:'GET',path:'/me',response:{format:'html',fields:{id:{selector:'#me',attribute:'data-id',type:'integer'}}}}},
 {name:'create',request:{method:'POST',path:'/new',encoding:'form-data',body:{content:{arg:'content'}},native_fields:{csrf:{opaque:true},notify:{literal:'0'}},response:{format:'json',fields:{id:{pointer:'/redirect',pattern:'^/record/(\\d+)$',type:'integer'}}}}},
 {name:'read',effect:'read',request:{method:'GET',path:'/record/{id}',response:{format:'html',fields:{content:{selector:'#raw',normalize:'lf'}}}}}]};
const plan={schema:'mcp.workflow/2',id:'fixture.html',input_schema:{type:'object',properties:{content:{type:'string'}}},nodes:[{id:'editor',type:'form',tool:'create',fields:{content:{schema:{type:'string'},intent:'confirm'}},input:{content:{from:'input',path:'/content'}},arguments:{content:{from:'fields',path:'/content'}},verify:{tool:'read',arguments:{id:{from:'receipt',path:'/id'}},pointer:'',equals:{content:'/content'}}}]};
const binding={page:{path:'/new'},driver:'native-form',form:'#form',fields:{content:{selector:'textarea[name="content"]',codec:'string',widget}},navigation:'document'};
async function setup({nativeChanged=false}={}) {
 const records=[];
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','text/html');
  if(req.url==='/me')return res.end('<b id="me" data-id="7">User</b>');
  if(req.url.startsWith('/record/'))return res.end('<pre id="raw">'+records[0].replaceAll('&','&amp;').replaceAll('<','&lt;')+'</pre>');
  if(req.method==='POST'){const chunks=[];for await(const c of req)chunks.push(c);const form=await new Response(Buffer.concat(chunks),{headers:{'content-type':req.headers['content-type']}}).formData();records.push(form.get('content'));res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({redirect:'/record/1'}));}
  res.end(`<form id="form" method="post" action="/new"><div class="editor"><div contenteditable="true">Editor</div><textarea name="content" hidden></textarea></div><input type="hidden" name="csrf" value="private"><input name="notify" type="hidden" value="${nativeChanged?'1':'0'}"><button>Save</button></form><script>
   const textarea=document.querySelector('textarea');let value='';setTimeout(()=>{textarea._editor={value(v){if(v===undefined)return value;value=v;document.querySelector('[contenteditable]').textContent=v;}}},100);
   document.querySelector('form').onsubmit=async e=>{e.preventDefault();textarea.value=value;const r=await fetch('/new',{method:'POST',body:new FormData(e.target)});location.href=(await r.json()).redirect;};
  </script>`);
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin=`http://127.0.0.1:${server.address().port}`;
 const browser=await chromium.launch({headless:true}),page=await browser.newPage();await page.goto(origin+'/new');
 await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/html-'));
 const bindings={schema:'mcp.bindings/2',identity:{tool:'me',arguments:{},pointers:['/id']},nodes:{editor:binding}},content={plan,catalog,bindings};
 const runtime=new GraphRuntime({bundle:{schema:'mcp.runtime/2',revision:digest(content),content},page,evidenceDir:dir,operationTimeout:2000});await runtime.attach();
 return {runtime,page,records,bindings,async close(){await runtime.close();await browser.close();server.closeAllConnections();await new Promise(done=>server.close(done));}};
}
test('hidden editor callback, multipart native submit, document navigation and HTML readback preserve exact content',async()=>{
 const s=await setup();try{const text='Hello <world>\n  preserve spaces  ';await s.runtime.start({content:text});assert.equal(s.runtime.state,'COMPLETED');assert.equal(s.records.length,1);assert.equal(s.runtime.results.editor.content,text);}finally{await s.close()}
});
test('unexpected native hidden value stops before the original page writes',async()=>{
 const s=await setup({nativeChanged:true});try{await assert.rejects(s.runtime.start({content:'known'}),/NATIVE_FIELD_CHANGED/);assert.equal(s.records.length,0);assert.equal(s.runtime.state,'RECOVERY_REQUIRED');}finally{await s.close()}
});
test('widget evidence is collected without values and adaptation refuses missing or fabricated callback bindings',async()=>{
 const s=await setup();try{
  await s.page.waitForFunction(()=>!!document.querySelector('textarea')._editor);
  const item=await collectGraphPage(s.page,'editor',{widgets:[binding.fields.content]});assert.deepEqual(item.forms[0].fields[0].widget,widget);
  const projected=await collectNativeFormSource(s.page,'#form');assert.ok(!projected.includes('private'));assert.ok(!projected.includes('csrf'));
  const source={id:'source',kind:'source',text:'fixture source'};source.sha256=digest(source.text);
  const items=[item,source,{id:'identity',kind:'network',tool:'me',method:'GET',path_template:'/me',response_shape:{id:'number'}},{id:'read',kind:'network',tool:'read',method:'GET',path_template:'/record/{id}',response_shape:responseShape({content:'example'})}];
  const evidence={schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items},proposal={bindings:structuredClone(s.bindings),evidence_refs:{identity:['identity'],editor:[item.id,'source','read']}};
  validateGraphProposal(proposal,plan,catalog,evidence);delete proposal.bindings.nodes.editor.fields.content.widget;assert.throws(()=>validateGraphProposal(proposal,plan,catalog,evidence),/WIDGET_BINDING_REQUIRED/);
  assert.throws(()=>validateWidget({...widget,path:['constructor']}),/WIDGET_MEMBER/);
 }finally{await s.close()}
});
test('multipart verification refuses duplicates, files, changed hidden fields and unexpected fields',async()=>{
 const expected={encoding:'form-data',body:{content:'a\nb'},native_fields:{csrf:{opaque:true},notify:{literal:'0'}}};
 for(const change of [null,f=>f.append('content','duplicate'),f=>f.set('content',new Blob(['file']),'x'),f=>f.set('notify','1'),f=>f.append('extra','x')]){
  const data=new FormData();data.set('content','a\r\nb');data.set('csrf','not-logged');data.set('notify','0');change?.(data);
  const r=new Request('http://fixture',{method:'POST',body:data}),buffer=Buffer.from(await r.arrayBuffer());const request={postDataBuffer:()=>buffer,headers:()=>Object.fromEntries(r.headers)};
  if(change)await assert.rejects(verifyRequestBody(request,expected));else await verifyRequestBody(request,expected);
 }
});
test('response projection refuses wrong redirect routes and absent or ambiguous HTML selectors',async()=>{
 const response=catalog.tools[1].request.response;
 assert.deepEqual(decodeResponse({text:'{"redirect":"/record/42"}',response}),{id:42});assert.throws(()=>decodeResponse({text:'{"redirect":"/login"}',response}),/PATTERN/);
 assert.throws(()=>validateRequest({method:'GET',path:'/x',response:{format:'html',fields:{id:{pointer:'/id'}}}}),/SELECTOR/);
 assert.throws(()=>decodeResponse({text:'{"id":7}',response:{format:'json',fields:{id:{pointer:'/id',type:'string'}}}}),/STRING_REQUIRED/);
 const browser=await chromium.launch({headless:true});try{const page=await browser.newPage();for(const text of ['<h1>Login</h1>','<b id="raw">one</b><b id="raw">two</b>'])await assert.rejects(page.evaluate(decodeResponse,{text,response:catalog.tools[2].request.response}),/SELECTOR_NOT_UNIQUE/);}finally{await browser.close()}
});
test('indexed response fields address repeated rows by a bound tool argument',async()=>{
 const field={selector:'table tbody a',attribute:'href',pattern:'^/item/([0-9]+)$',type:'integer',index:{arg:'row'}};
 const request={method:'GET',path:'/items',response:{format:'html',fields:{id:field}}};
 validateRequest(request); // arg-shaped index is legal on HTML projections…
 assert.throws(()=>validateRequest({...request,response:{format:'html',fields:{id:{...field,index:2}}}}),/RESPONSE_INDEX_RULE/);
 assert.throws(()=>validateRequest({...request,response:{format:'html',fields:{id:{...field,index:{literal:1}}}}}),/RESPONSE_INDEX_RULE/);
 assert.throws(()=>validateRequest({method:'GET',path:'/items',response:{format:'json',fields:{id:{pointer:'/rows/0',index:{arg:'row'}}}}}),/RESPONSE_INDEX_RULE/);
 const tool={name:'items',request};
 // The index argument must be bound like any path/body/query mapping…
 assert.throws(()=>validateArguments(tool,{}),/UNBOUND_TOOL_ARGUMENT: items/);
 validateArguments(tool,{row:2});
 // …resolved by requestFor into a concrete 1-based ordinal…
 assert.throws(()=>requestFor(tool,{}),/MISSING_TOOL_ARGUMENT: row/);
 assert.throws(()=>requestFor(tool,{row:'2'}),/RESPONSE_INDEX_INVALID/);
 assert.throws(()=>requestFor(tool,{row:0}),/RESPONSE_INDEX_INVALID/);
 const resolved=requestFor(tool,{row:2}).response.fields.id;
 assert.equal(resolved.index,2);assert.deepEqual(resolved.pattern,field.pattern);
 const html='<table><tbody><tr><td><a href="/item/4">use</a></td></tr><tr><td><a href="/item/9">use</a></td></tr></tbody></table>';
 const browser=await chromium.launch({headless:true});try{
  const page=await browser.newPage();
  assert.deepEqual(await page.evaluate(decodeResponse,{text:html,response:requestFor(tool,{row:2}).response}),{id:9});
  assert.deepEqual(await page.evaluate(decodeResponse,{text:html,response:requestFor(tool,{row:1}).response}),{id:4});
  await assert.rejects(page.evaluate(decodeResponse,{text:html,response:requestFor(tool,{row:3}).response}),/RESPONSE_INDEX_OUT_OF_RANGE/);
  // Without index the multi-match selector stays ambiguous.
  await assert.rejects(page.evaluate(decodeResponse,{text:html,response:{format:'html',fields:{id:{selector:field.selector,attribute:'href'}}}}),/SELECTOR_NOT_UNIQUE/);
 }finally{await browser.close()}
});
test('paginated list scans address rows by content with bounded, criteria-bound rules',async()=>{
 const scan={row:'tr.rowDetail',page:'p',pages:{pattern:'totalPages:\\s*"([0-9]+)"',type:'integer'},
  criteria:[{arg:'number',cell:'td:nth-child(1)',equals:true},{arg:'name',cell:'td:nth-child(2)',equals:true}],
  fields:{id:{attribute:'rel',type:'integer'},name:{cell:'td:nth-child(2)'}}};
 const request={method:'GET',path:'/list',response:{format:'html',scan}};
 validateRequest(request);
 // The scan replaces the single-response projection and stays read-only…
 assert.throws(()=>validateRequest({...request,response:{format:'html',scan,fields:{id:{selector:'tr.rowDetail'}}}}),/RESPONSE_SCAN_EXCLUSIVE/);
 assert.throws(()=>validateRequest({...request,response:{format:'json',scan:{...scan,fields:{}}}}),/RESPONSE_SCAN_EXCLUSIVE/);
 assert.throws(()=>validateRequest({...request,method:'POST'}),/SCAN_REQUEST_SHAPE/);
 assert.throws(()=>validateRequest({...request,response:{format:'html',scan:{...scan,criteria:[{arg:'name',cell:'td:nth-child(2)',equals:false}]}}}),/SCAN_CRITERION_EQUALS/);
 assert.throws(()=>validateRequest({...request,response:{format:'html',scan:{...scan,criteria:[]}}}),/SCAN_CRITERIA_REQUIRED/);
 assert.throws(()=>validateRequest({...request,response:{format:'html',scan:{...scan,pages:{pattern:'x',type:'string'}}}}),/SCAN_PAGES_RULE/);
 assert.throws(()=>validateRequest({...request,response:{format:'html',scan:{...scan,max:0}}}),/SCAN_MAX_RULE/);
 const tool={name:'locate',request};
 // Criteria consume tool arguments exactly like path/body/query mappings…
 assert.throws(()=>validateArguments(tool,{number:1}),/UNBOUND_TOOL_ARGUMENT: locate/);
 assert.throws(()=>validateArguments(tool,{number:1,name:'x',extra:{literal:1}}),/UNUSED_TOOL_ARGUMENT: locate/);
 validateArguments(tool,{number:1,name:'x'});
 // …and resolve into needles at request time; a missing argument deactivates
 // its criterion instead of silently matching everything.
 const criteria=forArgs=>requestFor(tool,forArgs).response.scan.criteria;
 const both=criteria({number:2,name:'Beta'});
 assert.equal(both.find(c=>c.arg==='number').needle,'2');assert.equal(both.find(c=>c.arg==='name').needle,'Beta');
 const onlyName=criteria({name:'Beta'});
 assert.equal(onlyName.find(c=>c.arg==='number').needle,undefined);assert.equal(onlyName.find(c=>c.arg==='name').needle,'Beta');
 assert.deepEqual(requestFor(tool,{name:'Beta'}).response.scan.fields,scan.fields);
 const page1='<table><tr class="rowDetail" rel="1"><td>&nbsp; &nbsp; &nbsp; 1</td><td>Alpha</td></tr><tr class="rowDetail" rel="2"><td>&nbsp; &nbsp; &nbsp; 2</td><td>Beta</td></tr></table><script>twbs({totalPages: "2"})</script>';
 const page2='<table><tr class="rowDetail" rel="7"><td>&nbsp; &nbsp; &nbsp; 7</td><td>Beta</td></tr></table><script>twbs({totalPages: "2"})</script>';
 const browser=await chromium.launch({headless:true});try{
  const page=await browser.newPage();
  // equals trims both sides, so the row's own padding never hides a match;
  // the page count surface bounds the walk at what the list itself declares.
  assert.deepEqual(await page.evaluate(scanPage,{text:page1,scan:{...scan,criteria:both},withPages:true}),{matches:[{id:2,name:'Beta'}],pages:2});
  assert.deepEqual(await page.evaluate(scanPage,{text:page1,scan:{...scan,criteria:criteria({number:1})}}),{matches:[{id:1,name:'Alpha'}]});
  assert.deepEqual(await page.evaluate(scanPage,{text:page2,scan:{...scan,criteria:onlyName}}),{matches:[{id:7,name:'Beta'}]});
  // Conflicting criteria match nothing (the engine turns this into
  // SCAN_MATCH_NOT_FOUND), and malformed rows fail loudly instead of being
  // skipped as non-matches.
  assert.deepEqual(await page.evaluate(scanPage,{text:page1,scan:{...scan,criteria:criteria({number:1,name:'Beta'})}}),{matches:[]});
  const malformed='<table><tr class="rowDetail" rel="9"><td>&nbsp; &nbsp; &nbsp; 9</td></tr></table>';
  await assert.rejects(page.evaluate(scanPage,{text:malformed,scan:{...scan,criteria:onlyName}}),/SCAN_CRITERION_CELL_MISSING/);
  await assert.rejects(page.evaluate(scanPage,{text:'<p>no pagination here</p>',scan:{...scan,criteria:both},withPages:true}),/SCAN_PAGES_PATTERN/);
  await assert.rejects(page.evaluate(scanPage,{text:page1,scan:{...scan,criteria:both,fields:{id:{attribute:'gone',type:'integer'}}}}),/RESPONSE_FIELD_MISSING/);
 }finally{await browser.close()}
});
