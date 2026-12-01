import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { graphFixture,startFixture } from './fixtures/graph-app.mjs';
import { validateGraph,validateBindings,requestFor } from '../runtime/contract.mjs';
import { loadGraphPackage,digest } from '../runtime/package.mjs';
import { GraphRuntime } from '../runtime/engine.mjs';
import { buildCompilerRuntime } from '../compiler/build-runtime.mjs';
import { startRuntime } from '../runtime/server.mjs';
import { withMcp,unwrap } from '../runtime/mcp-client.mjs';
import { collectGraphPage,validateGraphProposal,responseShape } from '../adaptation/run.mjs';
const known={name:'General workflow',quota:0,enabled:false,level:'high',tags:['one','two'],title:'Follow-up'};
test('page navigation uses an ancestor tool argument without pretending it is an editable form field',async()=>{  const s=await setup({mutate:({plan,catalog,bindings})=>{
    const n=plan.nodes.find(n=>n.id==='task');delete n.fields.projectId;delete n.input.projectId;delete n.verify.equals.projectId;
    n.arguments={projectId:{from:'project',path:'/id'},body:{object:{projectId:{from:'project',path:'/id'},title:{from:'fields',path:'/title'},assignee:{from:'fields',path:'/assignee'}}}};
    catalog.tools.find(t=>t.name==='task.create').request.query={projectId:{arg:'projectId'}};
    delete bindings.nodes.task.fields.projectId;bindings.nodes.task.page.path='/tasks/new?projectId={projectId}';
  }});
  try{await s.r.start(known);assert.equal(s.r.state,'WAITING_USER');assert.match(s.page.url(),/projectId=1$/);await s.r.accept();await s.page.locator('#assignee').fill('Human');await s.r.handBack(s.r.handoff.id,s.r.version);assert.equal(s.app.records.tasks[0].projectId,s.app.records.projects[0].id);}finally{await s.close()}
});
async function setup(options={}) {
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/graph-'));
  const app=await startFixture(options);const browser=await chromium.launch({headless:true});const page=await browser.newPage();await page.goto(app.origin+'/lookup');
  const pkg=graphFixture(options.driver);
  options.mutate?.(pkg.content);
  if(options.fullNavigation){for(const b of Object.values(pkg.content.bindings.nodes))if(b.form)b.navigation='document';pkg.revision=digest(pkg.content);}
  pkg.revision=digest(pkg.content);
  const bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(pkg));
  const r=new GraphRuntime({bundle,page,evidenceDir:join(dir,'state'),operationTimeout:2000});await r.attach();
  return {r,dir,app,browser,page,pkg,async close(){await r.close();await browser.close();await app.close();}};
}
test('graph compiler rejects cycles, unresolved references, unsafe reads, unsupported bindings and tampering',()=>{
  const fresh=()=>graphFixture().content;
  for(const [mutate,error] of [
    [p=>p.nodes[0].depends_on=['task'],/CYCLIC/],
    [p=>p.nodes[2].input.projectId.from='missing',/UNRESOLVED/],
    [p=>p.nodes[0].tool='project.create',/READ_EFFECT/],
    [p=>p.nodes[2].ignored=true,/UNKNOWN_KEYS/],
    [p=>p.nodes[1].fields.quota.intent='guess',/FIELD_INTENT/]
  ]){const {plan,catalog}=fresh();mutate(plan);assert.throws(()=>validateGraph(plan,catalog),error);}
  const {plan,catalog,bindings}=fresh();bindings.nodes.task.driver='vue';assert.throws(()=>validateBindings(plan,catalog,bindings),/DRIVER_UNSUPPORTED/);
  const pkg=graphFixture();pkg.content.plan.nodes.pop();assert.throws(()=>loadGraphPackage(pkg),/PACKAGE_CHANGED/);
  assert.deepEqual(requestFor({request:{method:'GET',path:'/items/{id}',query:{q:{arg:'q'}}}},{id:'a/b',q:'x y'}),{method:'GET',path:'/items/a%2Fb?q=x+y',body:undefined});
});
for(const driver of ['native-form','controlled-react'])test(`${driver}: four nodes, upstream numeric ID, typed fields, final gap, handback without replay`,{timeout:30000},async()=>{
  const s=await setup({driver});try{
    await s.r.start(known);assert.equal(s.r.state,'WAITING_USER');assert.deepEqual(s.r.handoff.missing,['assignee']);assert.equal(s.app.records.projects.length,1);assert.equal(s.app.records.tasks.length,0);assert.deepEqual(s.app.reads,['team A']);
    // State exposes user-facing task text: plan description fallback, JSON
    // Schema titles as labels, and the started input values.
    const view=s.r.view();assert.equal(view.task.description,'Create a project, then a task inside it. Missing fields keep the filled form and wait for human input.');
    assert.deepEqual(view.task.parameters.map(p=>p.label),['Project name','Quota','Enabled','Level','Tags','Task title','Assignee']);
    assert.deepEqual(view.input,known);
    assert.equal(await s.page.locator('#projectId').inputValue(),'1');assert.equal(await s.page.locator('#title').inputValue(),'Follow-up');
    const id=s.r.handoff.id;await s.r.accept(id);await s.page.locator('#assignee').fill('human');
    await assert.rejects(s.r.handBack(id,s.r.version-1),/STATE_VERSION_CONFLICT/);
    const version=s.r.version;await s.r.handBack(id,version);assert.equal(s.r.state,'COMPLETED');await s.r.handBack(id,version);
    // A completed run hands the page back: the input-mask cover is removed
    // instead of lingering as a cursor:wait overlay over a finished task.
    assert.equal(await s.page.evaluate(()=>document.getElementById('__runtime_input_cover')),null);
    assert.equal(s.app.records.projects.length,1);assert.equal(s.app.records.tasks.length,1);assert.equal(s.r.steps.optional,'skipped');
    assert.equal(s.r.results.project.quota,0);assert.equal(s.r.results.project.enabled,false);assert.deepEqual(s.r.results.project.tags,['one','two']);assert.equal(s.r.results.task.assignee,'human');
  }finally{await s.close();}
});
test('manual native submit reconciles official readback and never repeats either write',{timeout:30000},async()=>{
  const s=await setup();try{await s.r.start(known);await s.r.accept();await s.page.locator('#assignee').fill('manual');await s.page.getByRole('button',{name:'Save'}).click();await s.page.waitForURL('**/saved/1');await new Promise(done=>setTimeout(done,40));
    const id=s.r.handoff.id;await s.r.handBack(id,s.r.version);assert.equal(s.r.state,'COMPLETED');assert.equal(s.app.records.projects.length,1);assert.equal(s.app.records.tasks.length,1);
  }finally{await s.close();}
});
test('missing unchanged content waits again; explicit acceptance permits legal empty value',{timeout:30000},async()=>{
  const s=await setup();try{await s.r.start(known);await s.r.accept();await s.r.handBack(s.r.handoff.id,s.r.version);assert.equal(s.r.state,'WAITING_USER');assert.equal(s.app.records.tasks.length,0);
    await s.r.accept();await s.r.handBack(s.r.handoff.id,s.r.version,{accept_current_content:true});assert.equal(s.r.state,'COMPLETED');assert.equal(s.app.records.tasks[0].assignee,'');
  }finally{await s.close();}
});
test('task policies distinguish supplied null, deliberate defaults and optional page values',{timeout:30000},async()=>{
  const s=await setup({mutate:({plan})=>{const f=plan.nodes[1].fields;f.quota.intent='default';f.quota.default=0;f.enabled.intent='optional';f.tags.schema={type:['object','null']};plan.input_schema.properties.tags=f.tags.schema;}});
  try{await s.r.start({name:'Typed values',level:'high',tags:null,title:'Optional fields',assignee:''});assert.equal(s.r.state,'COMPLETED');assert.equal(s.r.results.project.tags,null);assert.equal(s.r.results.project.enabled,false);assert.equal(s.r.results.project.quota,0);}finally{await s.close();}
});
test('return waits for delayed original submission and concurrent duplicate return shares the result',{timeout:30000},async()=>{
  const s=await setup({delayedSubmit:true});try{await s.r.start(known);await s.r.accept();await s.page.locator('#assignee').fill('delayed');await s.page.getByRole('button',{name:'Save'}).click();
    const id=s.r.handoff.id,version=s.r.version;const [a,b]=await Promise.all([s.r.handBack(id,version),s.r.handBack(id,version)]);assert.equal(a.state,'COMPLETED');assert.deepEqual(a,b);assert.equal(s.app.records.tasks.length,1);
  }finally{await s.close();}
});
test('restarting a saved graph refuses automatic write replay',{timeout:30000},async()=>{
  const s=await setup();try{await s.r.start(known);await s.r.close();assert.throws(()=>new GraphRuntime({bundle:s.pkg,page:s.page,evidenceDir:join(s.dir,'state')}),/GRAPH_RESTART_REQUIRES_REVIEW/);assert.equal(s.app.records.projects.length,1);assert.equal(s.app.records.tasks.length,0);}finally{await s.close();}
});
test('rehashed package replacement during handoff is rejected before the next write',{timeout:30000},async()=>{
  const s=await setup();try{await s.r.start(known);await s.r.accept();const changed=structuredClone(s.pkg);changed.content.plan.description='changed';changed.revision=digest(changed.content);await writeFile(join(s.dir,'bundle.json'),JSON.stringify(changed));await assert.rejects(s.r.handBack(s.r.handoff.id,s.r.version,{accept_current_content:true}),/PACKAGE_CHANGED/);assert.equal(s.app.records.tasks.length,0);}finally{await s.close();}
});
test('identity changes and unknown writes stop without replay',{timeout:30000},async()=>{
  const s=await setup();try{await s.r.start(known);await s.r.accept();s.app.setPrincipal(8);await assert.rejects(s.r.handBack(s.r.handoff.id,s.r.version,{accept_current_content:true}),/PRINCIPAL_CHANGED/);assert.equal(s.r.state,'RECOVERY_REQUIRED');assert.equal(s.app.records.tasks.length,0);}finally{await s.close();}
  const u=await setup({unknown:true});try{await assert.rejects(u.r.start(known),/WRITE_RESPONSE_FAILED/);assert.equal(u.app.records.projects.length,1);assert.equal(u.r.state,'RECOVERY_REQUIRED');await assert.rejects(u.r.start(known),/RUN_ALREADY_STARTED/);assert.equal(u.r.store.pendingActions().length,1);
    // Recovery hands the page to the user: the mask downgrades to a passive
    // banner — no pointer interception, no input blocking — because an unknown
    // write can only be settled by a human verifying the real business result.
    const banner=await u.page.evaluate(()=>{const cover=document.getElementById('__runtime_input_cover');return cover&&{pointerEvents:getComputedStyle(cover).pointerEvents,text:cover.firstChild.textContent};});
    assert.ok(banner,'cover exists');assert.equal(banner.pointerEvents,'none');assert.match(banner.text,/页面已交还/);assert.match(banner.text,/不要重复提交/);
    assert.equal(await u.page.evaluate(()=>{const el=document.createElement('div');document.body.append(el);const click=el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));const key=el.dispatchEvent(new KeyboardEvent('keydown',{key:'x',bubbles:true,cancelable:true}));el.remove();return click&&key;}),true,'RECOVERY_REQUIRED 不得拦截人工输入');
  }finally{await u.close();}
});
test('declared input schema default fills an omitted parameter; explicit values still win and null still fails',async()=>{
  const mutate=({plan})=>{
    plan.input_schema.properties.team={type:'string',title:'Team',default:'team A'};
    plan.nodes[0].arguments={q:{from:'input',path:'/team'}};
  };
  const s=await setup({mutate});try{
    // Explicit null fails the schema instead of silently becoming the
    // declared default: missing, empty and default stay distinct.
    await assert.rejects(s.r.start({...known,team:null}),/INVALID_INPUT/);
    // Omitted: the declared default reaches the read node's tool argument —
    // and stays off the caller's object (later tests reuse shared literals).
    const omitted={...known};
    await s.r.start(omitted);assert.equal(s.r.state,'WAITING_USER');assert.deepEqual(s.app.reads,['team A']);assert.equal(s.r.input.team,'team A');
    assert.equal('team' in omitted,false,'start() must not mutate the caller input');
  }finally{await s.close();}
  const explicit=await setup({mutate});try{
    await explicit.r.start({...known,team:'team B'});assert.deepEqual(explicit.app.reads,['team B']);
  }finally{await explicit.close();}
});
test('full page navigation after save preserves graph and active request takeover stops before next write',{timeout:30000},async()=>{
  const s=await setup({fullNavigation:true,slow:true});try{
    const started=s.r.start({...known,assignee:'provided'});
    while(s.app.records.projects.length===0)await new Promise(done=>setTimeout(done,10));s.r.requestTakeover();await started;
    assert.equal(s.r.state,'WAITING_USER');assert.equal(s.app.records.projects.length,1);assert.equal(s.app.records.tasks.length,0);
    await s.r.accept();await s.r.handBack(s.r.handoff.id,s.r.version);assert.equal(s.r.state,'COMPLETED');
  }finally{await s.close();}
});
test('build and standard Runtime entry expose executable graph through real MCP protocol',{timeout:30000},async()=>{
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/graph-package-'));const pkg=graphFixture();
  for(const [name,value] of Object.entries(pkg.content))await writeFile(join(dir,name+'.json'),JSON.stringify(value));
  const built=await buildCompilerRuntime({workflow:join(dir,'plan.json'),catalog:join(dir,'catalog.json'),bindings:join(dir,'bindings.json'),out:join(dir,'package')});assert.equal(built.nodes.length,4);
  const app=await startFixture(),browser=await chromium.launch({headless:true});let service;
  try{const page=await browser.newPage();await page.goto(app.origin+'/lookup');service=await startRuntime({browser,targetUrl:page.url(),compilerBundle:built.bundle,port:0,evidenceDir:join(dir,'run')});
    await withMcp(service.origin,async client=>{const list=await client.listTools();assert.equal(list.tools.length,3);const state=unwrap(await client.callTool({name:'workflow.start',arguments:{...known,enabled:true,assignee:'known'}}));assert.equal(state.state,'COMPLETED');assert.equal(state.nodes.find(n=>n.id==='optional').status,'completed');});
    assert.equal(app.records.tasks.length,1);
  }finally{await service?.close();await browser.close();await app.close();}
});
test('graph adaptation validates every node and refuses invented selectors or response shapes',{timeout:30000},async()=>{
  const s=await setup();try{
    const {plan,catalog,bindings}=s.pkg.content,items=[],evidence_refs={};
    for(const n of plan.nodes){await s.page.goto(s.app.origin+bindings.nodes[n.id].page.path.replace('{id}','1'));const p=await collectGraphPage(s.page,n.id);items.push(p);const source={id:'source-'+n.id,kind:'source',text:'Reviewed fixture source, test-only evidence'};source.sha256=digest(source.text);items.push(source);const tool=n.verify?.tool??n.tool,request=catalog.tools.find(t=>t.name===tool).request;const response_shape=n.fields?{data:{id:'number',...Object.fromEntries(Object.entries(n.fields).map(([k,f])=>[k,f.schema.type]))}}:{data:{teamId:'number'}};const net={id:'network-'+n.id,kind:'network',tool,method:request.method,path_template:request.path,response_shape};items.push(net);evidence_refs[n.id]=[p.id,source.id,net.id];}
    items.push({id:'identity',kind:'network',tool:'identity',method:'GET',path_template:'/api/me',response_shape:{id:'number'}});evidence_refs.identity=['identity'];
    const evidence={schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),items},proposal={bindings,evidence_refs};
    assert.deepEqual(validateGraphProposal(proposal,plan,catalog,evidence),bindings);
    bindings.nodes.task.fields.title.selector='#invented';assert.throws(()=>validateGraphProposal(proposal,plan,catalog,evidence),/FIELD_EVIDENCE/);
    assert.deepEqual(responseShape({token:'private',id:5,active:false}),{token:'redacted',id:'number',active:'boolean'});
  }finally{await s.close();}
});
test('paginated list scan walks the pages the list declares and stops on absence or ambiguity',{timeout:30000},async()=>{
  await mkdir('output',{recursive:true});
  const scan={row:'tr.rowDetail',page:'p',pages:{pattern:'totalPages:\\s*"([0-9]+)"',type:'integer'},
    criteria:[{arg:'itemId',cell:'td:nth-child(1)',equals:true},{arg:'name',cell:'td:nth-child(2)',equals:true}],
    fields:{id:{attribute:'rel',type:'integer'}}};
  const catalog={tools:[
    {name:'identity',effect:'read',request:{method:'GET',path:'/api/me'}},
    {name:'locate',effect:'read',request:{method:'GET',path:'/items',response:{format:'html',scan}}}]};
  const plan={schema:'mcp.workflow/2',id:'fixture.locate',input_schema:{type:'object',additionalProperties:false,
    properties:{itemId:{type:'integer',minimum:1},name:{type:'string',minLength:1}},
    allOf:[{anyOf:[{required:['itemId']},{required:['name']}]}]},
    nodes:[{id:'locate',type:'read',tool:'locate',
      arguments:{itemId:{from:'input',path:'/itemId'},name:{from:'input',path:'/name'}},output:''}]};
  const bindings={schema:'mcp.bindings/2',identity:{tool:'identity',arguments:{},pointers:['/id']},nodes:{locate:{page:{path:'/items'}}}};
  validateGraph(plan,catalog);
  const app=await startFixture();const browser=await chromium.launch({headless:true});
  const run=async(input,{max}={})=>{
    const dir=await mkdtemp(resolve('output/graph-')),page=await browser.newPage();await page.goto(app.origin+'/items');
    app.itemReads.length=0; // only the runtime's own reads count from here
    const content={plan,catalog,bindings:structuredClone(bindings)};
    if(max!==undefined){content.catalog.tools[1].request.response.scan={...scan,max};}
    const bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify({schema:'mcp.runtime/2',revision:digest(content),content}));
    const r=new GraphRuntime({bundle,page,evidenceDir:join(dir,'state'),operationTimeout:4000});
    try{await r.attach();return {result:await r.start(input),runtime:r,page};}
    catch(error){await r.close();await page.close();return {error};}
  };
  try{
    // Item 12 sits on page 2 of the 14-row list: the scan must read every page
    // the list itself declares, not just the first one.
    app.itemReads.length=0;const found=await run({name:'Item 12'});
    assert.ok(!found.error,found.error?.message);
    assert.equal(found.runtime.state,'COMPLETED');assert.deepEqual(found.runtime.results.locate,{id:12});
    assert.deepEqual(app.itemReads,['1','2']);await found.runtime.close();await found.page.close();
    // The row's own number column addresses the same row with nbsp padding trimmed.
    app.itemReads.length=0;const byNumber=await run({itemId:12});
    assert.ok(!byNumber.error,byNumber.error?.message);
    assert.deepEqual(byNumber.runtime.results.locate,{id:12});await byNumber.runtime.close();await byNumber.page.close();
    // A needle no row carries, and two rows carrying the same content, stop
    // loudly instead of guessing — with zero writes and no silent truncation.
    const missing=await run({name:'No Such Item'});assert.match(missing.error.message,/SCAN_MATCH_NOT_FOUND/);
    app.records.items.push({id:15,name:'Item 12'});
    const ambiguous=await run({name:'Item 12'});assert.match(ambiguous.error.message,/SCAN_MATCH_NOT_UNIQUE/);
    app.records.items.pop();
    // The declared page bound still applies: a list needing more pages than
    // the contract allows fails instead of quietly scanning fewer.
    const bounded=await run({name:'Item 12'},{max:1});assert.match(bounded.error.message,/SCAN_PAGES_EXCEEDED/);
  }finally{await browser.close();await app.close();}
});
