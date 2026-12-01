import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateBindings } from '../runtime/contract.mjs';
import { digest } from '../runtime/package.mjs';
export async function buildCompilerRuntime({workflow,catalog,bindings:bindingsPath,out}) {
  const read=async p=>JSON.parse((await readFile(p,'utf8')).replace(/^\uFEFF/,''));
  const plan=await read(workflow), tools=await read(catalog), bindings=await read(bindingsPath);
  validateBindings(plan,tools,bindings);
  const names=new Set([bindings.identity.tool,...plan.nodes.flatMap(n=>[n.tool,...(n.verify?[n.verify.tool]:[])])]);
  const content={plan,catalog:{tools:tools.tools.filter(t=>names.has(t.name))},bindings};
  const pkg={schema:'mcp.runtime/2',revision:digest(content),content};
  await mkdir(dirname(resolve(out)),{recursive:true});await mkdir(out,{recursive:false});
  await writeFile(join(out,'bundle.json'),JSON.stringify(pkg,null,2)+'\n');
  const implementation=Buffer.concat(await Promise.all(['./build-runtime.mjs','../runtime/contract.mjs'].map(p=>readFile(new URL(p,import.meta.url)).then(bytes=>Buffer.from(bytes.toString('utf8').replaceAll('\r\n','\n'))))));
  const report={schema:'mcp.graph-build/2',workflow_id:plan.id,bundle_revision:pkg.revision,compiler_sha256:digest(implementation),nodes:plan.nodes.map(n=>({id:n.id,type:n.type,tool:n.tool})),validation:'requires_live_acceptance'};
  await writeFile(join(out,'build.json'),JSON.stringify(report,null,2)+'\n');
  return {...report,bundle:join(out,'bundle.json')};
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [workflow,catalog,bindings,out]=process.argv.slice(2);
  if(!out)throw Error('Usage: node compiler/build-runtime.mjs <workflow> <catalog> <bindings> <new-output-dir>');
  console.log(JSON.stringify(await buildCompilerRuntime({workflow,catalog,bindings,out}),null,2));
}
