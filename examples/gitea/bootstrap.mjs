// Optional fresh Docker instance. Existing configuration/data are never reset.
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chromium} from 'playwright';
const file='.local/gitea.json';
if(await access(file).then(()=>true,()=>false)){console.log('Existing .local/gitea.json retained; use the configured instance.');process.exit(0);}
const occupied=await fetch('http://127.0.0.1:3468/api/healthz',{signal:AbortSignal.timeout(1500)}).then(()=>true,()=>false);
if(occupied)throw Error('EXISTING_INSTANCE: supply its credentials in .local/gitea.json; no new account or reset attempted');
const compose=['compose','-f','examples/gitea/deploy/compose.yaml'];
const docker=args=>{const r=spawnSync('docker',[...compose,...args],{encoding:'utf8',windowsHide:true});if(r.status!==0)throw Error('DOCKER_COMMAND_FAILED: inspect Docker service and compose configuration');};
docker(['up','-d']);
const deadline=Date.now()+90000;let healthy=false;
while(Date.now()<deadline){healthy=await fetch('http://127.0.0.1:3468/api/healthz',{signal:AbortSignal.timeout(1500)}).then(r=>r.ok,()=>false);if(healthy)break;await new Promise(done=>setTimeout(done,500));}
if(!healthy)throw Error('GITEA_START_TIMEOUT');
const c={origin:'http://127.0.0.1:3468',username:'runtime-demo',owner:'runtime-demo',repository:'runtime-handoff-evaluation',password:randomBytes(24).toString('base64url')+'aA1!'};
docker(['exec','-T','--user','git','app','gitea','admin','user','create','--username',c.username,'--password',c.password,'--email','runtime-demo@example.invalid','--must-change-password=false']);
await mkdir('.local',{recursive:true});await writeFile(file,JSON.stringify(c,null,2)+'\n',{flag:'wx',mode:0o600});
const report={source:'optional Docker bootstrap',repository_creates:0,issue_creates:0,completed:false},browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage();await page.goto(c.origin+'/user/login');await page.locator('#user_name').fill(c.username);await page.locator('#password').fill(c.password);await page.locator('form button.primary').click();await page.waitForURL(u=>!u.pathname.includes('/login'));
 page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/repo/create')report.repository_creates++;if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/issues/new'))report.issue_creates++;});
 await page.goto(c.origin+'/repo/create');await page.locator('#repo_name').fill(c.repository);await page.locator('form button.primary').click();await page.waitForURL(u=>u.pathname.includes('/'+c.repository));
 await page.goto(`${c.origin}/${c.owner}/${c.repository}/issues/new`);await page.locator('#issue_title').fill('[workflow setup] Readback fixture');await page.locator('textarea[name=content]').fill('Existing issue for read-only adaptation evidence.');await page.locator('#new-issue button.primary').click();await page.waitForURL(/\/issues\/\d+$/);report.completed=true;
}finally{await writeFile('.local/gitea-bootstrap.json',JSON.stringify(report,null,2)+'\n');await browser.close();}
console.log('Gitea instance and private configuration ready. Setup writes recorded in .local/gitea-bootstrap.json.');
