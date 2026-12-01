// Read-only discovery. The source-derived form is projected to sanitized HTML for
// Compiler; the Agent-reviewed catalog supplies server-template/HTML semantics.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {openGitea} from './session.mjs';
import {collectGraphPage,collectNativeFormSource,responseShape} from '../../adaptation/run.mjs';
import {decodeResponse} from '../../runtime/response.mjs';
import {digest} from '../../runtime/package.mjs';
const out=resolve(process.argv[2]??'output/gitea-inputs');await mkdir(dirname(out),{recursive:true});await mkdir(out,{recursive:false});
const save=(name,value)=>writeFile(join(out,name),JSON.stringify(value,null,2)+'\n');
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage(),c=await openGitea(page),base=`/${c.owner}/${c.repository}`;
 await mkdir(join(out,'rendered'));await writeFile(join(out,'rendered/issue.html'),await collectNativeFormSource(page,'#new-issue'));
 const extraction=spawnSync(process.execPath,[fileURLToPath(new URL('../../compiler/cli.mjs',import.meta.url)),'extract-interfaces','--source',join(out,'rendered'),'--out',join(out,'extraction')],{encoding:'utf8',windowsHide:true});
 if(extraction.status!==0)throw Error(extraction.stderr);console.log(extraction.stdout.trim());
 const extracted=JSON.parse(await readFile(join(out,'extraction/catalog.json'),'utf8'));
 const candidate=extracted.tools.find(t=>t.request?.path===base+'/issues/new');if(!candidate)throw Error('ISSUE_FORM_NOT_EXTRACTED');
 const catalog={tools:[
  {name:'gitea.identity',effect:'read',request:{method:'GET',path:base+'/issues',response:{format:'html',fields:{username:{selector:'.user-menu .header strong',type:'string'}}}}},
  {name:'gitea.issue.read',effect:'read',request:{method:'GET',path:base+'/issues/{index}',response:{format:'html',fields:{index:{selector:'#issue-page-info',attribute:'data-issue-index',type:'integer'},title:{selector:'#issue-title-editor input[name=title]',attribute:'value',type:'string'},content:{selector:'.first .raw-content',type:'string',normalize:'lf'}}}}},
  {name:candidate.name,description:'Create an issue through the original native form and live editor; reviewed against Gitea templates and Go handler.',request:{method:'POST',path:base+'/issues/new',encoding:'form-data',body:{title:{arg:'title'},content:{arg:'content'}},native_fields:{_csrf:{opaque:true},ref:{literal:''},search:{literal:''},label_ids:{literal:''},milestone_id:{literal:'0'},project_id:{literal:'0'},assignee_ids:{literal:''},redirect_after_creation:{literal:''}},response:{format:'json',fields:{index:{pointer:'/redirect',pattern:'^'+base.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'/issues/([0-9]+)$',type:'integer'}}}}}
 ]};
 const from=(from,path='')=>({from,path});
 const form=(id,depends_on)=>({id,type:'form',tool:candidate.name,depends_on,fields:{title:{schema:{type:'string',minLength:1,maxLength:255},intent:'required'},content:{schema:{type:'string'},intent:'confirm'}},input:{title:from('input','/'+id+'_title'),content:from('input','/'+id+'_content')},arguments:{title:from('fields','/title'),content:from('fields','/content')},verify:{tool:'gitea.issue.read',arguments:{index:from('receipt','/index')},pointer:'',equals:{title:'/title',content:'/content'}},output:''});
 const plan={schema:'mcp.workflow/2',id:'gitea.issue-pair',description:'Create a repair issue and a regression acceptance issue. If either description is missing, preserve completed work and ask for human input at that original form.',input_schema:{type:'object',additionalProperties:false,properties:Object.fromEntries(['first_title','first_content','second_title','second_content'].map(k=>[k,{type:'string'}]))},nodes:[{id:'context',type:'read',tool:'gitea.identity',arguments:{},output:''},form('first',['context']),form('second',['first']),{id:'audit',type:'read',tool:'gitea.issue.read',depends_on:['second'],arguments:{index:from('first','/index')},output:''}]};
 const widget={path:['_giteaComboMarkdownEditor'],read:'value',write:'value',container:'.combo-markdown-editor'};
 const items=[];
 for(const n of plan.nodes.filter(n=>n.type==='form'))items.push(await collectGraphPage(page,n.id,{widgets:[{selector:'textarea[name="content"]',widget}]}));
 await page.goto(c.origin+base+'/issues');items.push(await collectGraphPage(page,'context'));
 const href=await page.locator('a[href^="'+base+'/issues/"]').evaluateAll(els=>els.map(el=>el.getAttribute('href')).find(v=>/\/issues\/\d+$/.test(v)));
 if(!href)throw Error('EXISTING_ISSUE_REQUIRED_FOR_READ_ONLY_EVIDENCE');
 await page.goto(c.origin+href);items.push(await collectGraphPage(page,'audit'));
 for(const tool of catalog.tools.filter(t=>t.effect==='read')){
  const path=tool.name==='gitea.identity'?tool.request.path:href;
  const html=await page.evaluate(async path=>{const r=await fetch(path,{cache:'no-store',redirect:'error'});if(!r.ok)throw Error('READ_FAILED');return r.text()},path);
  const data=await page.evaluate(decodeResponse,{text:html,response:tool.request.response});
  items.push({id:'network-'+tool.name,kind:'network',tool:tool.name,method:'GET',path_template:tool.request.path,response_shape:responseShape(data),response_projection:tool.request.response});
 }
 const ranges=[['templates/repo/issue/new_form.tmpl',1,90],['templates/repo/issue/view_title.tmpl',1,42],['templates/repo/issue/view_content.tmpl',40,58],['templates/base/head_navbar.tmpl',125,147],['web_src/js/features/common-fetch-action.ts',1,100],['web_src/js/features/comp/ComboMarkdownEditor.ts',120,132],['web_src/js/features/comp/ComboMarkdownEditor.ts',373,388]];
 for(const [path,start,end] of ranges){const text=(await readFile(new URL('./source/'+path,import.meta.url),'utf8')).replaceAll('\r\n','\n').split('\n').slice(start-1,end).join('\n');items.push({id:'source-'+items.length,kind:'source',path,start,end,text,sha256:digest(text)});}
 await save('workflow.json',plan);await save('catalog.json',catalog);
 await save('evidence.json',{schema:'mcp.graph-evidence/2',plan_sha256:digest(plan),writes:0,items});
 await save('compiler-review.json',{source_extraction:'Full frontend contains unresolved generic fetch wrappers and server templates. Sanitized rendered HTML is additional Compiler input, not a source-only success.',candidate_tool:candidate.name,reviewed_additions:['multipart/native hidden-field constraints','JSON redirect receipt projection','official HTML identity and issue readback','field missing-information policy'],evidence_writes:0});
 console.log(JSON.stringify({out,nodes:plan.nodes.length,evidence_writes:0}));
}finally{await browser.close()}
