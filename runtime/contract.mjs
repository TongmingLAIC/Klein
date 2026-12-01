import Ajv from 'ajv';
import { isDeepStrictEqual } from 'node:util';
export const ajv = new Ajv({ allErrors: true, strictTypes: false, strictSchema: true });
export const equal = isDeepStrictEqual;
export function check(condition, message) { if (!condition) throw Error(message); }
export function pointer(value, path) {
  check(typeof path === 'string' && (path === '' || /^\//.test(path)), 'INVALID_POINTER');
  return path === '' ? value : path.slice(1).split('/').reduce((v, key) => {
    key = key.replaceAll('~1', '/').replaceAll('~0', '~');
    return v != null && Object.hasOwn(v, key) ? v[key] : undefined;
  }, value);
}
export function evaluate(expr, context) {
  if (Object.hasOwn(expr, 'literal')) return structuredClone(expr.literal);
  if (Object.hasOwn(expr, 'object')) return Object.fromEntries(Object.entries(expr.object).map(([k,v]) => [k,evaluate(v,context)]).filter(([,v]) => v !== undefined));
  if (Object.hasOwn(expr, 'array')) return expr.array.map(v => evaluate(v,context));
  return pointer(context[expr.from], expr.path);
}
export function resolveMap(map, context) {
  const assertReferences=expr=>{
    if(expr.from && expr.from!=='input')check(pointer(context[expr.from],expr.path)!==undefined,'OUTPUT_REFERENCE_MISSING: '+expr.from+expr.path);
    if(expr.object)for(const value of Object.values(expr.object))assertReferences(value);
    if(expr.array)for(const value of expr.array)assertReferences(value);
  };
  for(const expr of Object.values(map))assertReferences(expr);
  return Object.fromEntries(Object.entries(map).map(([key,expr]) => [key,evaluate(expr,context)]).filter(([,value]) => value !== undefined));
}
export function validateExpression(expr, allowed) {
  check(expr && typeof expr === 'object' && !Array.isArray(expr), 'EXPRESSION_REQUIRED');
  if (Object.hasOwn(expr,'literal')) { check(Object.keys(expr).length===1,'EXPRESSION_KEYS'); return; }
  if (expr.object) { check(Object.keys(expr).length===1,'EXPRESSION_KEYS'); for(const v of Object.values(expr.object)) validateExpression(v,allowed); return; }
  if (Array.isArray(expr.array)) { check(Object.keys(expr).length===1,'EXPRESSION_KEYS'); for(const v of expr.array) validateExpression(v,allowed); return; }
  check(Object.keys(expr).length===2 && allowed.has(expr.from),'UNRESOLVED_REFERENCE: '+expr.from);
  pointer({},expr.path);
}
const keys = (obj, allowed) => check(Object.keys(obj).every(k=>allowed.includes(k)), 'UNKNOWN_KEYS: '+Object.keys(obj).filter(k=>!allowed.includes(k)).join(','));
export function validateGraph(plan, catalog) {
  check(plan.schema==='mcp.workflow/2','GRAPH_VERSION');
  keys(plan,['schema','id','description','input_schema','nodes']);
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(plan.id),'WORKFLOW_ID');
  check(plan.input_schema?.type==='object','INPUT_SCHEMA_REQUIRED'); ajv.compile(plan.input_schema);
  check(Array.isArray(plan.nodes) && plan.nodes.length>0,'NODES_REQUIRED');
  const tools = new Map(catalog.tools.map(t=>[t.name,t]));
  check(tools.size===catalog.tools.length,'DUPLICATE_TOOL');
  const ids = new Set(plan.nodes.map(n=>n.id));
  check(ids.size===plan.nodes.length,'DUPLICATE_NODE');
  const sorted=[], pending=[...plan.nodes];
  while(pending.length) {
    const i=pending.findIndex(n=>(n.depends_on??[]).every(id=>sorted.some(v=>v.id===id)));
    check(i>=0,'CYCLIC_OR_UNKNOWN_DEPENDENCY'); sorted.push(pending.splice(i,1)[0]);
  }
  const ancestors = new Map();
  for(const n of sorted) {
    check(/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(n.id) && !['input','fields','receipt'].includes(n.id),'NODE_ID');
    keys(n,['id','type','tool','depends_on','when','arguments','input','fields','verify','output']);
    check(['read','form'].includes(n.type),'NODE_TYPE_UNSUPPORTED');
    const deps = new Set((n.depends_on??[]).flatMap(id=>[id,...ancestors.get(id)])); ancestors.set(n.id,deps);
    const allowed = new Set(['input',...deps]);
    if(n.when) { keys(n.when,['value','equals','exists']); check(Object.hasOwn(n.when,'equals')!==Object.hasOwn(n.when,'exists'),'CONDITION_OPERATOR'); if(Object.hasOwn(n.when,'exists')) check(typeof n.when.exists==='boolean','CONDITION_EXISTS'); validateExpression(n.when.value,allowed); }
    const tool=tools.get(n.tool); check(tool?.request,'TOOL_NOT_IN_CATALOG: '+n.tool);
    validateRequest(tool.request);
    if(n.type==='read') {
      check(!tool.request.encoding,'READ_ENCODING_UNSUPPORTED');
      check(!n.fields && !n.input && !n.verify,'READ_NODE_SHAPE');
      // Reads must be proven safe: an Agent-declared effect:"read", or an
      // unmarked GET. An explicit write marker (a GET that deletes or mutates
      // server state) can never serve as a read, however safe GET looks.
      check(tool.effect!=='write' && (tool.effect==='read'||tool.request.method==='GET'),'READ_EFFECT_UNPROVEN: '+n.tool);
    } else {
      // Writes require a proven write verb: non-GET by method, or a GET the
      // Agent explicitly marked effect:"write" after reviewing the source (a
      // navigation-shaped write such as a delete link). An unmarked GET stays
      // a read and can never be a form node's tool.
      check(tool.effect==='write' || !['GET','HEAD'].includes(tool.request.method),'FORM_REQUIRES_WRITE');
      check(tool.request.response?.format!=='html','WRITE_RECEIPT_FORMAT_UNSUPPORTED');
      // A fieldless action node (for example a delete) carries no form fields:
      // legitimate only when the write tool takes no body/query/native fields,
      // so every wire argument is a path argument resolved from ancestors.
      const fieldless=!n.fields || Object.keys(n.fields).length===0;
      if(fieldless) {
        check(!tool.request.body && !tool.request.query && !tool.request.native_fields,'FIELDLESS_WRITE_ARGUMENTS');
        check(!n.input || Object.keys(n.input).length===0,'FIELDLESS_INPUT');
      } else check(n.fields && Object.keys(n.fields).length>0 && n.input,'FORM_FIELDS_REQUIRED');
      if(!fieldless) for(const [name,f] of Object.entries(n.fields)) {
        check(!['__proto__','constructor','prototype'].includes(name),'FIELD_NAME');
        keys(f,['schema','intent','default']); ajv.compile(f.schema);
        check(['required','confirm','optional','default','derived'].includes(f.intent),'FIELD_INTENT');
        if(f.intent==='default') check(Object.hasOwn(f,'default') && ajv.validate(f.schema,f.default),'INVALID_DEFAULT');
      }
      for(const [name,expr] of Object.entries(n.input)) { check(n.fields[name] && n.fields[name].intent!=='derived','UNKNOWN_OR_DERIVED_INPUT'); validateExpression(expr,allowed); }
      allowed.add('fields');
      // Absence verification (a delete): the official read face must be the
      // shared paginated scan, and the engine accepts exactly SCAN_MATCH_NOT_
      // FOUND after walking the declared pages — a row still present, an
      // ambiguous match or a transport error all fail loudly.
      const absent=n.verify?.absent===true;
      if(n.verify?.absent!==undefined)check(n.verify.absent===true,'VERIFY_ABSENT_RULE');
      check(n.verify?.tool && (absent ? n.verify.equals===undefined || Object.keys(n.verify.equals).length===0 : n.verify.equals && Object.keys(n.verify.equals).length>0),'VERIFICATION_REQUIRED');
      keys(n.verify,['tool','arguments','pointer','equals','partial','absent']);
      const reader=tools.get(n.verify.tool); check(reader?.request && reader.effect!=='write' && (reader.effect==='read'||reader.request.method==='GET'),'VERIFY_EFFECT_UNPROVEN'); validateRequest(reader.request);
      check(!reader.request.encoding,'READ_ENCODING_UNSUPPORTED');validateArguments(reader,n.verify.arguments);
      if(absent) {
        check(reader.request.response?.scan,'VERIFY_ABSENT_SCAN_REQUIRED');
        check(!n.verify.equals || Object.keys(n.verify.equals).length===0,'VERIFY_ABSENT_EQUALS');
        check(!n.verify.partial || n.verify.partial.length===0,'VERIFY_ABSENT_PARTIAL');
        check(fieldless,'VERIFY_ABSENT_FIELDLESS');
      }
      for(const expr of Object.values(n.verify.arguments)) validateExpression(expr,new Set([...allowed,'receipt']));
      pointer({},n.verify.pointer);
      // partial names fields whose write is still checked on the wire but whose
      // official read face does not expose them; declared explicitly in the
      // reviewed graph instead of silently dropping the readback check.
      const partial=n.verify.partial??[];
      check(Array.isArray(partial)&&partial.every(f=>typeof f==='string'&&f.length>0)&&new Set(partial).size===partial.length,'VERIFY_PARTIAL_SHAPE');
      for(const [field,path] of Object.entries(n.verify.equals??{})) { check(n.fields[field],'VERIFY_FIELD_UNKNOWN'); check(!partial.includes(field),'VERIFY_PARTIAL_OVERLAP'); pointer({},path); }
      check(equal([...Object.keys(n.verify.equals??{}),...partial].sort(),Object.keys(n.fields??{}).sort()),'VERIFY_ALL_FIELDS_REQUIRED');
    }
    check(n.arguments && typeof n.arguments==='object','ARGUMENTS_REQUIRED');
    validateArguments(tool,n.arguments);
    for(const expr of Object.values(n.arguments)) validateExpression(expr,allowed);
    pointer({},n.output??'');
  }
  return sorted;
}
export function validateRequest(request) {
  keys(request,['method','path','body','query','encoding','native_fields','response']);
  if(request.encoding!==undefined)check(request.encoding==='form-data' && request.method!=='GET','REQUEST_ENCODING');
  // native_fields apply to multipart and to native urlencoded/JSON writes alike.
  if(request.native_fields){check(request.method!=='GET','NATIVE_FIELDS_METHOD');for(const [name,f] of Object.entries(request.native_fields)){check(!Object.hasOwn(request.body??{},name),'NATIVE_FIELD_OVERLAP');keys(f,['opaque','literal']);check(f.opaque===true?Object.keys(f).length===1:typeof f.literal==='string'&&Object.keys(f).length===1,'NATIVE_FIELD_RULE');}}
  if(request.response) {
    const r=request.response;keys(r,['format','fields','scan']);check(['json','html'].includes(r.format),'RESPONSE_FORMAT');
    // A paginated list scan replaces the single-response projection: the row
    // is addressed by content (criterion equals a tool argument resolved at
    // request time) instead of by position or by a unique selector, and the
    // engine walks the pages the list itself declares. The scan stays bounded
    // and content-addressed so callers can express "the row the page shows as
    // N / the row named X" without search endpoints; ambiguity or absence
    // stops loudly at run time.
    if(r.scan!==undefined) {
      check(r.format==='html'&&!r.fields,'RESPONSE_SCAN_EXCLUSIVE');
      const s=r.scan;keys(s,['row','page','pages','criteria','fields','max']);
      check(typeof s.row==='string'&&s.row,'SCAN_ROW_SELECTOR');
      check(/^[\w-]+$/.test(s.page),'SCAN_PAGE_PARAM');
      check(s.pages&&typeof s.pages==='object'&&!Array.isArray(s.pages)&&Object.keys(s.pages).length===2&&typeof s.pages.pattern==='string'&&s.pages.pattern.length>0&&s.pages.pattern.length<=250&&s.pages.type==='integer','SCAN_PAGES_RULE');new RegExp(s.pages.pattern);
      check(Array.isArray(s.criteria)&&s.criteria.length>0,'SCAN_CRITERIA_REQUIRED');
      for(const c of s.criteria){check(c&&typeof c==='object'&&!Array.isArray(c),'SCAN_CRITERION_RULE');keys(c,['arg','cell','attribute','equals']);check(typeof c.arg==='string'&&/^[\w-]+$/.test(c.arg),'SCAN_CRITERION_ARG');check(c.equals===true,'SCAN_CRITERION_EQUALS');if(c.cell!==undefined)check(typeof c.cell==='string'&&c.cell,'SCAN_CRITERION_CELL');if(c.attribute!==undefined)check(typeof c.attribute==='string'&&c.attribute,'SCAN_CRITERION_ATTRIBUTE');}
      check(s.fields&&typeof s.fields==='object'&&!Array.isArray(s.fields)&&Object.keys(s.fields).length>0,'SCAN_FIELDS_REQUIRED');
      for(const [name,f] of Object.entries(s.fields)){
        check(!['__proto__','constructor','prototype'].includes(name),'RESPONSE_FIELD_NAME');keys(f,['cell','attribute','type','normalize','pattern']);
        if(f.attribute!==undefined)check(typeof f.attribute==='string'&&f.attribute,'RESPONSE_ATTRIBUTE');
        if(f.cell!==undefined)check(typeof f.cell==='string'&&f.cell,'SCAN_FIELD_CELL');
        if(f.type!==undefined)check(['string','integer'].includes(f.type),'RESPONSE_TYPE');
        if(f.normalize!==undefined)check(f.normalize==='lf','RESPONSE_NORMALIZATION');
        if(f.pattern!==undefined){check(typeof f.pattern==='string'&&f.pattern.length<=250,'RESPONSE_PATTERN');new RegExp(f.pattern);}
      }
      if(s.max!==undefined)check(Number.isInteger(s.max)&&s.max>=1&&s.max<=1000,'SCAN_MAX_RULE');
      check(request.method==='GET'&&!request.body&&!request.query&&!request.encoding&&!request.native_fields,'SCAN_REQUEST_SHAPE');
    } else {
    check(r.fields&&Object.keys(r.fields).length,'RESPONSE_FIELDS_REQUIRED');
    for(const [name,f] of Object.entries(r.fields)){
      check(!['__proto__','constructor','prototype'].includes(name),'RESPONSE_FIELD_NAME');keys(f,['selector','attribute','pointer','pattern','type','normalize','index']);
      if(r.format==='html')check(typeof f.selector==='string'&&f.selector&&!Object.hasOwn(f,'pointer'),'RESPONSE_SELECTOR');else {check(!f.selector&&!f.attribute,'JSON_RESPONSE_FIELD');pointer({},f.pointer);}
      // Positional selection for server-rendered lists: index names a tool
      // argument resolved at read time to the 1-based ordinal of the matched
      // element (the row number the page itself shows). Static positional needs
      // keep using :nth-child inside the selector; index exists for runtime
      // addressing ("row N" from the caller's input).
      if(f.index!==undefined)check(r.format==='html'&&f.index&&typeof f.index==='object'&&!Array.isArray(f.index)&&Object.keys(f.index).length===1&&typeof f.index.arg==='string'&&/^[\w-]+$/.test(f.index.arg),'RESPONSE_INDEX_RULE');
      if(f.attribute!==undefined)check(typeof f.attribute==='string'&&f.attribute,'RESPONSE_ATTRIBUTE');
      if(f.type!==undefined)check(['string','integer'].includes(f.type),'RESPONSE_TYPE');
      if(f.normalize!==undefined)check(f.normalize==='lf','RESPONSE_NORMALIZATION');
      if(f.pattern!==undefined){check(typeof f.pattern==='string'&&f.pattern.length<=250,'RESPONSE_PATTERN');new RegExp(f.pattern);}
    }
    }
  }
  check(['GET','POST','PUT','PATCH','DELETE'].includes(request.method),'HTTP_METHOD_UNSUPPORTED');
  check(typeof request.path==='string' && request.path.startsWith('/') && !request.path.startsWith('//') && !/[?#\\]/.test(request.path),'REQUEST_PATH');
  for(const match of request.path.matchAll(/\{([^}]+)\}/g)) check(/^[\w-]+$/.test(match[1]),'PATH_ARGUMENT');
  const visit=v=>{ if(v && typeof v==='object' && Object.hasOwn(v,'arg')) { check(typeof v.arg==='string' && Object.keys(v).length===1,'WIRE_MAPPING'); return; } if(v && typeof v==='object' && Object.hasOwn(v,'literal')) {check(Object.keys(v).length===1,'WIRE_MAPPING');return;} if(v && typeof v==='object') for(const x of Object.values(v))visit(x); };
  visit(request.body); visit(request.query);
}
export function validateArguments(tool,args) {
  check(args && typeof args==='object' && !Array.isArray(args),'ARGUMENTS_REQUIRED');
  const names=new Set([...tool.request.path.matchAll(/\{([^}]+)\}/g)].map(m=>m[1]));
  const visit=value=>{if(value && typeof value==='object'){if(Object.hasOwn(value,'arg'))names.add(value.arg);else if(!Object.hasOwn(value,'literal'))for(const v of Object.values(value))visit(v);}};
  visit(tool.request.body);visit(tool.request.query);
  // Indexed response fields and scan criteria consume tool arguments like
  // path/body/query mappings.
  if(tool.request.response?.format==='html')for(const f of Object.values(tool.request.response.fields??{}))if(f.index)visit(f.index);
  if(tool.request.response?.scan)for(const c of tool.request.response.scan.criteria)names.add(c.arg);
  check([...names].every(name=>Object.hasOwn(args,name)),'UNBOUND_TOOL_ARGUMENT: '+tool.name);
  check(Object.keys(args).every(name=>names.has(name)),'UNUSED_TOOL_ARGUMENT: '+tool.name);
}
export function requestFor(tool, args) {
  if(tool.inputSchema)check(ajv.validate(tool.inputSchema,args),'TOOL_INPUT_INVALID: '+tool.name);
  const mapping = v => {
    if(v && typeof v==='object' && Object.hasOwn(v,'arg')) { check(Object.hasOwn(args,v.arg),'MISSING_TOOL_ARGUMENT: '+v.arg); return args[v.arg]; }
    if(v && typeof v==='object' && Object.hasOwn(v,'literal'))return v.literal;
    if(Array.isArray(v))return v.map(mapping);
    if(v && typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,mapping(x)]));
    return v;
  };
  const path=tool.request.path.replace(/\{([^}]+)\}/g,(_,name)=>{check(args[name]!==undefined,'MISSING_PATH_ARGUMENT');return encodeURIComponent(args[name]);});
  const query=mapping(tool.request.query??{}), url=new URL(path,'http://runtime.invalid');
  for(const [k,v] of Object.entries(query)) { if(Array.isArray(v))for(const item of v)url.searchParams.append(k,String(item)); else if(v!==undefined)url.searchParams.set(k,String(v)); }
  // Resolve indexed response fields against the same argument set the request
  // was built with, so the decoder receives a concrete 1-based ordinal.
  const indexedResponse=response=>{
    if(!response?.fields)return response;
    const fields={};
    for(const [name,f] of Object.entries(response.fields)) {
      if(f.index===undefined){fields[name]=f;continue;}
      const value=args[f.index.arg];
      check(value!==undefined,'MISSING_TOOL_ARGUMENT: '+f.index.arg);
      check(Number.isInteger(value)&&value>=1,'RESPONSE_INDEX_INVALID: '+f.index.arg);
      fields[name]={...f,index:value};
    }
    return {...response,fields};
  };
  // Scan criteria resolve their needles from the same argument set: a missing
  // argument deactivates that criterion (at least one must survive — the
  // engine fails SCAN_CRITERION_MISSING otherwise, never scans on no
  // criterion).
  const scannedResponse=response=>{
    if(!response?.scan)return response;
    const criteria=response.scan.criteria.map(c=>{
      const value=args[c.arg];
      return value===undefined?{...c,needle:undefined}:{...c,needle:String(value)};
    });
    return {...response,scan:{...response.scan,criteria}};
  };
  const resolvedResponse=response=>scannedResponse(indexedResponse(response));
  return {method:tool.request.method,path:url.pathname+url.search,body:mapping(tool.request.body),...Object.fromEntries(['encoding','native_fields','response'].filter(k=>tool.request[k]!==undefined).map(k=>[k,k==='response'?resolvedResponse(tool.request[k]):tool.request[k]]))};
}
export function validateBindings(plan, catalog, profile) {
  validateGraph(plan,catalog);
  keys(profile,['schema','identity','nodes']); check(profile.schema==='mcp.bindings/2','BINDING_VERSION');
  check(profile.identity,'IDENTITY_REQUIRED');keys(profile.identity,['tool','arguments','pointers']);
  const identity=catalog.tools.find(t=>t.name===profile.identity?.tool);
  check(identity?.request && identity.effect!=='write' && (identity.effect==='read'||identity.request.method==='GET'),'IDENTITY_READ_REQUIRED');
  validateRequest(identity.request);
  check(!identity.request.encoding,'READ_ENCODING_UNSUPPORTED');
  validateArguments(identity,profile.identity.arguments??{});
  check(profile.identity.pointers?.length>0,'IDENTITY_POINTER_REQUIRED');
  for(const p of profile.identity.pointers)pointer({},p);
  check(equal(Object.keys(profile.nodes).sort(),plan.nodes.map(n=>n.id).sort()),'BINDING_NODE_MISMATCH');
  for(const n of plan.nodes) {
    const b=profile.nodes[n.id]; keys(b,['page','driver','form','fields','submitter','navigation','form_state']);
    check(b.page && typeof b.page.path==='string' && b.page.path.startsWith('/') && !b.page.path.startsWith('//') && !b.page.path.includes('\\'),'PAGE_PATH');
    keys(b.page,['path','open']);
    if(b.page.open)check((typeof b.page.open==='string'||Array.isArray(b.page.open))&&[].concat(b.page.open).length>0&&[].concat(b.page.open).every(s=>typeof s==='string'&&s),'PAGE_OPEN_SELECTOR');
    for(const m of b.page.path.matchAll(/\{([^}]+)\}/g))check(Object.hasOwn(n.arguments,m[1])||n.type==='form'&&n.fields?.[m[1]],'PAGE_TEMPLATE_FIELD');
    if(n.type==='read') { check(Object.keys(b).every(k=>k==='page'),'READ_BINDING_SHAPE'); continue; }
    check(['controlled-react','native-form','ajax-button'].includes(b.driver),'DRIVER_UNSUPPORTED');
    // ajax-button: the original page's own click handler issues the request.
    if(b.driver==='ajax-button')check(typeof b.submitter==='string' && b.submitter,'SUBMITTER_REQUIRED');
    if(b.form_state)check(b.driver==='controlled-react'&&b.form_state==='react-hook-form','FORM_STATE_UNSUPPORTED');
    check(!b.navigation || ['none','document','same-document'].includes(b.navigation),'NAVIGATION_MODE');
    check(typeof b.form==='string' && b.form,'FORM_SELECTOR');
    // A fieldless action node (graph declares no fields) binds only the
    // click-triggered driver: the original page's trigger element performs the
    // write; there is no form contract to fill or submit natively.
    if(!n.fields||Object.keys(n.fields).length===0)check(b.driver==='ajax-button','FIELDLESS_DRIVER');
    check(equal(Object.keys(b.fields??{}).sort(),Object.keys(n.fields??{}).sort()),'FIELD_BINDING_MISMATCH');
    check(new Set(Object.values(b.fields??{}).map(f=>f.state?'state:'+f.state:'selector:'+f.selector)).size===Object.keys(b.fields??{}).length,'DUPLICATE_FIELD_SELECTOR');
    // by:"label" selects keep human-readable field values; the wire value comes from the option.
    for(const m of b.page.path.matchAll(/\{([^}]+)\}/g)) {
      const arg=n.arguments?.[m[1]];
      const referenced=arg && arg.from==='fields' ? arg.path.slice(1) : m[1];
      check(!(n.type==='form' && b.fields?.[referenced]?.by),'PAGE_TEMPLATE_LABEL_FIELD');
    }
    for(const f of Object.values(b.fields??{})) {
      keys(f,['selector','codec','change','widget','state','by']);
      if(f.by){check(f.by==='label' && f.codec==='string' && !f.widget && !f.state && !f.change && ['native-form','ajax-button'].includes(b.driver),'FIELD_LABEL_MODE');}
      if(f.state){check(b.form_state==='react-hook-form'&&!f.selector&&!f.widget&&!f.change,'FORM_STATE_FIELD');check(typeof f.state==='string'&&/^[A-Za-z_][\w]*$/.test(f.state)&&!['constructor','__proto__','prototype'].includes(f.state),'FORM_STATE_FIELD_NAME');check(f.codec==='json','FORM_STATE_CODEC');}
      else {check(typeof f.selector==='string'&&f.selector,'FIELD_SELECTOR');if(b.driver==='controlled-react')check(['value','event'].includes(f.change),'REACT_CHANGE_MODE');}
      check(['string','number','boolean','json','strings'].includes(f.codec),'FIELD_CODEC');if(f.widget){check(b.driver==='native-form'&&f.codec==='string','WIDGET_DRIVER');validateWidget(f.widget);}
    }
  }
  return profile;
}
export function validateWidget(w) {
  keys(w,['path','read','write','container']);
  check(Array.isArray(w.path)&&w.path.length>0&&w.path.length<=3,'WIDGET_PATH');
  check([...w.path,w.read,w.write].every(k=>typeof k==='string'&&/^[A-Za-z_$][\w$]*$/.test(k)&&!['constructor','prototype','__proto__'].includes(k)),'WIDGET_MEMBER');
  check(typeof w.container==='string'&&w.container,'WIDGET_CONTAINER');
}
