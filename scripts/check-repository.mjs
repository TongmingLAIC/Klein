import assert from 'node:assert/strict';
import { readdir, readFile, lstat, access } from 'node:fs/promises';
import { resolve, join, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadGraphPackage } from '../runtime/package.mjs';
import { validateGraphProposal } from '../adaptation/run.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const ignored = new Set(['node_modules', '.git', '.local', 'output', '__pycache__']);
// Git-ignored local directories: generated plugin artifacts (runtime snapshot,
// installed graphs, build output) are install copies like runtime/installed,
// and plugins/dsh/sites holds private site-packs whose bundles are not part of
// the repository. None of them are source, so none of them are checked.
const generated = [
  join(root,'runtime','installed'),
  join(root,'plugins','openclaw','klein','runtime'),
  join(root,'plugins','openclaw','klein','graphs'),
  join(root,'plugins','openclaw','klein','dist'),
  join(root,'plugins','dsh','sites'),
  join(root,'plugins','dsh','showcase')
];
async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(dir, entry.name), stat = await lstat(path);
    if (generated.includes(path)) continue;
    assert.ok(!stat.isSymbolicLink(), 'External link/junction: ' + path);
    if (entry.isDirectory()) files.push(...await walk(path)); else files.push(path);
  }
  return files;
}
const files = await walk(root), errors = [];
for (const path of files) {
  const rel = relative(root, path).replaceAll('\\', '/');
  if (rel === '.gitmodules') errors.push('Submodules are not allowed');
  // App snapshot is deliberately analysis-only; it is not an independently buildable app checkout.
  if (/^examples\/[^/]+\/source\//.test(rel)) continue;
  if (!/\.(md|mjs|js|json|py)$/.test(path)) continue;
  const text = await readFile(path, 'utf8');
  if (/\.(mjs|js)$/.test(path)) {
    for (const match of text.matchAll(/(?:from\s*|import\s*)['"](\.[^'"]+)['"]/g)) {
      const dependency = resolve(dirname(path), match[1]);
      if (!(await access(dependency).then(() => true, () => false))) errors.push(`Missing import ${rel}: ${match[1]}`);
      if (rel.startsWith('runtime/') && /[\\/](compiler|adaptation)[\\/]/.test(dependency)) errors.push('Runtime imports build-time code: ' + rel);
    }
  }
  if (path.endsWith('.md')) for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^[a-z]+:/i.test(target)) continue;
    const local = resolve(dirname(path), decodeURIComponent(target));
    if (!(await access(local).then(() => true, () => false))) errors.push(`Broken link ${rel}: ${target}`);
  }
}
const json = async path => JSON.parse(await readFile(join(root, path), 'utf8'));
const examples=(await readdir(join(root,'examples'),{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>e.name).sort();
let sourceFiles=0;
// One example may host several verified tasks in subdirectories (e.g. examples/<app>/<task>)
// sharing a source snapshot; single-task examples keep files at the example root.
const taskDirs=[];
for(const example of examples) {
const base='examples/'+example;
const manifest = await json(base+'/source-manifest.json');sourceFiles+=Object.keys(manifest.files).length;
for (const [file, expected] of Object.entries(manifest.files)) {
  const bytes = (await readFile(join(root, base,'source', file), 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, file);
}
if(await access(join(root,base,'package/bundle.json')).then(()=>true,()=>false))taskDirs.push(base);
else for(const entry of (await readdir(join(root,base),{withFileTypes:true})).filter(e=>e.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))
  if(await access(join(root,base,entry.name,'package/bundle.json')).then(()=>true,()=>false))taskDirs.push(base+'/'+entry.name);
assert.ok(taskDirs.some(dir=>dir===base||dir.startsWith(base+'/')),'No task package in example: '+base);
}
for(const base of taskDirs) {
const graph = loadGraphPackage(join(root, base,'package/bundle.json'));
assert.deepEqual(graph.content.plan, await json(base+'/workflow.json'));
assert.deepEqual(graph.content.catalog, await json(base+'/catalog.json'));
assert.deepEqual(validateGraphProposal(await json(base+'/evidence/proposal.json'), graph.content.plan, graph.content.catalog,
  await json(base+'/evidence/evidence.json')), graph.content.bindings);
assert.deepEqual(graph.content.bindings, await json(base+'/bindings.json'));
const build=await json(base+'/package/build.json');
assert.equal(build.bundle_revision,graph.revision);
}
for(const retired of ['compiler/build-graph.mjs','compiler/package-runtime.mjs','compiler/fcompiler/runtime_workflow.py',
  'adaptation/graph.mjs','adaptation/codex-gateway.mjs','runtime/runtime.mjs','runtime/submitted-form-workflow.mjs','runtime/compiler-workflows',
  'runtime/graph','runtime/graphs','runtime/contracts','examples/docmost/graph','docs/GRAPH_WORKFLOW.md']) {
  assert.equal(await access(join(root,retired)).then(()=>true,()=>false),false,'Retired entrypoint remains: '+retired);
}
// One shipped bundle per verified task; installed copies remain ignored local output.
assert.deepEqual(files.filter(path=>path.endsWith('bundle.json')).map(path=>relative(root,path).replaceAll('\\','/')).sort(),taskDirs.map(dir=>dir+'/package/bundle.json'));
assert.deepEqual(errors, []);
console.log(JSON.stringify({ checked_files: files.length, source_files: sourceFiles, examples, tasks: taskDirs, local_imports_and_links: 'passed', compiler_bundle_and_evidence: 'passed', runtime_build_time_imports: 0 }));
