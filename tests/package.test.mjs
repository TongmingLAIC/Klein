import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,writeFile,mkdir,mkdtemp } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { buildCompilerRuntime } from '../compiler/build-runtime.mjs';
import { installRuntime } from '../compiler/install-runtime.mjs';
import { loadGraphPackage } from '../runtime/package.mjs';
import { startRuntime } from '../runtime/server.mjs';
import { graphFixture } from './fixtures/graph-app.mjs';
async function inputs(mutate=()=>{}) {
  await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/package-')),content=graphFixture().content;mutate(content);
  for(const [name,value] of Object.entries(content))await writeFile(join(dir,name+'.json'),JSON.stringify(value));
  return {dir,content,options:{workflow:join(dir,'plan.json'),catalog:join(dir,'catalog.json'),bindings:join(dir,'bindings.json'),out:join(dir,'built')}};
}
test('the sole builder and installer preserve all nodes and verify the installed package',async()=>{
  const f=await inputs(),report=await buildCompilerRuntime(f.options);assert.equal(report.nodes.length,4);
  const installed=await installRuntime(f.options.out,{targetRoot:join(f.dir,'installed')});const bundle=loadGraphPackage(installed.bundle);
  assert.deepEqual(bundle.content.plan,f.content.plan);assert.equal(bundle.revision,report.bundle_revision);
  await assert.rejects(installRuntime(f.options.out,{targetRoot:join(f.dir,'installed')}),/ALREADY_INSTALLED/);
  await installRuntime(f.options.out,{targetRoot:join(f.dir,'installed'),replace:true});
  const build=JSON.parse(await readFile(join(f.options.out,'build.json'),'utf8'));build.bundle_revision='tampered';await writeFile(join(f.options.out,'build.json'),JSON.stringify(build));
  await assert.rejects(installRuntime(f.options.out,{targetRoot:join(f.dir,'other')}),/PACKAGE_MISMATCH/);
});
for(const [name,mutate,error] of [
  ['unsafe package ID',c=>c.plan.id='..',/WORKFLOW_ID/],
  ['unsupported protocol',c=>c.plan.schema='unsupported.workflow/0',/GRAPH_VERSION/],
  ['cyclic task',c=>c.plan.nodes[0].depends_on=['task'],/CYCLIC/],
  ['unbound API argument',c=>delete c.plan.nodes[2].arguments.body,/UNBOUND_TOOL_ARGUMENT/],
  ['unverified field',c=>delete c.plan.nodes[2].verify.equals.title,/VERIFY_ALL_FIELDS_REQUIRED/],
  ['invalid default',c=>{c.plan.nodes[1].fields.quota.intent='default';c.plan.nodes[1].fields.quota.default='text';},/INVALID_DEFAULT/],
  ['undeclared field binding',c=>c.bindings.nodes.task.fields.unexpected={selector:'#extra',codec:'string'},/FIELD_BINDING_MISMATCH/]
])test(`builder rejects ${name} before producing an executable package`,async()=>{
  const f=await inputs(mutate);await assert.rejects(buildCompilerRuntime(f.options),error);await assert.rejects(readFile(join(f.options.out,'bundle.json')),{code:'ENOENT'});
});
test('Runtime requires an explicit package instead of selecting an application fallback',async()=>{
  await assert.rejects(startRuntime({targetUrl:'http://localhost:1'}),/COMPILER_BUNDLE_REQUIRED/);
});
