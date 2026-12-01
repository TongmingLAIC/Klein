import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { StateStore } from './state-store.mjs';
import { formOperation, observeResponses } from './browser.mjs';
import { decodeResponse, scanPage } from './response.mjs';
import { verifyRequestBody } from './form-data.mjs';
import { loadGraphPackage } from './package.mjs';
import { ajv, check, equal, pointer, evaluate, resolveMap, requestFor, validateGraph } from './contract.mjs';
const delay=ms=>new Promise(done=>setTimeout(done,ms));
export class GraphRuntime {
  constructor({bundle,page,evidenceDir,operationTimeout=15000}) {
    this.bundlePath=typeof bundle==='string'?bundle:null;
    this.pkg=loadGraphPackage(bundle); Object.assign(this,this.pkg.content);
    this.order=validateGraph(this.plan,this.catalog); this.page=page;this.origin=new URL(page.url()).origin;this.timeout=operationTimeout;
    this.tools=new Map(this.catalog.tools.map(t=>[t.name,t]));
    mkdirSync(evidenceDir,{recursive:true});this.store=new StateStore(evidenceDir);
    if(this.store.load()?.run) {this.store.close();throw Error('GRAPH_RESTART_REQUIRES_REVIEW');}
    this.state='PREFLIGHT';this.version=0;this.results={};this.steps={};this.events=[];this.busy=false;this.returns=new Map();this.expectedRequests=[];
  }
  view() {return {schema:'mcp.graph-state/2',workflow_id:this.plan.id,state:this.state,state_version:this.version,run:this.run??null,current_node:this.current?.id??null,
    task:{description:this.plan.description??null,parameters:Object.entries(this.plan.input_schema.properties??{}).map(([name,p])=>({name,label:p.title??name}))},input:this.input??null,field_inputs:this.current?.input??{},
    nodes:this.plan.nodes.map(n=>({id:n.id,tool:n.tool,status:this.steps[n.id]??'pending'})),outputs:this.results,handoff:this.handoff??null,error:this.error??null,events:this.events.slice(-50)};}
  save(extra={}) {this.version=this.store.save({run:this.run,state:this.state,outputs:this.results,steps:this.steps,handoff:this.handoff,bundle_revision:this.pkg.revision,error:this.error},{expectedVersion:this.version,...extra});}
  record(type,data={}) {const event={seq:this.store.lastSequence()+1,at:new Date().toISOString(),type,...data};this.store.event(event);this.events.push(event);}
  async attach() {
    this.owner=randomUUID();
    await this.page.exposeBinding('__graphSubmitted',(_source,{values,wire,provisional})=>{if(['HUMAN_ACTIVE','RECONCILING'].includes(this.state)){this.humanSnapshot={values,wire};if(!provisional)this.humanSubmitted=true;}});
    await this.page.exposeBinding('__graphResponse',(_source,value)=>{if(value.status>=200&&value.status<300)this.resolveReceipt?.({body:value.body,request:this.expectedRequests[0]});else this.rejectReceipt?.(Error('WRITE_RESPONSE_FAILED'));});
    await this.page.addInitScript(observeResponses);await this.page.evaluate(observeResponses);
    await this.page.addInitScript(readFileSync(new URL('./control.js',import.meta.url),'utf8'));
    await this.page.addInitScript(owner=>{window.__graphOwner=owner;window.__graphDocument=crypto.randomUUID();},this.owner);
    await this.page.evaluate(readFileSync(new URL('./control.js',import.meta.url),'utf8'));
    await this.page.evaluate(owner=>{window.__graphOwner=owner;window.__graphDocument=crypto.randomUUID();},this.owner);
    this.onRequest=req=>{
      if(!this.expectedWrite || req.method()!==this.expectedWrite.method || req.url()!==this.origin+this.expectedWrite.path)return;
      this.expectedRequests.push(req);this.record('write.observed',{node:this.current.id,request_count:this.expectedRequests.length,owner:this.state});
      // Persist human submission intent as well; a crash never permits replay.
      if(!this.action) {this.action={action_id:randomUUID(),effect_key:this.current.id,run_id:this.run.id,status:'started'};this.save({action:this.action});}
      const observed=new Promise((done,reject)=>{this.resolveReceipt=done;this.rejectReceipt=reject;});
      const raw=req.response().then(async res=>{
        check(res,'WRITE_RESPONSE_FAILED');
        if(res.ok())return {body:await res.json(),request:req};
        // A document-navigation write may answer with a redirect: the receipt is
        // the final same-origin URL, decoded by the existing pointer/pattern rules.
        const navigation=this.bindings.nodes[this.current?.id]?.navigation;
        const location=res.headers()['location'];
        check(navigation==='document' && [301,302,303,307,308].includes(res.status()) && typeof location==='string' && location.length>0,'WRITE_RESPONSE_FAILED');
        const origin=new URL(res.url()).origin;
        check(new URL(location,origin).origin===origin,'WRITE_REDIRECT_CROSS_ORIGIN');
        let redirected=req;
        while(redirected.redirectedTo()!==null)redirected=redirected.redirectedTo();
        const final=await redirected.response(),url=final?new URL(final.url()):null;
        check(final && final.ok() && url && url.origin===origin,'WRITE_REDIRECT_FAILED');
        return {body:{redirect:url.pathname+url.search},request:req};
      });
      this.responsePromise=Promise.any([observed,raw]).catch(()=>{throw Error('WRITE_RESPONSE_FAILED');});this.responsePromise.catch(()=>{});
    };
    this.page.on('request',this.onRequest);await this.control();
  }
  async control() {await this.page.evaluate(({state,released})=>window.__externalControl?.({human:released||state==='HUMAN_ACTIVE',automation:false,state}),{state:this.state,released:!!this.released}).catch(()=>{});}
  async release() {
    check(!this.busy&&['PREFLIGHT','COMPLETED','RECOVERY_REQUIRED'].includes(this.state),'RELEASE_UNAVAILABLE');
    this.released=true;this.record('runtime.released');await this.control();return {released:true};
  }
  async guard() {
    check(!this.released,'RUNTIME_RELEASED');
    if(this.bundlePath)check(loadGraphPackage(this.bundlePath).revision===this.pkg.revision,'PACKAGE_CHANGED');
    check(new URL(this.page.url()).origin===this.origin,'ORIGIN_CHANGED');
    check(await this.page.evaluate(owner=>window.__graphOwner===owner,this.owner),'PAGE_OWNER_CHANGED');
    check(!this.error,'RECOVERY_REQUIRED');
  }
  async read(tool,args) {
    const request=requestFor(this.tools.get(tool),args);
    this.record('mcp.read',{node:this.current?.id,tool,arguments:args,...(request.response?.scan?{scan:{pages_max:request.response.scan.max??100}}:{})});
    const fetchText=async path=>await this.page.evaluate(async ({origin,path,method,body,timeout})=>{
      if(location.origin!==origin)throw Error('ORIGIN_CHANGED');
      const response=await fetch(path,{method,credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(timeout),
        ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
      if(!response.ok)throw Error('READ_HTTP_'+response.status);return response.text();
    },{origin:this.origin,path,method:request.method,body:request.body,timeout:this.timeout});
    if(request.response?.scan) {
      // Bounded content-addressed scan over the list's own declared pages:
      // every page the list reports is read (no silent truncation), the row
      // must match every active criterion, and exactly one global match is
      // required — zero or many stop loudly instead of guessing a row.
      const scan=request.response.scan;
      check(scan.criteria.some(c=>c.needle!==undefined),'SCAN_CRITERION_MISSING');
      const max=scan.max??100;
      const pageText=page=>{
        const url=new URL(request.path,this.origin);url.searchParams.set(scan.page,String(page));
        return fetchText(url.pathname+url.search);
      };
      const first=await this.page.evaluate(scanPage,{text:await pageText(1),scan,withPages:true});
      check(first.pages<=max,'SCAN_PAGES_EXCEEDED: '+first.pages+'>'+max);
      const matches=[...first.matches];
      for(let number=2;number<=first.pages;number++)matches.push(...(await this.page.evaluate(scanPage,{text:await pageText(number),scan})).matches);
      check(matches.length===1,matches.length===0?'SCAN_MATCH_NOT_FOUND':'SCAN_MATCH_NOT_UNIQUE');
      this.record('scan.located',{node:this.current?.id,tool,pages_scanned:first.pages,matches:matches.length});
      return matches[0];
    }
    const text=await fetchText(request.path);
    return this.page.evaluate(decodeResponse,{text,response:request.response});
  }
  async identity() {
    const b=this.bindings.identity,result=await this.read(b.tool,b.arguments??{}),ids=b.pointers.map(p=>pointer(result,p));
    check(ids.every(v=>(typeof v==='string'&&v.length>0)||typeof v==='number'),'IDENTITY_MISSING');
    if(this.principal)check(equal(ids,this.principal),'PRINCIPAL_CHANGED');else this.principal=ids;
  }
  context(extra={}) {return {input:this.input,...this.results,...extra};}
  async locked(fn) {
    check(!this.busy,'RUNTIME_BUSY');this.busy=true;
    try{return await fn();}catch(error){this.error=error.message;this.state='RECOVERY_REQUIRED';if(this.action){this.action.status='unknown';this.save({action:this.action});}else this.save();this.record('runtime.stopped',{message:error.message});await this.control();throw error;}finally{this.busy=false;}
  }
  async start(input={}) {
    check(!this.run,'RUN_ALREADY_STARTED');
    // A declared input_schema default is applied when the caller omits the
    // parameter — the same explicit-default semantics as field intent
    // "default", keeping missing, explicit empty and default distinct (an
    // explicit null still fails the schema, an omitted property without a
    // declared default still flows to the node's field policy). Applied to a
    // copy: start() must never mutate the caller's object.
    input={...input};
    for(const [name,p] of Object.entries(this.plan.input_schema?.properties??{}))
      if(input[name]===undefined && p?.default!==undefined)input[name]=structuredClone(p.default);
    check(ajv.validate(this.plan.input_schema,input),'INVALID_INPUT: '+ajv.errorsText());
    return this.locked(async()=>{this.run={id:randomUUID(),workflow_id:this.plan.id};this.input=structuredClone(input);this.state='RUNNING';this.save();await this.guard();await this.identity();return this.advance();});
  }
  async open(node,values) {
    const b=this.bindings.nodes[node.id];
    const path=b.page.path.replace(/\{([^}]+)\}/g,(_,key)=>{
      const value=values[key]??(node.arguments[key]?evaluate(node.arguments[key],this.context({fields:values})):undefined);
      check(typeof value==='string'||typeof value==='number','PAGE_ARGUMENT_MISSING: '+key);return encodeURIComponent(value);
    });
    check(new URL(path,this.origin).origin===this.origin,'PAGE_ORIGIN');
    if(this.page.url()!==this.origin+path)await this.page.goto(this.origin+path,{waitUntil:'domcontentloaded',timeout:this.timeout});
    await this.control();await this.guard();
    if(b.page.open) { // Only entrance/navigation, never business submit.
      const visible=b.form && await this.page.locator(b.form).isVisible();
      if(!visible){await this.page.evaluate(()=>window.__externalControl({human:false,automation:true,state:'RUNNING'}));try{for(const selector of [].concat(b.page.open))await this.page.locator(selector).click({timeout:this.timeout});}finally{await this.control();}}
    }
    if(b.form){await this.page.locator(b.form).waitFor({state:'visible',timeout:this.timeout});await this.page.waitForFunction(formOperation,{binding:b,operation:'ready'},{timeout:this.timeout});}
    this.formUrl=this.page.url();this.document=await this.page.evaluate(()=>window.__graphDocument);
    this.record('page.bound',{node:node.id,path:new URL(this.page.url()).pathname});
  }
  async snapshot() {return this.page.evaluate(formOperation,{binding:this.bindings.nodes[this.current.id],operation:'snapshot'});}
  async wireSnapshot() {return this.page.evaluate(formOperation,{binding:this.bindings.nodes[this.current.id],operation:'wire'});}
  // Write arguments resolve label-keyed fields to their selected option values.
  writeArgs() {
    const fields={...this.fields};
    for(const [name,f] of Object.entries(this.bindings.nodes[this.current.id].fields??{}))if(f.by==='label')fields[name]=this.wire?.[name];
    return resolveMap(this.current.arguments,this.context({fields}));
  }
  validateFields(values,{partial=false}={}) {
    for(const [name,f] of Object.entries(this.current.fields??{})) {
      if(partial && values[name]===undefined)continue;
      if(values[name]===undefined && f.intent==='optional')continue;
      check(ajv.validate(f.schema,values[name]),'INVALID_FIELD: '+name);
    }
  }
  async advance() {
    for(const node of this.order) {
      if(this.steps[node.id])continue;
      this.current=node;this.action=null;this.responsePromise=null;this.expectedRequests=[];this.expectedWrite=null;this.handoff=null;this.wire=null;
      if(node.when) {const value=evaluate(node.when.value,this.context());if(!(Object.hasOwn(node.when,'exists')?(value!==undefined)===node.when.exists:equal(value,node.when.equals))) {this.steps[node.id]='skipped';this.save();continue;}}
      check((node.depends_on??[]).every(id=>this.steps[id]),'DEPENDENCY_UNFINISHED');
      await this.guard();await this.identity();
      if(node.type==='read') {
        const args=resolveMap(node.arguments,this.context());await this.open(node,args);
        this.results[node.id]=pointer(await this.read(node.tool,args),node.output??'');check(this.results[node.id]!==undefined,'OUTPUT_MISSING');
        this.steps[node.id]='completed';this.save();continue;
      }
      const values=resolveMap(node.input??{},this.context());
      for(const [name,f] of Object.entries(node.fields??{}))if(values[name]===undefined && f.intent==='default')values[name]=structuredClone(f.default);
      this.validateFields(values,{partial:true});await this.open(node,values);
      // Separate renders preserve native derivations and dependencies in input order.
      for(const [name,value] of Object.entries(values)) {
        await this.page.evaluate(formOperation,{binding:this.bindings.nodes[node.id],operation:'fill',values:{[name]:value}});
        await this.page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      }
      this.baseline=await this.snapshot();
      for(const [name,value] of Object.entries(values))check(equal(this.baseline[name],value),'FILL_NOT_APPLIED: '+name);
      this.fields=this.baseline;this.wire=await this.wireSnapshot();this.missing=Object.entries(node.fields??{}).filter(([name,f])=>['required','confirm'].includes(f.intent)&&values[name]===undefined).map(([name])=>name);
      this.expectedWrite=requestFor(this.tools.get(node.tool),this.writeArgs());
      await this.page.evaluate(request=>{window.__graphExpectedRequest=request;},this.expectedWrite);
      if(this.missing.length || this.takeoverRequested) return this.waitForHuman();
      await this.submitAndVerify();
      if(this.state==='WAITING_USER')return this.view();
    }
    this.state='COMPLETED';this.current=null;this.handoff=null;this.save();await this.control();return this.view();
  }
  async waitForHuman() {
    this.state='WAITING_USER';this.takeoverRequested=false;
    this.handoff={id:randomUUID(),node:this.current.id,missing:[...this.missing],reason:this.missing.length?'missing_input':'requested'};
    this.record('handoff.required',{...this.handoff});this.save();await this.control();return this.view();
  }
  requestTakeover() {check(['RUNNING','WAITING_USER','HUMAN_ACTIVE'].includes(this.state),'TAKEOVER_UNAVAILABLE');this.takeoverRequested=true;return {requested:true,state:this.state};}
  async accept(id=this.handoff?.id) {
    check(!this.busy && this.state==='WAITING_USER' && id===this.handoff?.id,'HANDOFF_UNAVAILABLE');
    await this.guard();this.humanSnapshot=null;this.humanSubmitted=false;await this.page.evaluate(formOperation,{binding:this.bindings.nodes[this.current.id],operation:'arm'});
    this.state='HUMAN_ACTIVE';this.save();await this.control();return this.view();
  }
  async verify() {
    const deadline=Date.now()+this.timeout;
    while(!this.responsePromise && Date.now()<deadline)await delay(20);
    check(this.responsePromise,'WRITE_OUTCOME_UNKNOWN');
    let timer;
    const receipt=await Promise.race([this.responsePromise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('WRITE_OUTCOME_UNKNOWN')),this.timeout);})]).finally(()=>clearTimeout(timer));
    const navigation=this.bindings.nodes[this.current.id].navigation;
    if(navigation && navigation!=='none')await this.page.waitForURL(url=>url.href!==this.formUrl,{waitUntil:'domcontentloaded',timeout:this.timeout});
    check(this.expectedRequests.length===1,'MULTIPLE_WRITES');
    await verifyRequestBody(receipt.request,this.expectedWrite);
    await this.guard();await this.identity();
    const decoded=decodeResponse({text:JSON.stringify(receipt.body),response:this.expectedWrite.response});
    const n=this.current, context=this.context({fields:this.fields,receipt:decoded});
    if(n.verify.absent) {
      // Absence verification: the official scan must walk its declared pages
      // and find exactly zero rows for the located record. A row still
      // present, an ambiguous match or any transport failure stops loudly —
      // only SCAN_MATCH_NOT_FOUND proves the deletion through the read face.
      let notFound=false;
      try{await this.read(n.verify.tool,resolveMap(n.verify.arguments,context));}
      catch(error){check(error.message==='SCAN_MATCH_NOT_FOUND','READBACK_MISMATCH: '+error.message);notFound=true;}
      check(notFound,'READBACK_STILL_PRESENT');
      this.results[n.id]=pointer(decoded,n.output??'');check(this.results[n.id]!==undefined,'OUTPUT_MISSING');
    } else {
      const record=pointer(await this.read(n.verify.tool,resolveMap(n.verify.arguments,context)),n.verify.pointer);
      check(record!==undefined,'RECORD_MISSING');
      for(const [field,path] of Object.entries(n.verify.equals))check(equal(pointer(record,path),this.fields[field]),'READBACK_MISMATCH: '+field);
      this.results[n.id]=pointer(record,n.output??'');check(this.results[n.id]!==undefined,'OUTPUT_MISSING');
    }
    this.steps[n.id]='completed';this.action.status='completed';this.save({action:this.action});
    this.record('node.verified',{node:n.id,tool:n.tool,request_count:this.expectedRequests.length,...(n.verify.absent?{absent:true}:{})});this.expectedWrite=null;
  }
  async submitAndVerify() {
    this.validateFields(this.fields);await this.guard();await this.identity();
    check(this.state==='RUNNING','AUTOMATION_NOT_OWNER');
    check(this.page.url()===this.formUrl && await this.page.evaluate(()=>window.__graphDocument)===this.document,'FORM_DOCUMENT_CHANGED');
    check(equal(await this.snapshot(),this.fields),'FORM_VALUES_CHANGED');
    if(this.takeoverRequested)return this.waitForHuman();
    this.wire=await this.wireSnapshot();
    const args=this.writeArgs();
    this.expectedWrite=requestFor(this.tools.get(this.current.tool),args);
    await this.page.evaluate(request=>{window.__graphExpectedRequest=request;},this.expectedWrite);
    this.action={action_id:randomUUID(),effect_key:this.current.id,run_id:this.run.id,status:'started'};this.save({action:this.action});
    this.record('mcp.form',{node:this.current.id,tool:this.current.tool,arguments:args});
    await this.page.evaluate(formOperation,{binding:this.bindings.nodes[this.current.id],operation:'submit',request:this.expectedWrite}).catch(error=>{if(!this.responsePromise)throw error;});
    await this.verify();
  }
  async handBack(id,version,{accept_current_content=false}={}) {
    const prior=this.store.returned(id);if(prior?.status==='returned')return prior.result;
    if(this.returns.has(id))return this.returns.get(id);
    check(!this.busy && this.state==='HUMAN_ACTIVE' && this.handoff?.id===id,'HANDOFF_UNAVAILABLE');
    check(version===this.version,'STATE_VERSION_CONFLICT');
    const operation=this.locked(async()=>{
      this.state='RECONCILING';this.save({claim:{id,version}});await this.control();await this.guard();await this.identity();
      if(this.humanSubmitted && !this.expectedRequests.length) {
        const deadline=Date.now()+this.timeout;while(!this.expectedRequests.length&&Date.now()<deadline)await delay(20);
        check(this.expectedRequests.length,'HUMAN_SUBMISSION_OUTCOME_UNKNOWN');
      }
      if(this.expectedRequests.length) {
        // User's submitted body becomes authoritative only after schema and readback checks.
        // Snapshot was captured at the submit event before native navigation.
        check(this.humanSnapshot,'HUMAN_SUBMISSION_SNAPSHOT_MISSING');this.fields=this.humanSnapshot.values;this.wire=this.humanSnapshot.wire;this.validateFields(this.fields);
        this.expectedWrite=requestFor(this.tools.get(this.current.tool),this.writeArgs());
        await this.verify();
      } else {
        check(this.page.url()===this.formUrl && await this.page.evaluate(()=>window.__graphDocument)===this.document,'FORM_DOCUMENT_CHANGED');
        const current=await this.snapshot();
        this.missing=this.missing.filter(name=>!accept_current_content && equal(current[name],this.baseline[name]));
        this.fields=current;
        if(this.missing.length) {const result=await this.waitForHuman();this.save({returned:{id,status:'returned',result}});return result;}
        this.state='RUNNING';await this.submitAndVerify();
        if(this.state==='WAITING_USER'){const result=this.view();this.save({returned:{id,status:'returned',result}});return result;}
      }
      this.state='RUNNING';const result=await this.advance();this.save({returned:{id,status:'returned',result}});return result;
    });
    this.returns.set(id,operation);try{return await operation;}finally{this.returns.delete(id);}
  }
  async close() {if(this.closed)return;this.closed=true;this.page.off('request',this.onRequest);await this.control();this.store.close();}
}
