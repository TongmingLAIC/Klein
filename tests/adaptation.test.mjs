import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile,writeFile,mkdir,mkdtemp } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { validateGraphProposal,responseShape,probeControls,prepareAdaptation,finalizeAdaptation } from '../adaptation/run.mjs';
import { validateBindings } from '../runtime/contract.mjs';
import { digest,loadGraphPackage } from '../runtime/package.mjs';
const read=async name=>JSON.parse(await readFile(resolve('examples/docmost',name),'utf8'));
async function fixture(){return {plan:await read('workflow.json'),catalog:await read('catalog.json'),evidence:await read('evidence/evidence.json'),proposal:await read('evidence/proposal.json')};}
test('saved model proposal validates against every node of the shipped workflow',async()=>{
  const f=await fixture();assert.deepEqual(validateGraphProposal(f.proposal,f.plan,f.catalog,f.evidence),await read('bindings.json'));
  assert.deepEqual(Object.keys(f.proposal.bindings.nodes).sort(),f.plan.nodes.map(n=>n.id).sort());
});
for(const [name,mutate,error] of [
  ['missing node binding',f=>delete f.proposal.bindings.nodes.second,/BINDING_NODE_MISMATCH/],
  ['unobserved selector',f=>f.proposal.bindings.nodes.first.fields.name.selector='#invented',/FIELD_EVIDENCE_MISSING/],
  ['unsupported driver',f=>f.proposal.bindings.nodes.first.driver='vue',/DRIVER_UNSUPPORTED/],
  ['form state on a read node',f=>f.proposal.bindings.nodes[f.plan.nodes.find(n=>n.type==='read').id].form_state='react-hook-form',/READ_BINDING_SHAPE/],
  ['unobserved entrance',f=>f.proposal.bindings.nodes.first.page.open='#invented',/ENTRANCE_EVIDENCE_REQUIRED/],
  ['stale task graph',f=>f.plan.description='changed',/EVIDENCE_PLAN_CHANGED/],
  ['altered source evidence',f=>f.evidence.items.find(i=>i.kind==='source').text+='changed',/SOURCE_EVIDENCE_CHANGED/],
  ['invented evidence ID',f=>f.proposal.evidence_refs.first.push('invented'),/EVIDENCE_REF_UNKNOWN/],
  ['redacted identity value',f=>{const i=f.evidence.items.find(i=>i.kind==='network'&&i.path_template==='/api/users/me');i.response_shape.data.user.id='redacted';},/IDENTITY_SHAPE/],
  ['missing submit callback',f=>f.evidence.items.find(i=>i.kind==='page'&&i.node_id==='first').forms[0].callbacks.submit=false,/SUBMIT_CALLBACK_MISSING/],
  ['missing change callback',f=>f.evidence.items.find(i=>i.kind==='page'&&i.node_id==='first').forms[0].fields[0].callbacks.change=false,/CHANGE_CALLBACK_MISSING/],
  ['missing official read evidence',f=>{const id=f.evidence.items.find(i=>i.kind==='network'&&i.path_template==='/api/spaces/info').id;f.proposal.evidence_refs.first=f.proposal.evidence_refs.first.filter(v=>v!==id);},/NETWORK_EVIDENCE_MISSING/],
  ['MCP envelope in HTTP record pointer',f=>{f.plan.nodes[1].verify.pointer='/structuredContent/data';f.evidence.plan_sha256=digest(f.plan);},/RECORD_SHAPE/]
])test(`adaptation rejects ${name}`,async()=>{const f=await fixture();mutate(f);assert.throws(()=>validateGraphProposal(f.proposal,f.plan,f.catalog,f.evidence),error);});
test('evidence preserves structure without secrets or business values',()=>{
  const shaped=responseShape({token:'private-token',data:{email:'private@example.test',nested:[{name:'private-name',password:'private-password'}]}});
  assert.deepEqual(shaped,{token:'redacted',data:{email:'string',nested:[{name:'string',password:'redacted'}]}});assert.ok(!JSON.stringify(shaped).includes('private'));
});
test('control probe records fill clobbering, keystroke durability and save-covering overlays without submitting',{timeout:30000},async()=>{
  // The page stands for the widget quirks prepare must discover before the
  // model or acceptance runs: #when rewrites its value on the widget close
  // (Escape with focus, like a real picker) from a keystroke-tracked internal
  // state, so scripted fills get clobbered; focusing it opens an overlay
  // covering the out-of-form save button that the same Escape dismisses, and
  // #locked's overlay only blur dismisses.
  const posted=[];
  const app=http.createServer((req,res)=>{
    if(req.method==='POST')posted.push(req.url);
    res.setHeader('Content-Type','text/html');
    res.end(`<!doctype html><html><body><button id="save" type="button" style="position:fixed;top:0;left:0">save</button><form id="form" method="post" action="/never" style="margin-top:80px"><input id="plain"><input id="when"><input id="locked"></form><div id="cover" hidden style="position:fixed;top:0;left:0;right:0;height:60px;z-index:9"></div><div id="cover2" hidden style="position:fixed;top:0;left:0;right:0;height:60px;z-index:9"></div><script>
      const when=document.getElementById('when'),locked=document.getElementById('locked'),cover=document.getElementById('cover'),cover2=document.getElementById('cover2');
      let internal='2026-01-01 00:00';
      when.addEventListener('focus',()=>cover.hidden=false);
      when.addEventListener('keyup',()=>internal=when.value);
      document.addEventListener('keydown',e=>{if(e.key==='Escape'){when.value=internal;cover.hidden=true;}});
      locked.addEventListener('focus',()=>cover2.hidden=false);
      locked.addEventListener('blur',()=>cover2.hidden=true);
    </script></body></html>`);
  });
  await new Promise(done=>app.listen(0,'127.0.0.1',done));
  const origin=`http://127.0.0.1:${app.address().port}`;
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage();await page.goto(origin);
    const report=await probeControls(page,{node_id:'task',form:'#form',save:'#save'});
    assert.equal(report.save_in_form,false);
    const plain=report.fields.find(f=>f.selector==='#plain');
    assert.equal(plain.scripted_fill,'durable');assert.equal('keystrokes' in plain,false);
    assert.equal(plain.save_blocked_by_overlay,false);assert.equal('overlay_dismissed_by' in plain,false);
    const when=report.fields.find(f=>f.selector==='#when');
    assert.equal(when.scripted_fill,'clobbered');assert.equal(when.keystrokes,'durable');
    assert.equal(when.save_blocked_by_overlay,true);assert.equal(when.overlay_dismissed_by,'escape');
    const locked=report.fields.find(f=>f.selector==='#locked');
    assert.equal(locked.scripted_fill,'durable');assert.equal(locked.save_blocked_by_overlay,true);assert.equal(locked.overlay_dismissed_by,'blur');
    // Read-only probe: no request besides the page itself was ever issued.
    assert.deepEqual(posted,[]);
  }finally{await browser.close();app.closeAllConnections();await new Promise(done=>app.close(done));}
});
test('form state bindings require observed controllers, field names and JSON codecs',async()=>{
  const json=async file=>JSON.parse(await readFile(resolve('examples/plane',file),'utf8'));
  const plan=await json('workflow.json'),catalog=await json('catalog.json'),proposal=await json('evidence/proposal.json'),evidence=await json('evidence/evidence.json');
  for(const [mutate,error] of [
    [f=>delete f.evidence.items.find(i=>i.node_id==='project').forms[0].form_state,/FORM_STATE_EVIDENCE_MISSING/],
    [f=>f.proposal.bindings.nodes.project.fields.logo_props.state='invented',/FORM_STATE_EVIDENCE_MISSING/],
    [f=>f.proposal.bindings.nodes.project.fields.logo_props.state=['logo_props'],/FORM_STATE_FIELD_NAME/],
    [f=>f.proposal.bindings.nodes.project.fields.logo_props.state='constructor',/FORM_STATE_FIELD_NAME/],
    [f=>f.proposal.bindings.nodes.project.fields.logo_props.codec='string',/FORM_STATE_CODEC/],
    [f=>f.proposal.bindings.nodes.project.driver='native-form',/FORM_STATE_UNSUPPORTED/]
  ]){const f=structuredClone({plan,catalog,proposal,evidence});mutate(f);assert.throws(()=>validateGraphProposal(f.proposal,f.plan,f.catalog,f.evidence),error);}
});
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const writeJSON=(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n');
async function scratch() {
  await mkdir('output',{recursive:true});return mkdtemp(resolve('output/adaptation-test-'));
}
async function prepare(base='examples/docmost') {
  const dir=await scratch(),out=join(dir,'run');
  const paths={workflow:join(base,'workflow.json'),catalog:join(base,'catalog.json'),evidence:join(base,'evidence/evidence.json'),out};
  const report=await prepareAdaptation(paths),request=await json(join(out,'request.json'));
  const result={schema:'mcp.adaptation-response/1',request_id:request.request_id,request_sha256:request.request_sha256,
    status:'propose_bindings',provenance:{kind:'replay',agent:'saved-example-proposal',model:null,session_id:null,usage:null},
    proposal:await json(join(base,'evidence/proposal.json'))};
  const response=join(dir,'response.json');await writeJSON(response,result);
  return {dir,out,request,result,response,report,paths};
}
async function noPackage(out) {
  await assert.rejects(readFile(join(out,'package/bundle.json')),{code:'ENOENT'});
}

for(const name of ['docmost','gitea','plane'])test(`agent-neutral request and response rebuild the saved ${name} package`,async()=>{
  const f=await prepare('examples/'+name);
  assert.equal(f.report.status,'awaiting_response');
  assert.ok(f.request.instructions.includes('needs_evidence'));
  assert.equal(f.request.input_sha256.evidence,digest(f.request.inputs.evidence));
  await noPackage(f.out);
  const report=await finalizeAdaptation(f);
  assert.equal(report.status,'candidate_validated_requires_live_acceptance');
  assert.equal(report.provenance.kind,'replay');assert.equal(report.provenance.model,null);
  assert.equal(report.provenance_trust,'self_reported');
  assert.equal(report.build.bundle,'package/bundle.json');
  assert.deepEqual(loadGraphPackage(join(f.out,report.build.bundle)),loadGraphPackage('examples/'+name+'/package/bundle.json'));
  assert.deepEqual(await readFile(join(f.out,'response.received.json')),await readFile(f.response));
  assert.deepEqual(await json(join(f.out,'proposal.json')),f.result.proposal);
  const saved=await readFile(join(f.out,'adaptation.json'));
  await assert.rejects(finalizeAdaptation(f),/ADAPTATION_ALREADY_FINALIZED/);
  assert.deepEqual(await readFile(join(f.out,'adaptation.json')),saved);
});

test('prepare cannot replace an existing request or failed attempt',async()=>{
  const f=await prepare(),bytes=await readFile(join(f.out,'request.json'));
  await assert.rejects(prepareAdaptation(f.paths),{code:'EEXIST'});
  assert.deepEqual(await readFile(join(f.out,'request.json')),bytes);
});
test('invalid input evidence is rejected at prepare with a failure report',async()=>{
  const dir=await scratch(),f=await fixture(),out=join(dir,'run');
  f.evidence.plan_sha256='changed';await writeJSON(join(dir,'evidence.json'),f.evidence);
  await assert.rejects(prepareAdaptation({workflow:'examples/docmost/workflow.json',catalog:'examples/docmost/catalog.json',evidence:join(dir,'evidence.json'),out}),/EVIDENCE_PLAN_CHANGED/);
  assert.equal((await json(join(out,'adaptation.json'))).status,'failed');await noPackage(out);
});
for(const [name,mutate,error] of [
  ['another request ID',r=>r.request_id='other',/STALE_RESPONSE/],
  ['another request hash',r=>r.request_sha256='0'.repeat(64),/STALE_RESPONSE/],
  ['invented selector',r=>r.proposal.bindings.nodes.first.fields.name.selector='#invented',/FIELD_EVIDENCE_MISSING/],
  ['missing node',r=>delete r.proposal.bindings.nodes.second,/BINDING_NODE_MISMATCH/],
  ['missing provenance',r=>delete r.provenance,/ADAPTATION_RESPONSE_INVALID/],
  ['unknown outcome',r=>r.status='success',/ADAPTATION_RESPONSE_INVALID/],
  ['extra workflow changes',r=>r.workflow={},/ADAPTATION_RESPONSE_INVALID/],
  ['negative usage',r=>r.provenance.usage={input_tokens:-1},/ADAPTATION_RESPONSE_INVALID/],
  ['ambiguous success and missing evidence',r=>r.details={reason:'missing'},/ADAPTATION_RESPONSE_INVALID/]
])test(`finalization rejects ${name} and preserves the submitted response`,async()=>{
  const f=await prepare();mutate(f.result);await writeJSON(f.response,f.result);
  await assert.rejects(finalizeAdaptation(f),error);
  const report=await json(join(f.out,'adaptation.json'));assert.equal(report.status,'failed');assert.match(report.error,error);
  assert.deepEqual(await readFile(join(f.out,'response.received.json')),await readFile(f.response));
  await noPackage(f.out);
});
for(const name of ['workflow','catalog','evidence'])test(`finalization rejects altered ${name} input in the request`,async()=>{
  const f=await prepare();f.request.inputs[name].changed=true;
  await writeJSON(join(f.out,'request.json'),f.request);
  await assert.rejects(finalizeAdaptation(f),/ADAPTATION_REQUEST_CHANGED/);await noPackage(f.out);
});
test('recomputing a modified request hash cannot replace the prepared request',async()=>{
  const f=await prepare();f.request.response_schema={};
  const {request_sha256,...changed}=f.request;f.request.request_sha256=digest(changed);
  await writeJSON(join(f.out,'request.json'),f.request);
  f.result.request_sha256=f.request.request_sha256;await writeJSON(f.response,f.result);
  await assert.rejects(finalizeAdaptation(f),/ADAPTATION_REQUEST_CHANGED/);await noPackage(f.out);
});
test('finalization uses the prepared snapshot even if original input paths change',async()=>{
  const dir=await scratch(),out=join(dir,'run'),paths={out};
  for(const [key,file] of Object.entries({workflow:'workflow.json',catalog:'catalog.json',evidence:'evidence/evidence.json'})) {
    paths[key]=join(dir,key+'.json');await writeJSON(paths[key],await read(file));
  }
  await prepareAdaptation(paths);const request=await json(join(out,'request.json'));
  for(const key of ['workflow','catalog','evidence'])await writeJSON(paths[key],{changed:true});
  const response=join(dir,'response.json');
  await writeJSON(response,{schema:'mcp.adaptation-response/1',request_id:request.request_id,request_sha256:request.request_sha256,
    status:'propose_bindings',provenance:{kind:'test',agent:'snapshot-test',model:null,session_id:null,usage:null},proposal:await read('evidence/proposal.json')});
  await finalizeAdaptation({out,response});
  assert.deepEqual(loadGraphPackage(join(out,'package/bundle.json')),loadGraphPackage('examples/docmost/package/bundle.json'));
});
test('malformed response bytes and failure survive without a package or fallback',async()=>{
  const f=await prepare();await writeFile(f.response,'{ broken JSON');
  await assert.rejects(finalizeAdaptation(f),SyntaxError);
  assert.equal(await readFile(join(f.out,'response.received.json'),'utf8'),'{ broken JSON');
  assert.equal((await json(join(f.out,'adaptation.json'))).status,'failed');await noPackage(f.out);
});
test('missing response is an explicit failure, never an automatic provider call',async()=>{
  const f=await prepare();f.response=join(f.dir,'missing.json');
  await assert.rejects(finalizeAdaptation(f),{code:'ENOENT'});
  assert.equal((await json(join(f.out,'adaptation.json'))).status,'failed');await noPackage(f.out);
});
test('concurrent finalizers cannot overwrite each other or duplicate the build',async()=>{
  const f=await prepare(),results=await Promise.allSettled([finalizeAdaptation(f),finalizeAdaptation(f)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/ADAPTATION_(FINALIZATION_STARTED|ALREADY_FINALIZED)/);
  assert.equal((await json(join(f.out,'adaptation.json'))).status,'candidate_validated_requires_live_acceptance');
});

const exec=promisify(execFile);
// An empty PATH and invalid legacy variables make CLI independence observable.
const isolatedEnv={...process.env,PATH:'',RUNTIME_CODEX_PATH:'missing-codex.exe',CODEX_CLI_PATH:'missing-codex.exe'};
const cli=(...args)=>exec(process.execPath,['adaptation/run.mjs',...args],{env:isolatedEnv,windowsHide:true});
test('public CLI prepares and finalizes without a Codex executable or login',async()=>{
  const dir=await scratch(),out=join(dir,'run');
  const prepared=await cli('prepare','examples/docmost/workflow.json','examples/docmost/catalog.json','examples/docmost/evidence/evidence.json',out);
  assert.equal(JSON.parse(prepared.stdout).status,'awaiting_response');
  const request=await json(join(out,'request.json')),response=join(dir,'response.json');
  await writeJSON(response,{schema:'mcp.adaptation-response/1',request_id:request.request_id,request_sha256:request.request_sha256,
    status:'propose_bindings',provenance:{kind:'test',agent:'external-file-producer',model:null,session_id:null,usage:null},proposal:await read('evidence/proposal.json')});
  const finalized=await cli('finalize',out,'--response',response);
  assert.equal(JSON.parse(finalized.stdout).status,'candidate_validated_requires_live_acceptance');
  assert.deepEqual(loadGraphPackage(join(out,'package/bundle.json')),loadGraphPackage('examples/docmost/package/bundle.json'));
});
for(const status of ['needs_evidence','unsupported'])test(`CLI preserves ${status}, exits nonzero and builds nothing`,async()=>{
  const f=await prepare();delete f.result.proposal;
  f.result.status=status;f.result.details={reason:'Missing an observed form entry',node_ids:['first']};
  await writeJSON(f.response,f.result);
  await assert.rejects(cli('finalize',f.out,'--response',f.response),error=>error.code===1&&JSON.parse(error.stdout).status===status);
  const report=await json(join(f.out,'adaptation.json'));assert.equal(report.status,status);assert.deepEqual(report.details,f.result.details);
  await noPackage(f.out);
});
test('instructions document exactly the field shapes the validator enforces',async()=>{
  const f=await fixture();
  const react=Object.entries(f.proposal.bindings.nodes.first.fields).find(([,v])=>v.change);
  assert.ok(react,'fixture must contain a React change field');
  const reactBroken=structuredClone(f.proposal.bindings);
  reactBroken.nodes.first.fields[react[0]]={...react[1],by:'label'};
  assert.throws(()=>validateBindings(f.plan,f.catalog,reactBroken),/FIELD_LABEL_MODE/);
  const plane=JSON.parse(await readFile(resolve('examples/plane/evidence/proposal.json'),'utf8'));
  const stateField=Object.values(plane.bindings.nodes.project.fields).find(v=>v.state);
  assert.ok(stateField,'fixture must contain a controller state field');
  assert.deepEqual(Object.keys(stateField).sort(),['codec','state']);
  // The request bundle carries instructions.md verbatim (validateRequest pins
  // it by hash), so the documented key set cannot drift from the validator.
  const instructions=await readFile(resolve('adaptation/instructions.md'),'utf8');
  for(const key of ['selector','codec','change','widget','state','by','page','driver','form','fields','submitter','navigation','form_state'])assert.ok(instructions.includes(key),`instructions must name ${key}`);
  for(const shape of ['{selector, codec}','by: "label"','{state, codec: "json"}','containers','triggers'])assert.ok(instructions.includes(shape),`instructions must document ${shape}`);
});
