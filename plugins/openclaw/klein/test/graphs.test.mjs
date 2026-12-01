import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readGraphCatalog,catalogView,validateDispatchFields} from '../integrations/a2a/graphs.mjs';
import {graphFixture} from '../../../../tests/fixtures/graph-app.mjs';
import {digest} from '../../../../runtime/package.mjs';

// Graph catalog and dispatch-field validation. Requires the runtime snapshot
// (`npm run plugin:pack`) because graphs.mjs loads the bundle validator from
// the snapshot's runtime/package.mjs.
const pluginRoot=fileURLToPath(new URL('../',import.meta.url));
await mkdir(join(pluginRoot,'output'),{recursive:true});
const runtimeRoot=pluginRoot;

async function installFixtureGraph(graphsDir,{targetUrl='http://127.0.0.1:1/lookup',name='fixture',bundle=graphFixture(),scenario}={}){
  const directory=join(graphsDir,name);
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'bundle.json'),JSON.stringify(bundle));
  await writeFile(join(directory,'scenario.json'),JSON.stringify(scenario??{
    schema:'openclaw.graph/1',name,targetUrl,
    taskDisplay:{description:'创建一个项目，再在其中创建一条任务。',
      parameters:[{name:'name',label:'项目名称'}],done:'项目与任务已创建。'}
  }));
  return directory;
}

test('catalog builds the chat-facing contract from bundle intents',{timeout:30000},async()=>{
  const graphsDir=await mkdtemp(resolve(pluginRoot,'output','graphs-'));
  try{
    await installFixtureGraph(graphsDir);
    const graphs=await readGraphCatalog({graphsDir,runtimeRoot});
    const entry=graphs.get('fixture');
    assert.ok(entry&&!entry.error);
    assert.equal(entry.contract.workflowId,'fixture.project-task');
    const byName=Object.fromEntries(entry.contract.fields.map(f=>[f.name,f]));
    // Scenario label wins, JSON Schema title is the fallback, and required
    // follows the strongest node intent (assignee is confirm → required).
    assert.equal(byName.name.label,'项目名称');
    assert.equal(byName.quota.label,'Quota');
    for(const name of ['name','quota','enabled','level','tags','title','assignee'])assert.ok(byName[name].required,`${name} should be required`);
    assert.deepEqual(byName.level.options,['low','high']);
    const view=catalogView(graphs)[0];
    assert.equal(view.name,'fixture');
    assert.equal(view.target_url,'http://127.0.0.1:1/lookup');
    assert.equal(view.fields.find(f=>f.name==='name').label,'项目名称');
  }finally{await rm(graphsDir,{recursive:true,force:true});}
});

test('unloadable graphs are reported instead of breaking the catalog',{timeout:30000},async()=>{
  const graphsDir=await mkdtemp(resolve(pluginRoot,'output','graphs-'));
  try{
    const directory=join(graphsDir,'broken');
    await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'scenario.json'),JSON.stringify({schema:'openclaw.graph/1',name:'broken',targetUrl:'http://x/'})); // bundle missing
    const graphs=await readGraphCatalog({graphsDir,runtimeRoot});
    assert.match(graphs.get('broken').error,/bundle\.json/);
    assert.match(catalogView(graphs)[0].error,/bundle\.json/);
  }finally{await rm(graphsDir,{recursive:true,force:true});}
});

test('dispatch fields are coerced, schema-checked and required-gated',{timeout:30000},async()=>{
  const graphsDir=await mkdtemp(resolve(pluginRoot,'output','graphs-'));
  try{
    await installFixtureGraph(graphsDir);
    const entry=(await readGraphCatalog({graphsDir,runtimeRoot})).get('fixture');
    // Missing required intents list the human-readable labels.
    assert.throws(()=>validateDispatchFields(entry,{}),/缺少必填字段：项目名称/);
    assert.throws(()=>validateDispatchFields(entry,{name:'x'}),/Quota/);
    // Chat scalars coerce to the bundle's declared types.
    const {input}=validateDispatchFields(entry,{name:'x',quota:'2',enabled:'false',level:'high',tags:'[]',title:'t',assignee:'a'});
    assert.deepEqual(input,{name:'x',quota:2,enabled:false,level:'high',tags:[],title:'t',assignee:'a'});
    assert.throws(()=>validateDispatchFields(entry,{name:'x',quota:2,enabled:false,level:'mid',tags:[],title:'t',assignee:'a'}),/level/);
    assert.throws(()=>validateDispatchFields(entry,{unknown:'x'}),/未知字段/);
    // Derived fields are page-native: never accepted from chat.
    const derivedEntry={pkg:{content:{plan:{input_schema:{properties:{x:{type:'string'}}},nodes:[]}}}},
      derivedContract={fields:[{name:'x',label:'x',intent:'derived',required:false,type:'string'}]};
    assert.throws(()=>validateDispatchFields({pkg:derivedEntry.pkg,contract:derivedContract},{x:'1'}),/派生/);
  }finally{await rm(graphsDir,{recursive:true,force:true});}
});

test('user-deferred required fields pass the gate, undeclared ones still reject',{timeout:30000},async()=>{
  const graphsDir=await mkdtemp(resolve(pluginRoot,'output','graphs-'));
  try{
    await installFixtureGraph(graphsDir);
    const entry=(await readGraphCatalog({graphsDir,runtimeRoot})).get('fixture');
    // assignee is confirm-intent (required): deferring only it still leaves
    // the other required fields to be collected in chat.
    assert.throws(()=>validateDispatchFields(entry,{},{manualFields:['assignee']}),/缺少必填字段：项目名称/);
    // Declaring every missing required field opens the gate; the deferred
    // field is simply absent from the input the sidebar will prefill.
    const deferredOnly=validateDispatchFields(entry,{name:'x',quota:'2',enabled:'false',level:'high',tags:'[]',title:'t'},{manualFields:['assignee']});
    assert.deepEqual(deferredOnly.input,{name:'x',quota:2,enabled:false,level:'high',tags:[],title:'t'});
    assert.deepEqual(deferredOnly.deferred,[{name:'assignee',label:'Assignee'}]);
    // A field the user deferred but the chat also provided keeps its value.
    assert.equal(validateDispatchFields(entry,{name:'x',quota:2,enabled:false,level:'high',tags:[],title:'t',assignee:'a'},{manualFields:['assignee']}).input.assignee,'a');
    // Deferral is explicit per field: unknown, derived and schema-forced
    // names are refused so the browser never opens on a broken promise.
    assert.throws(()=>validateDispatchFields(entry,{},{manualFields:['nope']}),/nope 未在图中定义/);
    const derivedEntry={pkg:{content:{plan:{input_schema:{properties:{x:{type:'string'},y:{type:'string'}},required:['y']},nodes:[]}}}},
      derivedContract={fields:[{name:'x',label:'x',intent:'derived',required:false,type:'string'},{name:'y',label:'y',intent:'required',required:true,type:'string'}]};
    assert.throws(()=>validateDispatchFields({pkg:derivedEntry.pkg,contract:derivedContract},{},{manualFields:['x']}),/派生/);
    assert.throws(()=>validateDispatchFields({pkg:derivedEntry.pkg,contract:derivedContract},{},{manualFields:['y']}),/顶层输入强制必填/);
  }finally{await rm(graphsDir,{recursive:true,force:true});}
});

test('blanket deferral (defer_missing) defers every absent required field and lists open optionals',{timeout:30000},async()=>{
  const graphsDir=await mkdtemp(resolve(pluginRoot,'output','graphs-'));
  try{
    await installFixtureGraph(graphsDir);
    const entry=(await readGraphCatalog({graphsDir,runtimeRoot})).get('fixture');
    // Every required field absent → every one deferred, the gate passes with
    // an empty input instead of rejecting with a collect-in-chat list.
    const blanket=validateDispatchFields(entry,{},{deferMissing:true});
    assert.deepEqual(blanket.input,{});
    assert.deepEqual(blanket.deferred.map(f=>f.name),['name','quota','enabled','level','tags','title','assignee']);
    // The fixture graph has no optional chat fields → nothing "open".
    assert.deepEqual(blanket.open,[]);
    // Provided values win over the blanket; only the still-missing defer.
    const partial=validateDispatchFields(entry,{name:'x',quota:2,enabled:false,level:'high',tags:[],title:'t'},{deferMissing:true});
    assert.deepEqual(partial.deferred.map(f=>f.name),['assignee']);
    // Per-field and blanket declarations union (title named, rest blanket).
    const union=validateDispatchFields(entry,{name:'x'},{manualFields:['title'],deferMissing:true});
    assert.ok(union.deferred.map(f=>f.name).includes('title'));
    // A field the top-level schema forces stays chat-collectable only, even
    // under a blanket deferral.
    const forcedEntry={pkg:{content:{plan:{input_schema:{properties:{x:{type:'string'},y:{type:'string'}},required:['y']},nodes:[]}}}},
      forcedContract={fields:[{name:'x',label:'x',intent:'required',required:true,type:'string'},{name:'y',label:'y',intent:'required',required:true,type:'string'}]};
    assert.throws(()=>validateDispatchFields({pkg:forcedEntry.pkg,contract:forcedContract},{x:'1'},{deferMissing:true}),/顶层输入强制必填/);
    // Absent optional intents surface as "open" for the sidebar hint; provided
    // ones and non-optional intents never do.
    const optionalEntry={pkg:{content:{plan:{input_schema:{properties:{a:{type:'string'},b:{type:'string'},c:{type:'string'}},required:['a']},nodes:[]}}}},
      optionalContract={fields:[{name:'a',label:'甲',intent:'required',required:true,type:'string'},{name:'b',label:'乙',intent:'optional',required:false,type:'string'},{name:'c',label:'丙',intent:'optional',required:false,type:'string'}]};
    const hinted=validateDispatchFields({pkg:optionalEntry.pkg,contract:optionalContract},{a:'v',c:'w'},{deferMissing:true});
    assert.deepEqual(hinted.deferred,[]);
    assert.deepEqual(hinted.open.map(f=>f.label),['乙']);
  }finally{await rm(graphsDir,{recursive:true,force:true});}
});
