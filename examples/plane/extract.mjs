import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
export async function extractPlane(out) {
 const result=spawnSync(process.execPath,[fileURLToPath(new URL('../../compiler/cli.mjs',import.meta.url)),'extract-interfaces','--source',fileURLToPath(new URL('./source',import.meta.url)),'--out',out],{encoding:'utf8',windowsHide:true,timeout:180000});
 if(result.error||result.status!==0)throw Error('PLANE_EXTRACTION_FAILED (exit '+result.status+'): '+(result.error?.message??(result.stderr||result.stdout).slice(-2000)));
 const interfaces=JSON.parse(await readFile(join(out,'interfaces.json'),'utf8')).interfaces;
 const catalog=JSON.parse(await readFile(join(out,'catalog.json'),'utf8'));
 return {interfaces:interfaces.length,partial:interfaces.filter(i=>i.status==='partial').length,callable_tools:catalog.tools.length};
}
