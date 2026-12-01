import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { validateGraph, validateBindings, validateWidget, equal, check, pointer, ajv } from '../runtime/contract.mjs';
import { digest } from '../runtime/package.mjs';
import { buildCompilerRuntime } from '../compiler/build-runtime.mjs';
import {formOperation} from '../runtime/browser.mjs';

// Structural HTML only: values, hidden fields, tokens and page text are excluded.
export async function collectNativeFormSource(page,selector) {
  return page.evaluate(selector=>{
    const forms=document.querySelectorAll(selector);if(forms.length!==1)throw Error('FORM_NOT_UNIQUE');const source=forms[0];
    const form=document.createElement('form');form.id=source.id;const url=new URL(source.action,location.href);if(url.origin!==location.origin)throw Error('FORM_ORIGIN');
    form.setAttribute('action',url.pathname);form.setAttribute('method',source.method);
    for(const el of source.querySelectorAll('input,textarea,select')){
      if(!el.name||el.type==='hidden'||el.type==='password'||!el.getClientRects().length)continue;
      const copy=document.createElement(el.tagName);for(const key of ['name','type','required','maxlength'])if(el.hasAttribute(key))copy.setAttribute(key,el.getAttribute(key));
      if(el.tagName==='SELECT')for(const option of el.options){const projected=document.createElement('option');projected.textContent=option.textContent;copy.append(projected);}
      form.append(copy);
    }
    return form.outerHTML;
  },selector);
}

export async function collectGraphPage(page,node_id,{entrances=[],widgets=[],formStates=[],triggers=[],containers=[]}={}) {
  for(const f of widgets)validateWidget(f.widget);
  const observedEntrances=[];
  for(const selector of entrances){check(await page.locator(selector).count()===1,'ENTRANCE_NOT_UNIQUE');observedEntrances.push(selector);}
  const observedTriggers=[];
  for(const selector of triggers){check(await page.locator(selector).count()===1,'TRIGGER_NOT_UNIQUE');observedTriggers.push(selector);}
  // Action containers for fieldless action nodes (a confirm dialog or panel
  // that hosts the write trigger when the page has no form at all): observed
  // unique elements, exactly like entrances and triggers.
  const observedContainers=[];
  for(const selector of containers){check(await page.locator(selector).count()===1,'CONTAINER_NOT_UNIQUE');observedContainers.push(selector);}
  const item={id:'page-'+node_id,kind:'page',node_id,path:new URL(page.url()).pathname+new URL(page.url()).search,entrances:observedEntrances,triggers:observedTriggers,containers:observedContainers,forms:await page.evaluate(widgets=>{
    const visible=el=>!!el?.getClientRects().length;
    const selector=el=>el.getAttribute('id')?'#'+CSS.escape(el.getAttribute('id')):el.getAttribute('name')?el.tagName.toLowerCase()+'[name='+JSON.stringify(el.getAttribute('name'))+']':el.tagName.toLowerCase();
    const callbacks=el=>{const key=Object.keys(el).find(k=>k.startsWith('__reactProps$'));const p=el[key]??{};return {change:typeof p.onChange==='function',submit:typeof p.onSubmit==='function'};};
    return [...document.querySelectorAll('form')].filter(visible).map(form=>({selector:selector(form),callbacks:callbacks(form),buttons:[...form.querySelectorAll('button,input[type="submit"],input[type="button"],input[type="image"]')].filter(visible).map(el=>selector(el)),fields:[...form.querySelectorAll('input,textarea,select')].map(el=>{
      const candidate=widgets.find(f=>el.matches(f.selector));let widget;
      if(candidate){const object=candidate.widget.path.reduce((v,k)=>v?.[k],el);if(typeof object?.[candidate.widget.read]==='function'&&typeof object?.[candidate.widget.write]==='function'&&visible(el.closest(candidate.widget.container)))widget=candidate.widget;}
      if(!visible(el)&&!widget)return null;
      return {selector:widget?candidate.selector:selector(el),tag:el.tagName.toLowerCase(),type:el.type,label:[...el.labels??[]].map(l=>l.textContent).join(' ').trim(),callbacks:callbacks(el),...(el.tagName==='SELECT'?{options:[...el.options].map(o=>o.textContent)}:{}),...(widget?{widget}:{})};
    }).filter(Boolean)}));
  },widgets)};
  for(const candidate of formStates){const form=item.forms.find(f=>f.selector===candidate.form);check(form,'FORM_STATE_FORM_MISSING');const observed=await page.evaluate(formOperation,{binding:{form:candidate.form,form_state:'react-hook-form'},operation:'state-evidence'});form.form_state='react-hook-form';form.state_fields={};for(const name of candidate.fields){check(Object.hasOwn(observed,name),'FORM_STATE_EVIDENCE_MISSING: '+name);form.state_fields[name]=observed[name];}}
  return item;
}
// Behavioral control probe, run by prepare scripts on the real form page. It
// records how the original controls actually behave so acceptance harnesses
// and reviewers derive their human-input strategy from evidence instead of
// rediscovering widget quirks through failed scenarios. For every text-like
// editable field: a scripted fill — exactly what Runtime fill does, value
// assignment plus input/change events — is applied and the widget then closed
// the way a real save click closes it (Escape while the field still holds
// focus; widgets such as date pickers hide and rewrite on close, not on blur);
// the fill is "durable" only if the value survives the close. A
// close-rewriting widget that tracks only real keystrokes clobbers scripted
// fills and is probed again with real keystrokes. Focusing each field is then
// checked against the page's real save element: an open widget overlay
// covering it would intercept the saving click, and the probe records how the
// overlay dismisses (Escape while focused, or blur).
// Read-only: it never presses Enter, never submits and never navigates; a
// probe that cannot restore the form fails loudly instead of guessing.
export async function probeControls(page,{node_id,form,save=null}={}) {
  check(typeof node_id==='string'&&node_id,'PROBE_NODE_ID');
  check(typeof form==='string','PROBE_FORM_SELECTOR');
  check(save===null||typeof save==='string','PROBE_SAVE_SELECTOR');
  check(await page.locator(form).count()===1,'PROBE_FORM_NOT_UNIQUE');
  check(save===null||await page.locator(save).count()===1,'PROBE_SAVE_NOT_UNIQUE');
  const fields=await page.evaluate(form=>{
    const visible=el=>!!el.getClientRects().length;
    const selector=el=>el.getAttribute('id')?'#'+CSS.escape(el.getAttribute('id')):el.getAttribute('name')?el.tagName.toLowerCase()+'[name='+JSON.stringify(el.getAttribute('name'))+']':el.tagName.toLowerCase();
    return [...document.querySelector(form).querySelectorAll('input,textarea')].filter(el=>visible(el)&&!el.disabled&&!el.readOnly&&(el.tagName==='TEXTAREA'||['text','search','tel','url','email'].includes(el.type))).map(el=>({selector:selector(el),tag:el.tagName.toLowerCase(),type:el.type??''}));
  },form);
  const saveFacts=save?await page.evaluate(({form,save})=>{const target=document.querySelector(save);return {inside:target.closest(form)===document.querySelector(form)};},{form,save}):{inside:null};
  const marker='2077-07-07 07:07';
  const wait=ms=>new Promise(done=>setTimeout(done,ms));
  const value=selector=>page.evaluate(s=>document.querySelector(s).value,selector);
  // Settle a widget-driven rewrite: poll until the observed value stops
  // changing (close handlers may run on a timeout).
  const settled=async selector=>{let last=await value(selector),same=0;for(let i=0;i<20&&same<2;i++){await wait(30);const current=await value(selector);same=current===last?same+1:0;last=current;}return last;};
  const blur=()=>page.evaluate(()=>document.activeElement?.blur());
  // Same hit-target semantics as a real click attempt: scroll the save
  // element into view, then ask which element actually sits at its center.
  const covered=async()=>{
    if(!save)return false;
    await page.locator(save).scrollIntoViewIfNeeded({timeout:2000}).catch(()=>{});
    return page.evaluate(save=>{
      const target=document.querySelector(save),r=target.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      if(y<0||y>innerHeight||x<0||x>innerWidth)return true;
      const hit=document.elementFromPoint(x,y);
      return hit!==target&&!target.contains(hit);
    },save);
  };
  const coveredSettled=async()=>{let last=await covered(),same=0;for(let i=0;i<20&&same<2;i++){await wait(30);const current=await covered();same=current===last?same+1:0;last=current;}return last;};
  const report={id:'probe-'+node_id,kind:'probe',node_id,form,save,save_in_form:saveFacts.inside,fields:[]};
  for(const f of fields) {
    const entry={selector:f.selector,tag:f.tag,type:f.type};
    // Scripted fill exactly as Runtime performs it, then close the widget the
    // way the human's save click would (Escape while the field holds focus).
    await page.evaluate(({selector,value})=>{const el=document.querySelector(selector);el.focus();el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},{selector:f.selector,value:marker});
    const applied=await value(f.selector);
    await page.keyboard.press('Escape');
    entry.scripted_fill=(await settled(f.selector))===applied?'durable':'clobbered';
    if(entry.scripted_fill==='clobbered') {
      // Real keystrokes, then the same close: does typing survive where
      // scripting did not? No pre-focus — the typing itself focuses the field
      // exactly like the human's click would.
      await page.evaluate(selector=>{const el=document.querySelector(selector);el.value='';el.dispatchEvent(new Event('input',{bubbles:true}));},f.selector);
      await page.locator(f.selector).pressSequentially(marker,{delay:15,timeout:5000});
      const typed=await value(f.selector);
      await page.keyboard.press('Escape');
      entry.keystrokes=(await settled(f.selector))===typed?'durable':'clobbered';
    }
    if(save) {
      // Blur first: earlier steps may leave the field focused, and clicking an
      // already-focused element fires no focus event, so no widget would open.
      await blur();
      await page.locator(f.selector).click({timeout:5000});
      await wait(120);
      entry.save_blocked_by_overlay=await coveredSettled();
      if(entry.save_blocked_by_overlay) {
        // Escape with the field still focused, then blur: record which one
        // actually dismisses the overlay.
        await page.keyboard.press('Escape');await wait(120);
        if(!(await coveredSettled()))entry.overlay_dismissed_by='escape';
        else {await blur();await wait(120);
          entry.overlay_dismissed_by=await coveredSettled()?null:'blur';
          check(entry.overlay_dismissed_by,'PROBE_OVERLAY_NOT_DISMISSIBLE: '+f.selector);}
      }
    }
    report.fields.push(entry);
  }
  check(await page.locator(form).isVisible(),'PROBE_FORM_LOST');
  return report;
}
export function responseShape(value,key='') {
  if(/token|password|secret|cookie|authorization/i.test(key))return 'redacted';
  if(value===null)return 'null';if(Array.isArray(value))return value.slice(0,1).map(v=>responseShape(v));
  if(typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,responseShape(v,k)]));
  return typeof value;
}
function validateInputs(plan,catalog,evidence) {
  validateGraph(plan,catalog);
  check(evidence.schema==='mcp.graph-evidence/2','EVIDENCE_VERSION');
  check(evidence.plan_sha256===digest(plan),'EVIDENCE_PLAN_CHANGED');
  check(Array.isArray(evidence.items),'EVIDENCE_ITEMS_REQUIRED');
  const items=new Map(evidence.items.map(i=>[i.id,i]));check(items.size===evidence.items.length,'EVIDENCE_DUPLICATE');
  for(const item of items.values())if(item.kind==='source')check(typeof item.text==='string' && item.sha256===digest(item.text.replaceAll('\r\n','\n')),'SOURCE_EVIDENCE_CHANGED');
  return items;
}
export function validateGraphProposal(proposal,plan,catalog,evidence) {
  const items=validateInputs(plan,catalog,evidence);
  validateBindings(plan,catalog,proposal.bindings);
  const refs=key=>{const ids=proposal.evidence_refs?.[key];check(Array.isArray(ids)&&ids.length,'EVIDENCE_REFS_REQUIRED: '+key);return ids.map(id=>{check(items.has(id),'EVIDENCE_REF_UNKNOWN');return items.get(id);});};
  const network=(list,tool)=>{const request=catalog.tools.find(t=>t.name===tool).request;const item=list.find(i=>i.kind==='network'&&i.tool===tool&&i.method===request.method&&i.path_template===request.path);check(item?.response_shape,'NETWORK_EVIDENCE_MISSING: '+tool);return item.response_shape;};
  const identity=proposal.bindings.identity,shape=network(refs('identity'),identity.tool);
  for(const p of identity.pointers)check(['string','number'].includes(pointer(shape,p)),'IDENTITY_SHAPE');
  for(const n of plan.nodes) {
    const list=refs(n.id),binding=proposal.bindings.nodes[n.id];
    check(list.some(i=>i.kind==='source'&&typeof i.text==='string'&&i.text.trim()),'SOURCE_EVIDENCE_REQUIRED: '+n.id);
    const pattern=new RegExp('^'+binding.page.path.split(/(\{[\w-]+\})/).map(part=>/^\{[\w-]+\}$/.test(part)?'[^/?#]+':part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('')+'$');
    const page=list.find(i=>i.kind==='page'&&i.node_id===n.id&&pattern.test(i.path));
    check(page,'PAGE_EVIDENCE_REQUIRED: '+n.id);
    for(const selector of [].concat(binding.page.open??[]))check(page.entrances?.includes(selector),'ENTRANCE_EVIDENCE_REQUIRED');
    if(binding.driver==='ajax-button')check(page.triggers?.includes(binding.submitter),'TRIGGER_EVIDENCE_REQUIRED');
    if(n.type==='read'){network(list,n.tool);continue;}
    // A fieldless action node (the graph declares no fields, for example a
    // delete) has no form on the page: its binding.form is the observed action
    // container (the dialog hosting the trigger), proven by the containers
    // evidence instead of a collected <form>.
    if(!n.fields||Object.keys(n.fields).length===0) {
      check(page.containers?.includes(binding.form),'CONTAINER_EVIDENCE_REQUIRED');
    } else {
    const form=page.forms.find(f=>f.selector===binding.form);check(form,'FORM_EVIDENCE_MISSING');
    // requestSubmit only accepts submitters inside the form; a save button
    // outside the form (observed buttons list) must lead to omitting submitter.
    if(binding.driver==='native-form'&&binding.submitter)check(form.buttons===undefined||form.buttons.includes(binding.submitter),'SUBMITTER_EVIDENCE_REQUIRED');
    if(binding.driver==='controlled-react')check(form.callbacks.submit,'SUBMIT_CALLBACK_MISSING');
    if(binding.form_state)check(form.form_state===binding.form_state,'FORM_STATE_EVIDENCE_MISSING');
    for(const f of Object.values(binding.fields)) {
      if(f.state){check(Object.hasOwn(form.state_fields??{},f.state),'FORM_STATE_EVIDENCE_MISSING: '+f.state);continue;}
      const matches=form.fields.filter(v=>v.selector===f.selector);check(matches.length===1,'FIELD_EVIDENCE_MISSING');
      if(binding.driver==='controlled-react')check(matches[0].callbacks.change,'CHANGE_CALLBACK_MISSING');
      if(f.widget)check(equal(matches[0].widget,f.widget),'WIDGET_EVIDENCE_MISSING');
      if(matches[0].widget)check(equal(matches[0].widget,f.widget),'WIDGET_BINDING_REQUIRED');
      if(f.by==='label')check(matches[0].tag==='select'&&(matches[0].options??[]).some(t=>t&&t.trim()),'LABEL_SELECT_EVIDENCE_MISSING');
    }
    }
    const record=pointer(network(list,n.verify.tool),n.verify.pointer);check(record&&typeof record==='object','RECORD_SHAPE');
    for(const p of Object.values(n.verify.equals??{}))check(pointer(record,p)!==undefined&&pointer(record,p)!=='redacted','VERIFY_SHAPE');
  }
  return proposal.bindings;
}
const instructions = (await readFile(new URL('./instructions.md',import.meta.url),'utf8')).replaceAll('\r\n','\n');
const responseSchema = JSON.parse(await readFile(new URL('./response.schema.json',import.meta.url),'utf8'));
const responseValid = ajv.compile(responseSchema);
const parse = text => JSON.parse(text.replace(/^\uFEFF/,''));
const readJSON = async path => parse(await readFile(path,'utf8'));
const saveJSON = (path,value) => writeFile(path,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const inputHashes = inputs => Object.fromEntries(Object.entries(inputs).map(([key,value])=>[key,digest(value)]));

// One workflow, two phases: the calling agent supplies the response between them.
// No provider login, subprocess, model API or application-specific executor.
export async function prepareAdaptation({workflow,catalog,evidence,out}) {
  out=resolve(out);
  await mkdir(dirname(out),{recursive:true});
  await mkdir(out,{recursive:false});
  const report={schema:'mcp.graph-adaptation/3',status:'failed',started_at:new Date().toISOString()};
  try {
    const inputs={workflow:await readJSON(workflow),catalog:await readJSON(catalog),evidence:await readJSON(evidence)};
    validateInputs(inputs.workflow,inputs.catalog,inputs.evidence);
    const content={schema:'mcp.adaptation-request/1',request_id:randomUUID(),created_at:report.started_at,
      input_sha256:inputHashes(inputs),inputs,instructions,response_schema:responseSchema};
    const request={...content,request_sha256:digest(content)};
    await saveJSON(join(out,'request.json'),request);
    Object.assign(report,{status:'awaiting_response',request_id:request.request_id,request_sha256:request.request_sha256,
      input_sha256:request.input_sha256,request:'request.json'});
    return report;
  } catch(error) {
    report.error=error.message;report.finished_at=new Date().toISOString();throw error;
  } finally {await saveJSON(join(out,'adaptation.json'),report);}
}

function validateRequest(request,report) {
  check(request.schema==='mcp.adaptation-request/1','ADAPTATION_REQUEST_VERSION');
  const {request_sha256,...content}=request;
  check(request_sha256===digest(content)&&request_sha256===report.request_sha256,'ADAPTATION_REQUEST_CHANGED');
  check(request.request_id===report.request_id,'ADAPTATION_REQUEST_CHANGED');
  check(equal(Object.keys(request.inputs).sort(),['catalog','evidence','workflow']),'ADAPTATION_INPUTS_REQUIRED');
  check(equal(inputHashes(request.inputs),request.input_sha256)&&equal(request.input_sha256,report.input_sha256),'ADAPTATION_INPUT_CHANGED');
  check(equal(request.response_schema,responseSchema)&&request.instructions===instructions,'ADAPTATION_CONTRACT_CHANGED');
  validateInputs(request.inputs.workflow,request.inputs.catalog,request.inputs.evidence);
}

export async function finalizeAdaptation({out,response}) {
  out=resolve(out);
  const report=await readJSON(join(out,'adaptation.json'));
  check(report.schema==='mcp.graph-adaptation/3','ADAPTATION_REPORT_VERSION');
  check(report.status==='awaiting_response','ADAPTATION_ALREADY_FINALIZED');
  // A durable exclusive marker also rejects concurrent finalizers or a retry
  // after a crash. Preserve that attempt and prepare a new directory instead.
  try {await writeFile(join(out,'finalize.lock'),new Date().toISOString()+'\n',{flag:'wx'});}
  catch(error) {if(error.code==='EEXIST')throw Error('ADAPTATION_FINALIZATION_STARTED');throw error;}
  report.status='failed';report.finalization_started_at=new Date().toISOString();
  try {
    const request=await readJSON(join(out,'request.json'));
    validateRequest(request,report);
    const raw=await readFile(response);
    // Keep the exact received bytes, including malformed JSON, before parsing.
    await writeFile(join(out,'response.received.json'),raw,{flag:'wx'});
    report.response_sha256=digest(raw);
    const result=parse(raw.toString('utf8'));
    check(responseValid(result),'ADAPTATION_RESPONSE_INVALID: '+ajv.errorsText(responseValid.errors));
    check(result.request_id===request.request_id&&result.request_sha256===request.request_sha256,'STALE_RESPONSE');
    report.provenance=result.provenance;report.provenance_trust='self_reported';
    if(result.status!=='propose_bindings') {
      report.status=result.status;report.details=result.details;return report;
    }
    await saveJSON(join(out,'proposal.json'),result.proposal);
    const {workflow,catalog,evidence}=request.inputs;
    const bindings=validateGraphProposal(result.proposal,workflow,catalog,evidence);
    await saveJSON(join(out,'bindings.json'),bindings);
    // Build only from the checked request snapshot, never mutable source paths.
    const inputsDir=join(out,'inputs');await mkdir(inputsDir);
    await saveJSON(join(inputsDir,'workflow.json'),workflow);
    await saveJSON(join(inputsDir,'catalog.json'),catalog);
    report.build=await buildCompilerRuntime({workflow:join(inputsDir,'workflow.json'),catalog:join(inputsDir,'catalog.json'),
      bindings:join(out,'bindings.json'),out:join(out,'package')});
    report.build.bundle='package/bundle.json';
    report.status='candidate_validated_requires_live_acceptance';return report;
  } catch(error) {report.error=error.message;throw error;}
  finally {
    report.finished_at=new Date().toISOString();
    await writeFile(join(out,'adaptation.json'),JSON.stringify(report,null,2)+'\n');
  }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const [command,...args]=process.argv.slice(2);let report;
    if(command==='prepare'&&args.length===4) {
      const [workflow,catalog,evidence,out]=args;
      report=await prepareAdaptation({workflow,catalog,evidence,out});
    } else if(command==='finalize'&&args.length===3&&args[1]==='--response') {
      report=await finalizeAdaptation({out:args[0],response:args[2]});
      if(report.status!=='candidate_validated_requires_live_acceptance')process.exitCode=1;
    } else throw Error('Usage: node adaptation/run.mjs prepare <workflow> <catalog> <evidence> <new-output-dir>\n       node adaptation/run.mjs finalize <output-dir> --response <response.json>');
    console.log(JSON.stringify(report,null,2));
  } catch(error) {console.error(error.message);process.exitCode=1;}
}
