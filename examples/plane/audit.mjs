// Independent read-only PostgreSQL, never loaded by Runtime.
import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {configuration} from './session.mjs';
const directory=resolve(process.argv[2]),c=await configuration(),summary=JSON.parse(await readFile(join(directory,'summary.json'),'utf8'));
if(!process.env.PLANE_AUDIT_COMMAND_FILE)throw Error('PLANE_AUDIT_COMMAND_FILE_REQUIRED');
const command=JSON.parse(await readFile(process.env.PLANE_AUDIT_COMMAND_FILE,'utf8'));
assert.match(c.workspace,/^[A-Za-z0-9_-]+$/);const reports=[];
for(const r of summary.results)reports.push(JSON.parse(await readFile(join(directory,r.mode+'.json'),'utf8')));
for(const r of reports)assert.match(r.marker,/^P[A-F0-9]{8}$/);
const where=`p.identifier IN (${reports.map(r=>"'"+r.marker+"'").join(',')}) AND w.slug='${c.workspace}'`;
const sql=`BEGIN READ ONLY;
SELECT json_build_object('projects',(SELECT coalesce(json_agg(t),'[]'::json) FROM (SELECT p.id,p.name,p.identifier,p.description,p.logo_props,p.network,p.project_lead_id AS project_lead,p.cover_image,p.cover_image_asset_id FROM projects p JOIN workspaces w ON w.id=p.workspace_id WHERE ${where}) t),
'cycles',(SELECT coalesce(json_agg(t),'[]'::json) FROM (SELECT c.id,c.project_id,c.name,c.description,c.start_date,c.end_date FROM cycles c JOIN projects p ON p.id=c.project_id JOIN workspaces w ON w.id=p.workspace_id WHERE ${where}) t)); ROLLBACK;`;
const result=spawnSync(command.executable,command.args,{input:sql,encoding:'utf8',windowsHide:true,timeout:60000});if(result.error||result.status!==0)throw Error('DATABASE_AUDIT_FAILED: '+result.stderr.slice(-500));
const data=JSON.parse(result.stdout);
for(const r of reports){const projects=data.projects.filter(p=>p.identifier===r.marker),projectWrites=r.writes.filter(w=>/\/projects\/$/.test(w.path)),cycleWrites=r.writes.filter(w=>/\/cycles\/$/.test(w.path));
 assert.equal(projects.length,projectWrites.length,'project writes must match persisted rows');
 const cycles=data.cycles.filter(c=>projects.some(p=>p.id===c.project_id));assert.equal(cycles.length,cycleWrites.length,'cycle writes must match persisted rows');
 if(projects[0]){for(const k of ['name','identifier','description','logo_props','network','project_lead'])assert.deepEqual(projects[0][k],projectWrites[0].body[k]);assert.ok(!projects[0].cover_image);assert.equal(projects[0].cover_image_asset_id,null);}
 if(cycles[0])for(const k of ['name','description','start_date','end_date','project_id'])assert.deepEqual(cycles[0][k],cycleWrites[0].body[k]);
 const outputs=r.outputs??r.state?.outputs??{};
 if(outputs.project)assert.equal(projects[0]?.id,outputs.project.id,'official project ID matches database');
 if(outputs.cycle)assert.equal(cycles[0]?.id,outputs.cycle.id,'official cycle ID matches database');
 if(r.correlated_receipt)assert.equal(projects[0]?.id,r.correlated_receipt.id,'lost receipt is independently correlated');
}
await writeFile(join(directory,'database-audit.json'),JSON.stringify({source:'independent read-only PostgreSQL',...data,matches_all_observed_writes:true},null,2)+'\n');console.log(JSON.stringify({projects:data.projects.length,cycles:data.cycles.length,matches:true}));
