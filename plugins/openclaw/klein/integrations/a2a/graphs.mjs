import {readFile,readdir,access,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Ajv} from 'ajv';

// Installed graph catalog for the A2A host. A graph is a directory under
// graphsDir containing bundle.json (the validated runtime package produced by
// this repository's web-app-workflow) and scenario.json (deployment facts:
// targetUrl plus the natural-language task card). Nothing here reads Web App
// source or calls a model — the catalog only exposes the compiled contract so
// the chat side knows which fields to collect before dispatching.
//
// The runtime snapshot is loaded through a dynamic import because it exists
// only after `npm run plugin:pack`; resolving it by path (not a static
// relative import) keeps the plugin source tree valid before packing.

const INTENT_RANK={required:3,confirm:3,optional:1,default:0,derived:-1};
let graphPackageLoader=null;
async function loadGraphPackageFrom(runtimeRoot,bundlePath){
  if(!graphPackageLoader){
    const module=await import(pathToFileURL(join(runtimeRoot,'runtime','package.mjs')).href);
    graphPackageLoader=module.loadGraphPackage;
  }
  return graphPackageLoader(bundlePath);
}

async function readJson(path){
  return JSON.parse((await readFile(path,'utf8')).replace(/^﻿/,''));
}
async function pathExists(path){
  try{await access(path);return true}catch{return false}
}

// Follow input expressions, not coincidental equality of form/input names.
// required describes completion; only input_schema.required gates dispatch.
// Conditional node constraints remain at the node, where Runtime knows which
// branch runs. Nested/composed references retain their usage for inspection.
function inputPaths(expression) {
  if(!expression||typeof expression!=='object')return [];
  if(expression.from==='input')return [expression.path??''];
  return [...Object.values(expression.object??{}),...(expression.array??[])].flatMap(inputPaths);
}
const segments=path=>path===''?[]:path.slice(1).split('/').map(s=>s.replaceAll('~1','/').replaceAll('~0','~'));
function buildContract(pkg,scenario){
  const plan=pkg.content.plan;
  const properties=plan.input_schema?.properties??{};
  const uses=new Map(Object.keys(properties).map(name=>[name,[]]));
  for(const node of plan.nodes??[]){
    for(const [fieldName,field] of Object.entries(node.fields??{})){
      const expression=node.input?.[fieldName];
      for(const path of inputPaths(expression)) {
        const parts=segments(path),names=parts.length?[parts[0]]:Object.keys(properties);
        for(const name of names)uses.get(name)?.push({node:node.id,field:fieldName,path,intent:field.intent,
          conditional:!!node.when,direct:expression?.from==='input'&&parts.length===1,schema:field.schema});
      }
    }
  }
  const labels=new Map((scenario.taskDisplay?.parameters??[]).map(p=>[p.name,p.label??p.name]));
  const fields=Object.entries(properties).map(([name,schema])=>{
    const usage=uses.get(name),intent=usage.reduce((a,u)=>(INTENT_RANK[u.intent]??0)>(INTENT_RANK[a]??0)?u.intent:a,usage[0]?.intent??'optional');
    const constraints=usage.filter(u=>u.direct&&!u.conditional).map(u=>u.schema);
    const enums=[schema,...constraints].filter(s=>Array.isArray(s.enum)).map(s=>s.enum);
    const options=enums.length?enums.reduce((a,b)=>a.filter(v=>b.some(w=>JSON.stringify(v)===JSON.stringify(w)))):undefined;
    const patterns=[...new Set([schema,...constraints].map(s=>s.pattern).filter(p=>typeof p==='string'))];
    const pattern=patterns.length===1?patterns[0]:undefined;
    return {
      name,
      label:labels.get(name)??schema.title??name,
      intent,
      required:usage.some(u=>['required','confirm'].includes(u.intent))||(plan.input_schema.required??[]).includes(name),
      required_at_start:(plan.input_schema.required??[]).includes(name),
      type:Array.isArray(schema.type)?schema.type.join('|'):(schema.type??'any'),
      ...(options?{options:options.map(String)}:{}),
      ...(pattern?{pattern}:{}),
      usages:usage.map(({schema,...use})=>use),
      schema:constraints.length?{allOf:[schema,...constraints]}:schema
    };
  });
  return {
    workflowId:plan.id,
    description:scenario.taskDisplay?.description??plan.description??'',
    done:scenario.taskDisplay?.done??null,
    fields
  };
}

export async function readGraphCatalog({graphsDir,runtimeRoot}){
  const graphs=new Map();
  if(!await pathExists(graphsDir))return graphs;
  for(const entry of (await readdir(graphsDir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
    if(!entry.isDirectory())continue;
    const directory=join(graphsDir,entry.name);
    const scenarioPath=join(directory,'scenario.json');
    const bundlePath=join(directory,'bundle.json');
    if(!await pathExists(scenarioPath)){
      graphs.set(entry.name,{name:entry.name,error:'scenario_missing'});continue;
    }
    try{
      const scenario=await readJson(scenarioPath);
      if(scenario.schema!=='openclaw.graph/1')throw Error('scenario schema must be openclaw.graph/1');
      if(typeof scenario.targetUrl!=='string'||!/^https?:\/\//.test(scenario.targetUrl))throw Error('scenario.targetUrl must be an absolute http(s) URL');
      if(!await pathExists(bundlePath))throw Error('bundle.json missing next to scenario.json');
      const pkg=await loadGraphPackageFrom(runtimeRoot,bundlePath);
      const installedAt=(await stat(scenarioPath)).mtime.toISOString();
      graphs.set(entry.name,{name:entry.name,directory,scenario,pkg,contract:buildContract(pkg,scenario),installedAt});
    }catch(error){
      // A broken graph must not take the host down; it is reported as
      // unloadable so the chat side sees an explicit, fixable condition.
      graphs.set(entry.name,{name:entry.name,error:error.message});
    }
  }
  return graphs;
}

export function catalogView(graphs){
  return [...graphs.values()].map(entry=>entry.error
    ? {name:entry.name,error:entry.error}
    : {
      name:entry.name,
      workflow_id:entry.contract.workflowId,
      description:entry.contract.description,
      target_url:entry.scenario.targetUrl,
      installed_at:entry.installedAt,
      fields:entry.contract.fields.map(({name,label,intent,required,required_at_start,type,options,pattern,usages})=>({
        name,label,intent,required,required_at_start,type,usages,...(options?{options}:{}),...(pattern?{pattern}:{})
      }))
    });
}

function coerceValue(name,schema,value){
  const validator=new Ajv({allErrors:true,strict:false});
  if(validator.validate(schema,value))return value;
  const types=Array.isArray(schema.type)?schema.type:[schema.type];
  const fail=reason=>{throw Error(`字段 ${name} ${reason}`)};
  if(value===null||value===undefined)fail('不接受空值');
  // Never turn empty text, booleans or objects into a business number.
  if(types.includes('number')||types.includes('integer')){
    if(typeof value!=='string'||!value.trim()||!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim()))fail('需要明确的数字，空文本不能视为 0');
    const n=Number(value);
    if(!Number.isFinite(n)||(types.includes('integer')&&!types.includes('number')&&!Number.isInteger(n)))fail('需要数字');
    return n;
  }
  if(types.includes('boolean')){
    if(value==='true'||value==='1'||value===1)return true;
    if(value==='false'||value==='0'||value===0)return false;
    fail('需要布尔值（true/false）');
  }
  if(types.includes('array')||types.includes('object')){
    if(typeof value!=='string')fail('需要合法的结构化值');
    try{return JSON.parse(value)}catch{fail('需要合法 JSON 数组或对象')}
  }
  // In particular, a supplied false/0/null is not stringified into prose.
  return value;
}

// Shape gate before any browser is launched: unknown keys, derived-only
// fields, uncoercible values and missing required intents are rejected here
// so the chat model goes back to the user instead of a half-started session.
// The runtime's own ajv validation at /api/start remains the final gate.
//
// manualFields is the explicit per-field escape hatch for required fields the
// user declared they will fill themselves in the browser; deferMissing is its
// blanket form — the user stated the rest is theirs ("其他信息我自己填"), so
// every still-missing required field counts as deferred at once. Either way a
// declared field may be absent and the dispatch proceeds — the runtime stops
// at the original form with a missing-field handoff, exactly as it already
// does mid-run. Anything not covered must still be collected in chat, so the
// model cannot quietly defer collection the user never agreed to.
export function validateDispatchFields(entry,fields,{manualFields=[],deferMissing=false}={}){
  const schema=entry.pkg.content.plan.input_schema??{};
  const properties=schema.properties??{};
  const ajv=new Ajv({allErrors:true,strict:false});
  const input={};
  for(const [name,value] of Object.entries(fields??{})){
    const property=properties[name];
    if(!property)throw Error(`未知字段 ${name}；可用字段：${Object.keys(properties).join('、')}`);
    const field=entry.contract.fields.find(f=>f.name===name);
    if(field&&field.intent==='derived')throw Error(`字段 ${name} 由页面原生派生，不能从对话传入`);
    const coerced=coerceValue(name,property,value);
    const validate=ajv.compile(field?.schema??property);
    if(!validate(coerced))throw Error(`字段 ${name} 不符合要求：${validate.errors.map(e=>e.message).join('; ')}`);
    input[name]=coerced;
  }
  const manual=new Set();
  for(const name of manualFields){
    const field=entry.contract.fields.find(f=>f.name===name);
    if(!field)throw Error(`manual_fields 中的字段 ${name} 未在图中定义；可用字段：${entry.contract.fields.map(f=>f.name).join('、')}`);
    if(field.intent==='derived')throw Error(`字段 ${name} 由页面原生派生，无需任何一方填写，不能列入 manual_fields`);
    // The engine re-validates the whole input against input_schema at start;
    // a field the schema itself forces cannot be deferred to the browser.
    if(Array.isArray(schema.required)&&schema.required.includes(name))throw Error(`字段 ${name} 被该图顶层输入强制必填，无法延迟到浏览器填写，仍需在对话中收集`);
    manual.add(name);
  }
  // Blanket deferral expands to exactly the required fields still absent:
  // provided values win, per-field declarations carry over, and a field the
  // top-level schema itself forces stays chat-collectable only.
  if(deferMissing){
    for(const field of entry.contract.fields){
      if(!field.required||input[field.name]!==undefined||manual.has(field.name))continue;
      if(Array.isArray(schema.required)&&schema.required.includes(field.name))
        throw Error(`字段 ${field.label} 被该图顶层输入强制必填，无法延迟到浏览器填写，仍需在对话中收集`);
      manual.add(field.name);
    }
  }
  const missing=entry.contract.fields.filter(f=>f.required&&input[f.name]===undefined&&!manual.has(f.name)).map(f=>f.label);
  if(missing.length)throw Error(`缺少必填字段：${missing.join('、')}。请先在对话中向用户收集；仅当用户明确表示要自己在浏览器中填写时才可派发（点名某字段用 manual_fields，概括性自填用 defer_missing）。`);
  // What the readiness surfaces should tell the user: deferred = fields the
  // user promised to fill (blanket covers required ones, per-field may name
  // optional ones); open = optional fields absent from this dispatch that the
  // user may still fill by hand. Open fields never block, and default/derived
  // intents stay out of both lists.
  const deferred=entry.contract.fields.filter(f=>manual.has(f.name)&&input[f.name]===undefined).map(f=>({name:f.name,label:f.label}));
  const open=entry.contract.fields.filter(f=>f.intent==='optional'&&input[f.name]===undefined).map(f=>({name:f.name,label:f.label}));
  return {input,deferred,open};
}
