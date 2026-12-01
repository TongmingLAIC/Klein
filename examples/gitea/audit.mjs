// Independent read-only audit; imported only by this verification script, never Runtime.
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {configuration} from './session.mjs';
const directory=resolve(process.argv[2]),c=await configuration();
if(!c.database)throw Error('GITEA_DATABASE_PATH_REQUIRED');
const summary=JSON.parse(await readFile(join(directory,'summary.json'),'utf8'));
const db=new DatabaseSync(c.database,{readOnly:true});
try {
 const records=[];
 for(const result of summary.results){const report=JSON.parse(await readFile(join(directory,result.mode+'.json'),'utf8'));
  const titles=report.writes.map(w=>w.title);
  const rows=db.prepare('SELECT issue.id, issue.`index`, issue.name AS title, issue.content FROM issue JOIN repository ON repository.id=issue.repo_id JOIN user ON user.id=repository.owner_id WHERE user.name=? AND repository.name=? AND (issue.name LIKE ?'+(titles.length?' OR issue.name IN ('+titles.map(()=>'?').join(',')+')':'')+') ORDER BY issue.id').all(c.owner,c.repository,report.marker+'%',...titles);
  assert.equal(rows.length,report.writes.length,'all observed writes, including failures, must be accounted for');
  for(let i=0;i<rows.length;i++){const expected=report.writes[i];assert.equal(rows[i].title,expected.title);assert.equal(rows[i].content.replaceAll('\r\n','\n'),expected.content.replaceAll('\r\n','\n'));}
  records.push(...rows.map(r=>({...r,mode:result.mode})));
 }
 await writeFile(join(directory,'database-audit.json'),JSON.stringify({source:'independent read-only Gitea SQLite',records,matches_reported_writes:true},null,2)+'\n');console.log(JSON.stringify({records:records.length,matches:true}));
}finally{db.close()}
