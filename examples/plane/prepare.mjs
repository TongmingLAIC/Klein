// The Agent-reviewed task/catalog supplements static extraction's unresolved
// inherited service calls. All page/network evidence below is read-only.
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {chromium} from 'playwright';
import {openPlane} from './session.mjs';
import {collectGraphPage,responseShape} from '../../adaptation/run.mjs';
import {digest} from '../../runtime/package.mjs';
import {extractPlane} from './extract.mjs';
const out=resolve(process.argv[2]??'output/plane-inputs');await mkdir(dirname(out),{recursive:true});await mkdir(out,{recursive:false});
const save=(name,value)=>writeFile(join(out,name),JSON.stringify(value,null,2)+'\n');
const extraction=await extractPlane(join(out,'extraction'));
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage(),c=await openPlane(page),base=`/api/workspaces/${c.workspace}/projects/`;
 const catalog={tools:[{name:'plane.identity',effect:'read',request:{method:'GET',path:'/api/users/me/'}},
  {name:'plane.project.create',request:{method:'POST',path:base,body:{arg:'body'}}},
  {name:'plane.project.read',effect:'read',request:{method:'GET',path:base+'{projectId}/'}},
  {name:'plane.cycle.create',request:{method:'POST',path:base+'{projectId}/cycles/',body:{arg:'body'}}},
  {name:'plane.cycle.read',effect:'read',request:{method:'GET',path:base+'{projectId}/cycles/{cycleId}/'}}]};
 const field=(schema,intent,extra={})=>({schema,intent,...extra}),from=(from,path='')=>({from,path});
 const projectFields={name:field({type:'string',minLength:1,maxLength:255},'required'),identifier:field({type:'string',minLength:1,maxLength:10,pattern:'^[A-Z0-9]+$'},'required'),description:field({type:'string'},'confirm'),cover_image_url:field({type:'null'},'default',{default:null}),logo_props:field({type:'object'},'derived'),network:field({type:'integer',enum:[2]},'default',{default:2}),project_lead:field({type:'null'},'default',{default:null})};
 const cycleFields={name:field({type:'string',minLength:1,maxLength:255},'required'),description:field({type:'string'},'confirm'),start_date:field({type:'null'},'default',{default:null}),end_date:field({type:'null'},'default',{default:null}),project_id:field({type:'string',minLength:1},'required')};
 const plan={schema:'mcp.workflow/2',id:'plane.project-cycle',description:'Create a project with no cover or lead and default visibility, then a draft cycle in that new project. Missing cycle objective requires handoff; supplied objective completes automatically.',input_schema:{type:'object',additionalProperties:false,properties:Object.fromEntries(['project_name','project_identifier','project_description','cycle_name','cycle_description'].map(k=>[k,{type:'string'}]))},nodes:[
  {id:'context',type:'read',tool:'plane.identity',arguments:{},output:''},
  {id:'project',type:'form',tool:'plane.project.create',depends_on:['context'],fields:projectFields,input:{name:from('input','/project_name'),identifier:from('input','/project_identifier'),description:from('input','/project_description')},arguments:{body:from('fields')},verify:{tool:'plane.project.read',arguments:{projectId:from('receipt','/id')},pointer:'',equals:Object.fromEntries(Object.keys(projectFields).map(k=>[k,'/'+k]))}},
  {id:'cycle',type:'form',tool:'plane.cycle.create',depends_on:['project'],fields:cycleFields,input:{name:from('input','/cycle_name'),description:from('input','/cycle_description'),project_id:from('project','/id')},arguments:{projectId:from('project','/id'),body:from('fields')},verify:{tool:'plane.cycle.read',arguments:{projectId:from('project','/id'),cycleId:from('receipt','/id')},pointer:'',equals:Object.fromEntries(Object.keys(cycleFields).map(k=>[k,'/'+k]))}},
  {id:'audit',type:'read',tool:'plane.cycle.read',depends_on:['cycle'],arguments:{projectId:from('project','/id'),cycleId:from('cycle','/id')},output:''}
 ]};
 const items=[await collectGraphPage(page,'context')];
 await page.locator('button[data-ph-element="create_project_header_button"]').click();await page.locator('#name').waitFor();
 items.push(await collectGraphPage(page,'project',{entrances:['button[data-ph-element="create_project_header_button"]'],formStates:[{form:'form',fields:['cover_image_url','logo_props','network','project_lead']}]}));
 const read=async path=>page.evaluate(async path=>{const r=await fetch(path,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(60000)});if(!r.ok)throw Error('READ_HTTP_'+r.status);return r.json()},path);
 const projects=await read(base);let existingProject,existingCycle;
 for(const p of projects){const cycles=await read(base+p.id+'/cycles/');const rows=Array.isArray(cycles)?cycles:cycles.results??[];if(rows.length){existingProject=p;existingCycle=rows[0];break;}}
 if(!existingCycle)throw Error('EXISTING_CYCLE_REQUIRED_FOR_READ_ONLY_EVIDENCE');
 await page.goto(`${c.origin}/${c.workspace}/projects/${existingProject.id}/cycles/`,{timeout:60000});
 await page.getByRole('button',{name:'Add cycle',exact:true}).click({timeout:60000});await page.locator('form input[name=name]').waitFor();
 items.push(await collectGraphPage(page,'cycle',{entrances:['button:has-text("Add cycle")'],formStates:[{form:'form',fields:['start_date','end_date','project_id']}]}));
 await page.goto(`${c.origin}/${c.workspace}/projects/${existingProject.id}/cycles/${existingCycle.id}/`,{timeout:60000});items.push(await collectGraphPage(page,'audit'));
 for(const name of ['plane.identity','plane.project.read','plane.cycle.read']){
  const tool=catalog.tools.find(t=>t.name===name),path=tool.request.path.replace('{projectId}',existingProject.id).replace('{cycleId}',existingCycle.id),data=await read(path);
  items.push({id:'network-'+name,kind:'network',tool:name,method:'GET',path_template:tool.request.path,response_shape:responseShape(data)});
 }
 const sources=[['apps/web/core/components/projects/create/root.tsx',35,112],['apps/web/core/components/projects/create/utils.ts',1,50],['apps/web/core/components/project/create/common-attributes.tsx',35,165],['apps/web/core/components/cycles/form.tsx',27,190],['apps/web/core/components/cycles/modal.tsx',42,70],['apps/web/core/components/cycles/modal.tsx',115,164],['apps/web/core/services/project/project.service.ts',20,71],['apps/web/core/services/cycle.service.ts',90,116],['apps/web/core/services/user.service.ts',51,64],['apps/web/core/services/api.service.ts',1,75]];
 for(const [path,start,end] of sources){const text=(await readFile(new URL('./source/'+path,import.meta.url),'utf8')).replaceAll('\r\n','\n').split('\n').slice(start-1,end).join('\n');items.push({id:'source-'+items.length,kind:'source',path,start,end,text,sha256:digest(text)});}
 await save('workflow.json',plan);await save('catalog.json',catalog);await save('evidence.json',{schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),writes:0,items});
 await save('compiler-review.json',{status:'agent_reviewed_catalog_required',source_revision:'37a15d99231042b3ff5a4401fed479fdbec9effe',static_extraction:extraction,reviewed_tools:catalog.tools.map(t=>({name:t.name,request:t.request})),review:'Selected inherited APIService calls reviewed against original project/cycle/user services. No claim that zero-tool static extraction generated this catalog.',policies:'No cover upload, no lead, unchanged default visibility and random original logo; draft cycle dates are null. Description is confirm, not silently optional.',evidence_writes:0});
 console.log(JSON.stringify({out,nodes:4,evidence_writes:0}));
}finally{await browser.close()}
