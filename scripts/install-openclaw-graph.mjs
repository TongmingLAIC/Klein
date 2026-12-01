import {cp,mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadGraphPackage} from '../runtime/package.mjs';

// Install an example's compiled run package as an OpenClaw plugin graph.
// This is the only bridge between the repository chain (Compiler →
// Adaptation → validated bundle) and the plugin: the graph directory carries
// the bundle plus deployment facts (targetUrl, natural-language task card).
// The graphs directory is local install output — never committed.
//
// Usage: npm run graph:install -- examples/gitea --target http://127.0.0.1:3000/

const root=fileURLToPath(new URL('../',import.meta.url));
const plugin=join(root,'plugins','openclaw','klein');

// Natural-language task cards mirror each example launcher's wording so the
// sidebar shows the same text the in-repository demo shows. An unknown
// example falls back to the plan description and schema titles.
const TASK_DISPLAY={
  docmost:{description:'在左侧 Docmost 页面依次创建两个空间，再回读第一个空间确认结果。缺少描述的空间会保留已填写的表单，等你补充后继续。',
    parameters:[{name:'first_name',label:'第一个空间名称'},{name:'first_description',label:'第一个空间描述'},{name:'second_name',label:'第二个空间名称'},{name:'second_description',label:'第二个空间描述'}],
    done:'两个空间已创建，第一个空间回读核对通过。'},
  gitea:{description:'在左侧 Gitea 页面创建一个修复 issue 和一个回归验收 issue。缺少描述时保留已完成的内容，在原表单等你补充后继续。',
    parameters:[{name:'first_title',label:'修复 issue 标题'},{name:'first_content',label:'修复 issue 描述'},{name:'second_title',label:'回归 issue 标题'},{name:'second_content',label:'回归 issue 描述'}],
    done:'两个 issue 已创建，官方回读核对通过。'},
  plane:{description:'在左侧 Plane 页面创建一个项目（默认可见性），再在其中创建第一个交付周期。周期缺少目标时会保留已填写的表单，等你补充后继续。',
    parameters:[{name:'project_name',label:'项目名称'},{name:'project_identifier',label:'项目标识'},{name:'project_description',label:'项目描述'},{name:'cycle_name',label:'周期名称'},{name:'cycle_description',label:'周期目标'}],
    done:'项目与交付周期已创建，官方回读核对通过。'},
};

const args=process.argv.slice(2);
const flag=name=>{const index=args.indexOf(`--${name}`);return index>=0?args[index+1]:undefined};
const exampleArg=args.find(arg=>!arg.startsWith('--'))??'';
// Examples/<site>/<task> resolves to <site>-<task>; single-level examples keep their name.
const segments=exampleArg.replaceAll('\\','/').replace(/\/+$/,'').split('/').filter(Boolean);
const example=(segments.length>=2&&segments.at(-2)!=='examples'?`${segments.at(-2)}-${segments.at(-1)}`:segments.at(-1))?.toLowerCase();
const usage='用法：npm run graph:install -- <examples/目录名> [--name 图名] [--target http://host/path]';
if(!example){console.error(usage);process.exit(1);}
const name=(flag('name')??example).toLowerCase();
const targetUrl=flag('target');
if(!targetUrl||!/^https?:\/\//.test(targetUrl)){console.error(`--target 缺失或不是 http(s) 地址（应为任务页面，即登录后可达的页面 URL）。\n${usage}`);process.exit(1);}

const bundleSource=join(root,...segments,'package','bundle.json');
let pkg;
try{pkg=loadGraphPackage(bundleSource);} // validates schema, revision digest and bindings
catch(error){console.error(`读取 ${bundleSource} 失败：${error.message}\n${usage}`);process.exit(1);}
const plan=pkg.content.plan;
const taskDisplay=TASK_DISPLAY[example]??{
  description:plan.description??'',
  parameters:Object.entries(plan.input_schema?.properties??{}).map(([fieldName,schema])=>({name:fieldName,label:schema.title??fieldName})),
  done:null
};
const directory=join(plugin,'graphs',name);
await mkdir(directory,{recursive:true});
await cp(bundleSource,join(directory,'bundle.json'));
const scenario={schema:'openclaw.graph/1',name,targetUrl,taskDisplay,
  workflow:{id:plan.id,bundle_revision:pkg.revision},source:{example,installed_at:new Date().toISOString()}};
await writeFile(join(directory,'scenario.json'),JSON.stringify(scenario,null,2)+'\n','utf8');
console.log(JSON.stringify({scope:'openclaw_graph_install',graph:name,example,targetUrl,workflow:plan.id,bundle_revision:pkg.revision,directory,note:' graphs/ 为本机安装目录（gitignore），只含编译产物；浏览器登录档案按 targetUrl 的 origin 共享，位于插件数据目录 output/a2a/profiles/ 下，同一应用的所有图复用同一份登录态。',passed:true}));
