// Build inputs and collect fresh read-only evidence for the generic graph path.
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { join,resolve,dirname } from 'node:path';
import { chromium } from 'playwright';
import { openDocmost } from './session.mjs';
import { collectGraphPage,responseShape } from '../../adaptation/run.mjs';
import { digest } from '../../runtime/package.mjs';
const out=resolve(process.argv[2]??'output/docmost-graph-inputs');await mkdir(dirname(out),{recursive:true});await mkdir(out,{recursive:false});
const read=async path=>JSON.parse(await readFile(new URL(path,import.meta.url),'utf8'));
const full=process.argv[3]?JSON.parse(await readFile(resolve(process.argv[3]),'utf8')):await read('./catalog.json');
const select=path=>structuredClone(full.tools.find(t=>t.request.path===path));
const create=select('/api/spaces/create'),info=select('/api/spaces/info'),me=select('/api/users/me');info.effect='read';me.effect='read';
const catalog={tools:[create,info,me]};
const from=(from,path='')=>({from,path});
const fields={name:{schema:{type:'string',minLength:2,maxLength:100},intent:'required'},slug:{schema:{type:'string',minLength:2,maxLength:100,pattern:'^[a-zA-Z0-9][a-zA-Z0-9_-]*$'},intent:'derived'},description:{schema:{type:'string',maxLength:500},intent:'confirm'}};
const form=(id,depends_on)=>({id,type:'form',tool:create.name,depends_on,fields,input:{name:from('input','/'+id+'_name'),description:from('input','/'+id+'_description')},arguments:{body:from('fields')},verify:{tool:info.name,arguments:{body_spaceId:from('receipt','/data/id')},pointer:'/data',equals:{name:'/name',slug:'/slug',description:'/description'}},output:''});
const plan={schema:'mcp.workflow/2',id:'docmost.two-spaces',description:'Read current context, create first space, create second space, read the first again. Missing description on either form requires handoff.',input_schema:{type:'object',additionalProperties:false,properties:Object.fromEntries(['first_name','first_description','second_name','second_description'].map(k=>[k,{type:'string'}]))},nodes:[
  {id:'context',type:'read',tool:me.name,arguments:{},output:'/data/workspace/id'},
  form('first',['context']),form('second',['first']),
  {id:'audit',type:'read',tool:info.name,depends_on:['second'],arguments:{body_spaceId:from('first','/id')},output:'/data'}
]};
await writeFile(join(out,'workflow.json'),JSON.stringify(plan,null,2)+'\n');await writeFile(join(out,'catalog.json'),JSON.stringify(catalog,null,2)+'\n');
const browser=await chromium.launch({headless:true});
try {
  const page=await browser.newPage();await openDocmost(page);
  const items=[];
  for(const node of plan.nodes)items.push(await collectGraphPage(page,node.id,{entrances:node.type==='form'?['button:has-text("Create space")']:[]}));
  for(const path of ['apps/client/src/features/space/components/create-space-form.tsx','apps/client/src/features/space/components/create-space-modal.tsx','apps/client/src/features/space/services/space-service.ts','apps/client/src/features/user/services/user-service.ts']) {
    const text=(await readFile(new URL('./source/'+path,import.meta.url),'utf8')).replaceAll('\r\n','\n');items.push({id:'source-'+items.length,kind:'source',path,text,sha256:digest(text)});
  }
  if(!process.env.DOCMOST_READ_SPACE_ID)throw Error('DOCMOST_READ_SPACE_ID_REQUIRED: existing readable space, no calibration write');
  for(const tool of [me,info]) {
    const data=await page.evaluate(async({path,id})=>{const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(id?{spaceId:id}:{})});if(!r.ok)throw Error('READ_FAILED');return r.json();},{path:tool.request.path,id:tool===info?process.env.DOCMOST_READ_SPACE_ID:null});
    items.push({id:'network-'+tool.name,kind:'network',tool:tool.name,method:'POST',path_template:tool.request.path,response_shape:responseShape(data)});
  }
  await writeFile(join(out,'evidence.json'),JSON.stringify({schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),writes:0,items},null,2)+'\n');
  console.log(JSON.stringify({out,nodes:plan.nodes.length,tools:catalog.tools.length,evidence_writes:0}));
}finally{await browser.close();}
