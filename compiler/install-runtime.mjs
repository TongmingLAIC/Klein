// Install a validated data package. Stop sessions before explicitly replacing it.
import { cp, readFile, mkdir, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraphPackage } from '../runtime/package.mjs';
export async function installRuntime(directory,{replace=false,targetRoot=fileURLToPath(new URL('../runtime/installed/',import.meta.url))}={}) {
  const pkg=resolve(directory),report=JSON.parse(await readFile(join(pkg,'build.json'),'utf8'));
  const bundle=loadGraphPackage(join(pkg,'bundle.json')),id=bundle.content.plan.id;
  if(report.schema!=='mcp.graph-build/2'||report.workflow_id!==id||report.bundle_revision!==bundle.revision)throw Error('PACKAGE_MISMATCH');
  const target=join(targetRoot,id);
  if(await access(join(target,'bundle.json')).then(()=>true,()=>false)&&!replace)throw Error('ALREADY_INSTALLED: stop Runtime and review before --replace');
  await mkdir(target,{recursive:true});
  for(const name of ['bundle.json','build.json'])await cp(join(pkg,name),join(target,name));
  return {workflow_id:id,bundle:join(target,'bundle.json'),validation:'requires_live_acceptance'};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [directory,flag]=process.argv.slice(2);
  if(!directory||(flag&&flag!=='--replace'))throw Error('Usage: node compiler/install-runtime.mjs <package-directory> [--replace]');
  console.log(JSON.stringify(await installRuntime(directory,{replace:flag==='--replace'}),null,2));
}
