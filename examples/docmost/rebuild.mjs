// Source extraction -> reviewed graph + saved proposal -> the same Runtime package.
// This replays existing evidence, and does not claim new model or live acceptance.
import { spawnSync } from 'node:child_process';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { resolve,join,dirname } from 'node:path';
import assert from 'node:assert/strict';
import { validateGraphProposal } from '../../adaptation/run.mjs';
import { buildCompilerRuntime } from '../../compiler/build-runtime.mjs';
const out=process.argv[2];if(!out)throw Error('Usage: node examples/docmost/rebuild.mjs <new-output-directory>');
await mkdir(dirname(resolve(out)),{recursive:true});await mkdir(out,{recursive:false});
const extraction=join(out,'extraction');
const result=spawnSync(process.execPath,['compiler/cli.mjs','extract-interfaces','--source','examples/docmost/source','--out',extraction],{stdio:'inherit',windowsHide:true});
if(result.error||result.status!==0)throw Error('COMPILER_FAILED');
const read=async file=>JSON.parse(await readFile(file,'utf8'));
const selected=await read('examples/docmost/catalog.json'),fresh=await read(join(extraction,'catalog.json'));
for(const tool of selected.tools){const found=fresh.tools.find(t=>t.name===tool.name);assert.ok(found,'Selected tool was not extracted: '+tool.name);assert.deepEqual(found.request,tool.request);assert.deepEqual(found.inputSchema,tool.inputSchema);}
const plan=await read('examples/docmost/workflow.json');
const bindings=validateGraphProposal(await read('examples/docmost/evidence/proposal.json'),plan,selected,await read('examples/docmost/evidence/evidence.json'));
await writeFile(join(out,'bindings.json'),JSON.stringify(bindings,null,2)+'\n');
const built=await buildCompilerRuntime({workflow:'examples/docmost/workflow.json',catalog:'examples/docmost/catalog.json',bindings:join(out,'bindings.json'),out:join(out,'package')});
console.log(JSON.stringify({status:'saved_proposal_revalidated_requires_live_acceptance',extracted_tools:fresh.tools.length,model_calls:0,bundle_revision:built.bundle_revision}));
