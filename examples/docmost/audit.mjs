// Independent read-only PostgreSQL oracle. Never imported by Runtime.
import { readFile,writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const directory=process.argv[2];if(!directory)throw Error('Usage: node examples/docmost/audit.mjs <acceptance-directory>');
const summary=JSON.parse(await readFile(join(directory,'summary.json'),'utf8')),expected=[],markers=[];
for(const item of summary.results) {
  const report=JSON.parse(await readFile(join(directory,item.mode+'.json'),'utf8'));assert.equal(report.status,'passed');markers.push(report.marker);
  const rows=Object.entries(report.outputs??{}).filter(([id])=>['first','second'].includes(id)).map(([,value])=>value);
  rows.push(...report.correlated_records??[]);
  for(const row of rows)expected.push(Object.fromEntries(['id','name','slug','description'].map(key=>[key,row[key]])));
}
assert.ok(markers.every(marker=>/^[A-Za-z0-9]+$/.test(marker)));
const query=`BEGIN READ ONLY; SELECT coalesce(json_agg(t),'[]'::json) FROM (SELECT id,name,slug,description FROM spaces WHERE ${markers.map(marker=>"name LIKE '"+marker+"%'").join(' OR ')}) t; ROLLBACK;`;
const command=process.env.DOCMOST_AUDIT_COMMAND_FILE?JSON.parse(await readFile(process.env.DOCMOST_AUDIT_COMMAND_FILE,'utf8')):
  {executable:'docker',args:['compose','-f','examples/docmost/deploy/compose.yaml','exec','-T','db','psql','-X','-q','-A','-t','-v','ON_ERROR_STOP=1','-U','docmost','-d','docmost']};
const result=spawnSync(command.executable,command.args,{input:query,encoding:'utf8',windowsHide:true,timeout:30000});if(result.error||result.status!==0)throw Error('DATABASE_AUDIT_FAILED');
const records=JSON.parse(result.stdout),sort=rows=>rows.sort((a,b)=>a.name.localeCompare(b.name));assert.deepEqual(sort(records),sort(expected));
assert.equal(records.length,summary.total_creates);
await writeFile(join(directory,'database-audit.json'),JSON.stringify({source:'independent read-only PostgreSQL',records,matches_reported_records:true},null,2)+'\n');console.log(JSON.stringify({records:records.length,matches:true}));
