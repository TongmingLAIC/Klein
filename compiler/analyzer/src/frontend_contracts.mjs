// Bounded, source-only abstract interpretation. Never imports/evaluates application code.
import {readJSONStdin} from './input.mjs';
import {createResolver} from './module_resolver.mjs';
import {typeSchema} from './type_schema.mjs';
import {indexDOM,stripServerTags} from './dom_bindings.mjs';
import {collectRoutes} from './dom_routes.mjs';
import {createElementIndex} from './dom_elements.mjs';
import path from 'node:path';
import traverseModule from '@babel/traverse';
import {parse, parseExpression} from '@babel/parser';
import {parse as parseSFC} from '@vue/compiler-sfc';
import {parse as parseTemplate} from '@vue/compiler-dom';
const traverse = traverseModule.default || traverseModule;
const options = {sourceType: 'unambiguous', plugins: ['jsx', 'typescript'], errorRecovery: false};
// JSP inline scripts interleave JavaScript with server-side holes: scriptlets
// `<% ... %>`, expressions `<%= ... %>`, EL `${...}` and taglib tags. Holes inside
// string literals stay verbatim (still valid JavaScript); holes in code position
// are replaced length-preserving so offsets and line numbers remain exact.
const JSP_CODE_HOLE = /<%--[\s\S]*?--%>|<%[=@!]?[\s\S]*?%>|\$\{[^}]{0,400}\}/y;
const JSP_STRING_HOLE = /<%[=@!]?[\s\S]*?%>|\$\{[^}]{0,400}\}|<\/?(?:c|fmt|fn|spring|form|sec|jsp):[^<>]{0,400}>/g;
function scanJSPScript(script) {
  const holes = [], chars = script.split('');
  let i = 0, state = 'code', seq = 0, scriptlet = false;
  const record = (m, inString) => {
    const hole = {start: m.index, end: m.index + m[0].length, expression: m[0].replace(/\s+/g, ' ').trim().slice(0, 200),
      inString, statement: !inString && m[0].startsWith('<%') && !m[0].startsWith('<%=')};
    holes.push(hole);
    return hole;
  };
  while (i < script.length) {
    const ch = script[i];
    if (state === 'line') {if (ch === '\n') state = 'code'; i++; continue;}
    if (state === 'block') {if (ch === '*' && script[i + 1] === '/') {state = 'code'; i += 2;} else i++; continue;}
    if (ch === '/' && script[i + 1] === '/') {state = 'line'; i += 2; continue;}
    if (ch === '/' && script[i + 1] === '*') {state = 'block'; i += 2; continue;}
    if ((ch === "'" || ch === '"') && script.indexOf(ch, i + 1) !== -1) {
      let j = i + 1;
      while (j < script.length) {if (script[j] === '\\') {j += 2; continue;} if (script[j] === ch) break; j++;}
      const end = Math.min(j, script.length), base = i;
      for (const m of script.slice(i, end).matchAll(JSP_STRING_HOLE)) record({...m, index: m.index + base}, true);
      i = end + 1; continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < script.length) {if (script[j] === '\\') {j += 2; continue;} if (script[j] === '`') break; j++;}
      i = Math.min(j, script.length) + 1; continue;
    }
    JSP_CODE_HOLE.lastIndex = i;
    const m = JSP_CODE_HOLE.exec(script);
    if (m && m.index === i) {
      const hole = record(m, false), len = hole.end - hole.start;
      if (hole.statement) {
        for (let k = hole.start; k < hole.end; k++) if (chars[k] !== '\n') chars[k] = ' ';
        if (/^<%(?![=@!-])/.test(m[0])) scriptlet = true;
      } else {
        const base = String(seq);
        const name = ['$jsp' + base, '$j' + base, '$' + base].map(c => c.length <= len ? c.padEnd(len, '_') : null).find(c => c && c.length === len);
        if (name) {hole.placeholder = name; for (let k = 0; k < len; k++) chars[hole.start + k] = name[k]; seq++;}
        else for (let k = hole.start; k < hole.end; k++) chars[k] = ' ';
      }
      i = hole.end; continue;
    }
    i++;
  }
  return {masked: chars.join(''), holes, scriptlet};
}
const literal = value => ({kind: 'literal', value});
const unknown = reason => ({kind: 'unknown', reason});
const object = fields => ({kind: 'object', fields});
const valueOf = v => v?.kind === 'literal' ? v.value : undefined;
const fnKinds = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod']);
const keyName = n => n && (!n.computed && n.key?.type === 'Identifier' ? n.key.name : n.key?.value);
const propName = n => n ? (!n.computed && n.property?.type === 'Identifier' ? n.property.name : n.property?.value) : undefined;
// ---- Table-driven pure-function registry (P1) --------------------------------
// Value semantics are fixed per row: the tool emits a wire-ready value and the
// runtime never executes source code, so only deterministic, side-effect-free
// helpers belong here. Extending coverage = adding rows; absent names fall
// through to the generic unknown path (parameterized downstream).
const PURE_GLOBAL_FUNCS = new Map(Object.entries({
  'String':'string','Number':'number','Boolean':'boolean','encodeURIComponent':'string','decodeURIComponent':'string',
  'parseInt':'number','parseFloat':'number','isNaN':'boolean','isFinite':'boolean',
}));
const JQUERY_PURE_FUNCS = new Map(Object.entries({'trim':'string'}));
const LODASH_PURE_FUNCS = new Map(Object.entries({
  'trim':'string','toString':'string','toNumber':'number','toInteger':'number','toSafeInteger':'number',
  'toLower':'string','toUpper':'string','snakeCase':'string','camelCase':'string','kebabCase':'string',
  'clamp':'number','defaultTo':'string','parseInt':'number','isNaN':'boolean','isNil':'boolean','isEmpty':'boolean',
}));
const BUILTIN_WRAPPER_TYPES = new Map(Object.entries({
  'toString':'string','valueOf':'string','toUpperCase':'string','toLowerCase':'string','trim':'string','trimStart':'string','trimEnd':'string',
  'padStart':'string','padEnd':'string','slice':'string','substring':'string','charAt':'string','concat':'string','replace':'string','replaceAll':'string','repeat':'string',
  'toFixed':'string','getTime':'number','getFullYear':'number','getMonth':'number','getDate':'number','getHours':'number','getMinutes':'number','getSeconds':'number',
}));
const PURE_METHOD_RETURN_TYPES = new Map(Object.entries({
  'toUpperCase':'string','toLowerCase':'string','trim':'string','trimStart':'string','trimEnd':'string',
  'padStart':'string','padEnd':'string','slice':'string','substring':'string','charAt':'string','concat':'string','replace':'string','replaceAll':'string','repeat':'string',
  'toFixed':'string','getTime':'number','getFullYear':'number','getMonth':'number','getDate':'number','getHours':'number','getMinutes':'number','getSeconds':'number',
}));
const DATE_INSTANCE_METHODS = new Map(Object.entries({
  'toISOString':'string','getTime':'number','getDate':'number','getDay':'number','getFullYear':'number','getMonth':'number','getHours':'number','getMinutes':'number','getSeconds':'number',
}));
// Members readable on statically-unknown namespaces (_ , Date): rows here only
// preserve the member name into the call layer; typing happens via the
// LODASH_PURE_FUNCS / DATE_INSTANCE_METHODS tables at call time.
const UNKNOWN_NAMESPACE_MEMBERS = new Set([
  ...LODASH_PURE_FUNCS.keys(), ...DATE_INSTANCE_METHODS.keys(),
]);
// Value constructors whose instances expose only registry-listed methods.
const PURE_CONSTRUCTORS = new Set(['Date']);
// EasyUI plugins that fetch their data over HTTP from the `url` option of the
// plugin call itself; the call is the request site (EasyUI sends it, not user
// code). Plugins without remote data (dialog, textbox, ...) stay unknown.
const EASYUI_DATA_WIDGETS = new Set(['datagrid', 'treegrid', 'combobox', 'combotree', 'combogrid', 'tree']);
// `.get/.post/...` reads on arbitrary receivers are usually Map/adapter access
// (echarts' model.get etc.); only plausible HTTP client receivers make the call
// a request-like site. Unambiguous names (fetch, ajax, ...) never need this.
const AMBIGUOUS_METHOD_NAMES = new Set(['get', 'post', 'put', 'patch', 'delete', 'request']);
const HTTP_CLIENT_RECEIVERS = new Set(['$', 'jQuery', 'axios', 'http', 'https', 'api', 'client', 'xhr', 'request', 'Ajax']);
const unique = xs => [...new Map(xs.map(x => [JSON.stringify(x), x])).values()];

export function analyzeFrontend(sources, settings = {}) {
  const modules = new Map(), nodePaths = new WeakMap(), owner = new WeakMap();
  const operations = [], controls = [], events = [], diagnostics = [];
  const requestSites=[], descriptorSites=[], callEdges=[], stateWrites=[], queryRegistrations=[], invalidations=[];
  const routes=[], navigations=[];
  const visibilityGuards=new Map();
  const callSiteIndex=[], functionIndex=new Map(), moduleNamespaces=new Map();
  const deferredStates=new Map(), promiseParamHints=new Map(), deferredParamLinks=new Map(), dynamicWrites=[], stateAssignments=new Map(), bindingAssignments=new Map();
  const schemaHints=new WeakMap();
  const promises=!!settings.inventory;
  const promise=v=>promises?{kind:'promise',value:v?.kind==='promise'?v.value:v}:v;
  const awaited=v=>v?.kind==='promise'?v.value:v;
  const deferredState=(v)=>v?.kind==='input'&&v.state_id&&(v.deferred||deferredStates.has(v.state_id));
  function deferredValues(stateIdValue){
    if(!deferredStates.has(stateIdValue))deferredStates.set(stateIdValue,[]);
    return deferredStates.get(stateIdValue);
  }
  const dom=settings.inventory?indexDOM(sources):null;
  // Interactive elements are indexed in inventory mode only; a UI graph is not
  // part of the request-contract answer and would otherwise cost every caller.
  const domElements=settings.inventory?createElementIndex():null;
  const mutatedObjects = new WeakSet();
  const injectedJSON = new Map();
  const visitedRequests = new WeakSet();
  const evidence = n => ({path: owner.get(n)?.path || '', offset: n?.start ?? 0, start: n?.loc?.start.line || 1, end: n?.loc?.end.line || 1});
  const text = n => owner.get(n)?.code.slice(n.start, n.end) || '';
  const input = (source, name, n, type) => ({kind:'input',source,name,...(type?{type}:{}),...(settings.inventory?{schema:inputSchema(n),optional:!!n?.optional,type_annotation:n?.typeAnnotation?text(n.typeAnnotation):null}:{}),evidence:evidence(n)});
  // A server-side hole renders into the page before the browser runs the script.
  // Its value is runtime-bound through script anchors, never a model argument.
  const serverValue = (hole, n) => hole.script_text
    ? {kind:'server_rendered', expression:hole.expression, script_text:hole.script_text, evidence:evidence(n)}
    : unknown('Server-rendered value without unique script anchors: ' + hole.expression);
  const typeOf = n => ({TSStringKeyword:'string', TSNumberKeyword:'number', TSBooleanKeyword:'boolean'})[(n?.typeAnnotation?.typeAnnotation || n?.typeAnnotation)?.type];
  function addModule(file, code, template = null, framework = null, extra = {}) {
    try {
      const ast = parse(code, options);
      const mod = {...file, code, ast, template, framework, ...extra, exports: new Map(), functions: [], paths: [], globals: null,
        interceptors: /\.interceptors\s*\.|\bajaxSetup\s*\(|\.defaults\s*[.[]/.test(code)};
      traverse(ast, {enter(p) {nodePaths.set(p.node, p); owner.set(p.node, mod); mod.paths.push(p);
        if (p.isProgram()) mod.globals = p.scope;
        if (fnKinds.has(p.node.type)) mod.functions.push(p.node);
        if (p.isExportNamedDeclaration()) {
          const d = p.node.declaration;
          if (d?.id?.name) mod.exports.set(d.id.name, d.id.name);
          for (const item of d?.declarations || []) if (item.id.type === 'Identifier') mod.exports.set(item.id.name, item.id.name);
          for (const s of p.node.specifiers) mod.exports.set(s.exported.name || s.exported.value,
            p.node.source ? {module: p.node.source.value, imported: s.local.name} : s.local.name);
        }
        if(p.isExportAllDeclaration())mod.exports.set('*'+p.node.source.value,{module:p.node.source.value,imported:'*'});
        if (p.isExportDefaultDeclaration()) mod.exports.set('default', p.node.declaration);
      }});
      for(const p of mod.paths) {
        if(!['AssignmentExpression','UpdateExpression'].includes(p.node.type))continue;
        if(p.node.type==='AssignmentExpression'&&p.node.left?.type==='Identifier') {
          const leftBinding=p.scope.getBinding(p.node.left.name);
          if(leftBinding&&!bindingAssignments.has(leftBinding.identifier))bindingAssignments.set(leftBinding.identifier,p.node.right);
        }
        let target=p.node.left||p.node.argument;
        if(target?.type!=='MemberExpression')continue;
        while(target.type==='MemberExpression')target=target.object;
        const binding=target.type==='Identifier'?p.scope.getBinding(target.name):null;
        if(binding)mutatedObjects.add(binding.identifier);
      }
      modules.set(file.path, mod);
    } catch (e) {diagnostics.push({code:'parse_error', path:file.path, message:String(e.message).slice(0,250)});if(settings.inventory&&template&&code)addModule(file,'',template,framework);}
  }
  for (const file of sources) {
    if (file.path.endsWith('.vue')) {
      const parsed = parseSFC(file.text, {filename:file.path});
      if (parsed.errors.length) {diagnostics.push({code:'vue_parse_error', path:file.path});continue;}
      const d = parsed.descriptor;
      const blocks = [d.script, d.scriptSetup].filter(Boolean);
      if (blocks.some(b => b.src || b.lang && !['js','ts','jsx','tsx'].includes(b.lang)) || d.template?.lang) {
        diagnostics.push({code:'unsupported_sfc_block',path:file.path});continue;
      }
      // Preserve original offsets/lines while masking markup and styles.
      const chars = file.text.split('').map(c => c === '\n' ? '\n' : ' ');
      for (const b of blocks) for (let i=0;i<b.content.length;i++) chars[b.loc.start.offset+i]=b.content[i];
      addModule(file, chars.join(''), d.template, 'vue');
    } else if (/\.(?:html?|php|erb|ejs|hbs|twig)$/.test(file.path)) {
      const chars = file.text.split('').map(c => c === '\n' ? '\n' : ' ');
      for (const m of file.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (/\bsrc\s*=/.test(m[1])) continue;
        const start=m.index+m[0].indexOf('>')+1;
        let script=m[2];
        // A server-rendered JSON literal is data, never PHP/JavaScript to execute.
        // Bind it to the exact surrounding inline script, then parse JSON at runtime.
        const holes=[...script.matchAll(/<\?=\s*json_encode\([\s\S]*?\)\s*\?>/g)];
        if(settings.inventory&&holes.length===1&&[...script.matchAll(/<\?/g)].length===1) {
          const h=holes[0],prefix=script.slice(0,h.index),suffix=script.slice(h.index+h[0].length);
          if(prefix.length&&suffix.length&&prefix.length+suffix.length<=10000) {
            injectedJSON.set(file.path+':'+(start+h.index),{kind:'injected_json',script_json:{prefix,suffix},path:[]});
            script=prefix+'J'+h[0].slice(1).replace(/[^\n]/g,' ')+suffix;
          }
        }
        for(let i=0;i<script.length;i++)chars[start+i]=script[i];
      }
      addModule(file,chars.join(''), {content:file.text,loc:{start:{line:1}}},'jquery');
    } else if (/\.(?:jsp|jspf|tag)$/.test(file.path)) {
      const chars = file.text.split('').map(c => c === '\n' ? '\n' : ' ');
      const holes = [], placeholders = new Map();
      for (const m of file.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (/\bsrc\s*=/.test(m[1])) continue;
        const start=m.index+m[0].indexOf('>')+1;
        const script=m[2];
        const prepared=scanJSPScript(script);
        if(prepared.scriptlet)diagnostics.push({code:'jsp_scriptlet_masked',path:file.path,message:'Plain scriptlet statements inside an inline script were masked; conditionally emitted script is treated as unconditional.'});
        for(let i=0;i<prepared.masked.length;i++)chars[start+i]=prepared.masked[i];
        // Anchors come from the original script text bounded by neighbouring holes:
        // every other byte survives rendering verbatim, so prefix/suffix locate the
        // substituted value on the live page.
        const sorted=[...prepared.holes].sort((a,b)=>a.start-b.start);
        sorted.forEach((h,idx)=>{
          const prevEnd=idx?sorted[idx-1].end:0;
          const nextStart=idx<sorted.length-1?sorted[idx+1].start:script.length;
          const prefix=script.slice(Math.max(prevEnd,h.start-64),h.start);
          const suffix=script.slice(h.end,Math.min(nextStart,h.end+64));
          const hole={start:start+h.start,end:start+h.end,expression:h.expression,in_string:!!h.inString,
            ...(prefix&&suffix?{script_text:{prefix,suffix}}:{})};
          holes.push(hole);
          if(h.placeholder)placeholders.set(h.placeholder,hole);
        });
      }
      addModule(file,chars.join(''), {content:file.text,loc:{start:{line:1}}},'jquery',{jspHoles:holes,jspPlaceholders:placeholders});
    } else if (/\.[cm]?[jt]sx?$/.test(file.path)) addModule(file,file.text);
  }
  // Classic scripts share explicitly assigned global namespaces. Do not merge
  // competing definitions, computed paths, local shadows or conditional writes.
  const globalDefinitions=new Map(),globalPrefixes=new Set();
  function globalPath(n) {
    if(n?.type==='Identifier') {
      if(bindingFor(n,n.name))return null;
      return ['window','globalThis'].includes(n.name)?[]:[n.name];
    }
    if(n?.type==='MemberExpression') {
      const base=globalPath(n.object),key=propName(n);
      return base&&typeof key==='string'&&!['__proto__','prototype','constructor'].includes(key)?[...base,key]:null;
    }
    return null;
  }
  function defineGlobal(parts,node,valid=true) {
    if(!parts?.length)return;
    const key=parts.join('.');
    if(!globalDefinitions.has(key))globalDefinitions.set(key,[]);
    globalDefinitions.get(key).push(valid?node:null);
    for(let i=1;i<parts.length;i++)globalPrefixes.add(parts.slice(0,i).join('.'));
  }
  if(settings.inventory)for(const mod of modules.values())if(mod.ast.program.sourceType==='script')for(const p of mod.paths) {
    if(p.isAssignmentExpression()) {
      const parts=globalPath(p.node.left);
      // Unconditional top-level assignment only. Other writes invalidate a key.
      defineGlobal(parts,p.node.right,p.node.operator==='='&&p.parentPath?.isExpressionStatement()&&p.parentPath.parentPath?.isProgram());
    }
    if(p.isFunctionDeclaration()&&p.parentPath?.isProgram())defineGlobal([p.node.id.name],p.node);
  }
  function globalValue(parts,ctx) {
    const key=parts.join('.'),defs=globalDefinitions.get(key);
    if(defs) {
      if(defs.length!==1||!defs[0])return unknown('Ambiguous or mutable global: '+key);
      if(ctx.resolving.has('global:'+key))return unknown('Cyclic global: '+key);
      const next={...ctx,resolving:new Set([...ctx.resolving,'global:'+key])};
      const value=evaluate(defs[0],next);
      return globalPrefixes.has(key)&&value.kind==='object'?{kind:'global_namespace',parts,base:value}:value;
    }
    return globalPrefixes.has(key)?{kind:'global_namespace',parts}:unknown('Unresolved global: '+key);
  }
  const resolveModule=createResolver(sources,modules,diagnostics);
  function inputSchema(n){
    if(!n||!n.typeAnnotation)return {};
    if(!schemaHints.has(n))schemaHints.set(n,typeSchema(n.typeAnnotation,n,{owner,paths:nodePaths,resolveModule}));
    return schemaHints.get(n);
  }
  const interceptorRegistrations=[...modules.values()].flatMap(m=>m.paths.filter(p=>{
    const c=p.node.type==='CallExpression'?p.node.callee:null;
    return c?.type==='MemberExpression'&&propName(c)==='use'&&propName(c.object?.object)==='interceptors';
  }));
  function bindingFor(n, name) {return nodePaths.get(n)?.scope.getBinding(name);}
  const stateId=n=>{const b=n?.type==='Identifier'?bindingFor(n,n.name):null;const id=b?.identifier||n;return (owner.get(id)?.path||'')+':'+(id?.start||0)+':'+(id?.name||'state');};
  const shared=(n,name)=>({...input('shared_state',name,n),state_id:stateId(n),state_path:[]});
  function reference(n, name, ctx) {
    const b=bindingFor(n,name);
    if (!b) {
      const hole=owner.get(n)?.jspPlaceholders?.get(name);
      if(hole)return serverValue(hole,n);
      if(ctx.templateLocals && Object.hasOwn(ctx.templateLocals,name))return ctx.templateLocals[name];
      if (['fetch','$','jQuery','document','JSON','Number','String','Boolean','encodeURIComponent'].includes(name)) return {kind:'builtin',name};
      if (PURE_GLOBAL_FUNCS.has(name)) return {kind:'builtin',name};
      if(settings.inventory&&['window','globalThis'].includes(name))return {kind:'global_namespace',parts:[]};
      if(settings.inventory&&(globalDefinitions.has(name)||globalPrefixes.has(name)))return globalValue([name],ctx);
      return unknown('Unresolved identifier: '+name);
    }
    if(settings.inventory&&ctx.env.get(b.identifier)?.kind==='jquery_selection')return ctx.env.get(b.identifier);
    if(mutatedObjects.has(b.identifier)) {
      if(!settings.inventory)return unknown('Object property mutation requires temporal analysis: '+name);
      // A locally built object may carry runtime-keyed value evidence; prefer that live
      // value when the same binding is returned from the current flow.
      const local=ctx.env.get(b.identifier);
      if(local?.kind==='xhr')return local;
      if(local?.kind==='object'&&local.dynamic?.length)return local;
      const value=shared(b.identifier,name);
      // A mutated payload object still starts from a literal initializer; keep that
      // shape as contract evidence instead of discarding it with the mutation.
      const declarator=b.path;
      if(declarator?.isVariableDeclarator()&&declarator.node.init&&!ctx.resolving.has('initial:'+b.identifier.start)) {
        try {
          value.initial=evaluate(declarator.node.init,{...ctx,resolving:new Set([...ctx.resolving,'initial:'+b.identifier.start])});
        } catch {}
      }
      let assigned=stateAssignments.get(value.state_id);
      if(!assigned&&bindingAssignments.has(b.identifier)&&!ctx.resolving.has('assign:'+b.identifier.start)) {
        try {
          assigned=evaluate(bindingAssignments.get(b.identifier),{...ctx,resolving:new Set([...ctx.resolving,'assign:'+b.identifier.start])});
          stateAssignments.set(value.state_id,assigned);
        } catch {}
      }
      if(assigned)value.assigned=assigned;
      return value;
    }
    if (ctx.env.has(b.identifier)) return ctx.env.get(b.identifier);
    if (ctx.resolving.has(b.identifier)) return unknown('Cyclic binding: '+name);
    const next={...ctx,resolving:new Set([...ctx.resolving,b.identifier])};
    const p=b.path, mod=owner.get(n);
    if (p.isImportSpecifier() || p.isImportDefaultSpecifier() || p.isImportNamespaceSpecifier()) {
      const from=p.parent.source.value;
      const imported=p.isImportDefaultSpecifier()?'default':p.isImportNamespaceSpecifier()?'*':p.node.imported.name;
      const target=resolveModule(mod,from);
      if (target) return imported==='*'?{kind:'module_namespace',module:target}:exported(target,imported,next);
      if (['axios','react','vue','react-router-dom','react-router','vue-router','jquery','@tanstack/react-query','@tanstack/vue-query'].includes(from)) return {kind:'external',module:from,name:imported,node:b.identifier};
      return unknown('Unresolved import: '+from+'#'+imported);
    }
    if (p.isFunctionDeclaration()) return {kind:'function',node:p.node};
    if (p.isClassDeclaration()||p.isClassExpression()) return {kind:'class',node:p.node};
    if (b.kind === 'param') return input('parameter',name,b.identifier,typeOf(b.identifier));
    if (p.isVariableDeclarator()) {
      if (!b.constant) {
        if(!settings.inventory)return unknown('Mutable binding outside the current flow: '+name);
        const value=shared(b.identifier,name);
        let assigned=stateAssignments.get(value.state_id);
        if(!assigned&&bindingAssignments.has(b.identifier)&&!ctx.resolving.has('assign:'+b.identifier.start)) {
          try {
            assigned=evaluate(bindingAssignments.get(b.identifier),{...ctx,resolving:new Set([...ctx.resolving,'assign:'+b.identifier.start])});
            stateAssignments.set(value.state_id,assigned);
          } catch {}
        }
        if(assigned)value.assigned=assigned;
        return value;
      }
      const v=evaluate(p.node.init,next);
      if (p.node.id.type==='ArrayPattern') return member(v,String(p.node.id.elements.findIndex(x=>x===b.identifier)),n,next);
      if (p.node.id.type==='ObjectPattern') {
        const prop=p.node.id.properties.find(x=>x.value===b.identifier);
        return prop ? member(v,keyName(prop),n,next) : unknown('Unsupported destructuring');
      }
      return v;
    }
    return unknown('Unsupported binding: '+name);
  }
  function exported(mod,name,ctx) {
    const item=mod.exports.get(name);
    if(!item){
      for(const [key,value] of mod.exports)if(key.startsWith('*')&&!ctx.exports.has(mod.path+'#'+name)) {
        const target=resolveModule(mod,value.module);if(!target)continue;
        const found=exported(target,name,{...ctx,exports:new Set([...ctx.exports,mod.path+'#'+name])});if(found.kind!=='unknown')return found;
      }
      return unknown('Missing export: '+mod.path+'#'+name);
    }
    const key=mod.path+'#'+name;
    if(ctx.exports.has(key))return unknown('Cyclic export: '+key);
    const next={...ctx,exports:new Set([...ctx.exports,key])};
    if (item.module) {
      const target=resolveModule(mod,item.module);return target?exported(target,item.imported,next):unknown('Unresolved re-export');
    }
    if (typeof item==='string') {
      const b=mod.globals.getBinding(item);return b?reference(b.identifier,item,next):unknown('Missing export binding');
    }
    return evaluate(item,next);
  }
  function member(v,key,n,ctx) {
    if(key===undefined)return unknown('Computed property is not statically known');
    if(v?.kind==='instance') {
      if(settings.inventory&&v.pure_ctor&&DATE_INSTANCE_METHODS.has(key)&&Object.keys(v.fields).length===0)return {kind:'transform',operator:key,value:{kind:'instance',pure_ctor:v.pure_ctor,fields:{}},type:DATE_INSTANCE_METHODS.get(key),dataless:true};
      if(!Object.hasOwn(v.fields,key))v.fields[key]=undefined;
      const method=v.class_node?.body?.body?.find(m=>(m.type==='ClassMethod'||m.type==='ClassPrivateMethod')&&(m.key?.name||m.key?.value)===key);
      if(method)return {kind:'instance_method',node:method,instance:v,key};
      if(v.fields[key]!==undefined)return v.fields[key];
      return unknown('Unresolved instance member: '+key);
    }
    if(v.kind==='mutation'&&['mutate','mutateAsync'].includes(key))return {kind:'mutation_call',spec:v,async:key==='mutateAsync'};
    if(v.kind==='query_result'&&key==='data')return v.value;
    if(v.kind==='module_namespace')return exported(v.module,key,ctx);
    if(v.kind==='global_namespace') {
      const parts=[...v.parts,String(key)],name=parts.join('.');
      return globalDefinitions.has(name)||globalPrefixes.has(name)?globalValue(parts,ctx):member(v.base||object({}),key,n,ctx);
    }
    if(v.kind==='injected_json')return {...v,path:[...v.path,String(key)]};
    if(v.kind==='object')return v.fields[key] ?? unknown('Object field not found: '+key);
    if(v.kind==='array')return v.items[Number(key)] ?? unknown('Array item not found');
    if(v.kind==='input'){
      if(v.assigned?.kind==='instance'){const delegated=member(v.assigned,key,n,ctx);if(delegated?.kind!=='unknown')return delegated;}
      const schema=v.schema?.properties?.[key]||(v.schema?.type==='array'&&/^[0-9]+$/.test(String(key))?v.schema.items:{});
      return {...v,name:v.name?v.name+'.'+key:String(key),...(v.state_id?{state_path:[...(v.state_path||[]),String(key)]}:{}),...(settings.inventory?{schema,type:typeof schema?.type==='string'?schema.type:undefined,optional:v.schema?.properties?.[key]!==undefined?!v.schema.required?.includes(key):false}:{})};
    }
    if(v.kind==='ref' && key==='value')return v.value;
    if(v.kind==='external')return {kind:'external',module:v.module,name:key};
    if(v.kind==='axios_response')return key==='data'?{kind:'response',request_id:v.request_id,pointer:''}:unknown('Axios transport field: '+key);
    if(v.kind==='xhr') {
      if(v.request_id&&['responseText','response','responseJSON'].includes(key))return {kind:'response',request_id:v.request_id,pointer:''};
      if(['status','statusText','readyState'].includes(key))return unknown('XHR runtime state: '+key);
      return unknown('Unresolved XHR property: '+key);
    }
    // Native value property read (el.value), the pure-JS idiom; mirrors the
    // jQuery .val() call path on the same selection kind.
    if(v.kind==='jquery_selection'&&key==='value')return input('dom_value',valueOf(v.selector)||'<dynamic selector>',n,'string');
    if(v.kind==='response') {
      const pointer=v.pointer+'/'+String(key).replace(/~/g,'~0').replace(/\//g,'~1');
      const op=operations.find(x=>x.id===v.request_id);
      // The source itself reads this pointer, which is static proof the path is
      // consumed; only the runtime value's type stays unknown.
      if(op)op.response_reads.push({pointer,type_status:'unknown',presence:'read_observed',evidence:evidence(n)});
      return {...v,pointer};
    }
    if(v.response_origin)return {...v,access_path:[...(v.access_path||[]),String(key)]};
    // Namespace-like receivers (_ , Date) stay unknown statically, but a
    // registry-listed member read is still worth naming for the call layer.
    if(settings.inventory&&UNKNOWN_NAMESPACE_MEMBERS.has(key))return {kind:'unknown',reason:'Unresolved namespace member: '+key,namespace_member:key};
    return unknown('Cannot resolve property '+key+' on '+v.kind);
  }
  function evaluate(n,ctx) {
    if(!n)return literal(null);
    if(ctx.depth>30)return unknown('Expression depth limit');
    ctx={...ctx,depth:ctx.depth+1};
    switch(n.type) {
      case 'StringLiteral':case 'NumericLiteral':case 'BooleanLiteral': {
        if(n.type==='StringLiteral') {
          const jspHoles=owner.get(n)?.jspHoles;
          if(jspHoles?.length) {
            const inside=jspHoles.filter(h=>h.in_string&&h.start>n.start&&h.end<n.end);
            if(inside.length===1)return serverValue(inside[0],n);
            if(inside.length>1)return unknown('Multiple server-rendered holes in one string literal');
          }
        }
        return literal(n.value);
      }
      case 'NullLiteral':return literal(null);
      case 'Identifier':if(injectedJSON.has(owner.get(n)?.path+':'+n.start))return injectedJSON.get(owner.get(n).path+':'+n.start);return n.name==='undefined'&&!bindingFor(n,n.name)?{kind:'absent'}:reference(n,n.name,ctx);
      case 'ThisExpression':return ctx.thisValue || unknown('Unresolved this binding');
      case 'AwaitExpression':return awaited(evaluate(n.argument,ctx));
      case 'TSAsExpression':case 'TSTypeAssertion':case 'TSNonNullExpression':case 'ParenthesizedExpression':return evaluate(n.argument||n.expression,ctx);
      case 'FunctionExpression':case 'ArrowFunctionExpression':case 'FunctionDeclaration':case 'ObjectMethod':return {kind:'function',node:n};
      case 'ObjectExpression': {
        const fields=Object.create(null);let opaque=false;
        for(const p of n.properties) {
          if(p.type==='SpreadElement') {const v=evaluate(p.argument,ctx);if(v.kind==='object')Object.assign(fields,v.fields);else opaque=true;}
          else {const key=p.computed?valueOf(evaluate(p.key,ctx)):keyName(p);if(key===undefined)opaque=true;else fields[key]=evaluate(p.type==='ObjectMethod'?p:p.value,ctx);}
        }
        return opaque?{kind:'unknown',reason:'Unresolved object spread/key',known_fields:fields}:object(fields);
      }
      case 'ArrayExpression':return {kind:'array',items:n.elements.map(x=>evaluate(x,ctx))};
      case 'TemplateLiteral':return {kind:'template',parts:n.quasis.flatMap((q,i)=>[literal(q.value.cooked??q.value.raw),...(i<n.expressions.length?[evaluate(n.expressions[i],ctx)]:[])])};
      case 'BinaryExpression': {
        const left=evaluate(n.left,ctx),right=evaluate(n.right,ctx);
        if(n.operator==='+' && left.kind==='literal' && right.kind==='literal')return literal(left.value+right.value);
        return n.operator==='+'?{kind:'template',parts:[left,right]}:unknown('Unsupported binary operator: '+n.operator);
      }
      case 'ConditionalExpression': {
        const test=settings.inventory?evaluate(n.test,ctx):null;
        if(test?.kind==='injected_json')return {kind:'runtime_choice',test,consequent:evaluate(n.consequent,ctx),alternate:evaluate(n.alternate,ctx)};
        ctx.notes.push({code:'conditional_flow',evidence:evidence(n),message:text(n.test)});
        return {kind:'choice',condition:text(n.test),values:[evaluate(n.consequent,ctx),evaluate(n.alternate,ctx)]};
      }
      case 'LogicalExpression': {
        const left=evaluate(n.left,ctx);
        if(settings.inventory&&n.operator==='||'&&left.kind==='injected_json'&&n.right.type==='Identifier'&&n.right.name==='undefined'&&!bindingFor(n.right,'undefined'))return {...left,falsy_absent:true};
        ctx.notes.push({code:'conditional_flow',evidence:evidence(n),message:text(n.left)});
        return {kind:'choice',condition:text(n.left),operator:n.operator,values:[left,evaluate(n.right,ctx)]};
      }
      case 'MemberExpression':case 'OptionalMemberExpression':return member(evaluate(n.object,ctx),n.computed?valueOf(evaluate(n.property,ctx)):propName(n),n,ctx);
      case 'CallExpression':case 'OptionalCallExpression':return call(n,ctx);
      case 'ClassExpression':return {kind:'class',node:n};
      case 'NewExpression': {
        const ctor=n.callee.type==='Identifier'?n.callee.name:null;
        if(ctor==='Promise'&&n.arguments[0]) {
          const capture=[];
          const executor=evaluate(n.arguments[0],ctx);
          if(executor?.kind==='function')invoke(executor.node,[{kind:'function',builtin:'promise_resolve',capture}],ctx);
          return promise({kind:'promise_resolved',values:capture});
        }
        const targetClass=evaluate(n.callee,ctx);
        if(targetClass?.kind==='class') {
          const instance={kind:'instance',class_node:targetClass.node,fields:{},base:object({})};
          const args=n.arguments.map(a=>evaluate(a,ctx));
          for(const memberNode of targetClass.node.body.body) {
            if(memberNode.type==='ClassProperty'&&memberNode.key?.name) {
              try {instance.fields[memberNode.key.name]=memberNode.value?evaluate(memberNode.value,{...ctx,thisValue:instance}):literal(null);} catch {}
            }
            if(memberNode.kind==='constructor') {
              try {invoke(memberNode,args,{...ctx,thisValue:instance},n);} catch {}
            }
          }
          return instance;
        }
        if(settings.inventory&&ctor&&PURE_CONSTRUCTORS.has(ctor)&&!n.arguments.length) {
          // Whitelisted value constructors (new Date) produce instances whose
          // listed methods resolve with fixed return types below.
          return {kind:'instance',pure_ctor:ctor,fields:{}};
        }
        if(settings.inventory&&ctor==='XMLHttpRequest'&&!n.arguments.length) {
          // Pure-JS legacy transport: a mutable bag modeled explicitly. open()
          // and send() are recorded; header/registration order is not enforced.
          return {kind:'xhr',method:null,url:null,headers:Object.create(null),body:null,handler:null,request_id:null};
        }
        return unknown('Unsupported constructor: '+text(n.callee));
      }
      case 'AssignmentExpression': {
        const val=evaluate(n.right,ctx);
        if(settings.inventory){let root=n.left;const fields=[];while(root.type==='MemberExpression'){const computedKey=root.computed?valueOf(evaluate(root.property,ctx)):undefined;fields.unshift(root.computed?(typeof computedKey==='string'||typeof computedKey==='number'?String(computedKey):undefined):propName(root));root=root.object;}
          if(root.type==='Identifier'&&fields.every(k=>k!==undefined))stateWrites.push({state_id:stateId(root),state_path:fields,value:val,context:ctx.contextId,guards:ctx.guards||[],evidence:evidence(n)});
          else if(root.type==='Identifier'&&fields.some(k=>k===undefined)){dynamicWrites.push({state_id:stateId(root),value:val,evidence:evidence(n)});const binding=bindingFor(root,root.name);const current=binding?ctx.env.get(binding.identifier):null;if(current?.kind==='object'){current.dynamic=current.dynamic||[];current.dynamic.push(val);}}
        }
        if(n.left.type==='Identifier'){const b=bindingFor(n.left,n.left.name);if(b)ctx.env.set(b.identifier,n.operator==='='?(val?.kind==='deferred'?{...shared(n.left,n.left.name),deferred:true}:val):unknown('Compound assignment'));if(b)stateAssignments.set(stateId(n.left),val);}
        else if(n.left.type==='MemberExpression'){const root=n.left;let core=root;const path=[];while(core.type==='MemberExpression'){path.unshift(core.computed?String(valueOf(evaluate(core.property,ctx))):propName(core));core=core.object;}
          if(core.type==='ThisExpression'&&ctx.thisValue?.kind==='instance'){let cursor=ctx.thisValue;for(const name of path.slice(0,-1))cursor=member(cursor,name,n,ctx);const last=path.at(-1);if(last!==undefined&&cursor?.fields)cursor.fields[last]=val;else ctx.notes.push({code:'property_mutation',evidence:evidence(n),message:'Unresolved nested instance write; target may be a DOM or external object.'});}
          else if(!root.computed&&['onload','onreadystatechange','onloadend'].includes(propName(root))) {
            const target=evaluate(root.object,ctx);
            if(target?.kind==='xhr'&&val?.kind==='function') {target.handler=val;if(target.request_id)invoke(val.node,[],{...ctx,thisValue:target},n);}
          }
          else if(root.type==='MemberExpression')ctx.notes.push({code:'property_mutation',evidence:evidence(n),message:'Property writes require temporal analysis; bindings may be incomplete.'});
        }
        else ctx.notes.push({code:'property_mutation',evidence:evidence(n),message:'Property writes require temporal analysis; bindings may be incomplete.'});
        return val;
      }
      default:return unknown('Unsupported expression: '+n.type);
    }
  }
  function bind(pattern,val,env,ctx={}) {
    if(!pattern)return;
    if(pattern.type==='Identifier') {
      if(val?.kind==='deferred')val={...shared(pattern,pattern.name),deferred:true};
      env.set(pattern,val);
    }
    else if(pattern.type==='ObjectPattern')for(const p of pattern.properties) {
      if(p.type==='ObjectProperty')bind(p.value,member(val,keyName(p),p,ctx),env,ctx);
    }
    else if(pattern.type==='ArrayPattern')pattern.elements.forEach((p,i)=>bind(p,member(val,String(i),p,ctx),env,ctx));
    else if(pattern.type==='AssignmentPattern')bind(pattern.left,{kind:'choice',condition:'argument absent',values:[val,unknown('Default expression requires evaluation')]},env,ctx);
  }
  // Contract recovery: payload objects are often built outside the request site
  // (a local initializer, a shared-state write, or a caller argument). Keep only
  // the client-declared shape, never a claimed server contract.
  function contractSnapshot(v,depth=0){
    if(depth>3||!v||typeof v!=='object')return null;
    if(Array.isArray(v))return v.slice(0,64).map(x=>contractSnapshot(x,depth+1));
    if(['function','builtin','external','axios_client','jquery_selection','state_setter','module_namespace','global_namespace','mutation','mutation_call','query_client','response','axios_response','fetch_response','promise'].includes(v.kind))return null;
    const out={};
    for(const key of ['kind','name','source','type','optional','operator','value','path','state_id','state_path','schema','fields','items','parts','initial']) {
      if(!Object.hasOwn(v,key))continue;
      out[key]=key==='fields'&&v.fields&&typeof v.fields==='object'
        ? Object.fromEntries(Object.entries(v.fields).slice(0,64).map(([k,x])=>[k,contractSnapshot(x,depth+1)]))
        : contractSnapshot(v[key],depth+1)??(typeof v[key]==='string'||typeof v[key]==='number'||typeof v[key]==='boolean'?v[key]:null);
    }
    if(out.fields)out.fields=Object.fromEntries(Object.entries(out.fields).filter(([,x])=>x!==null));
    return out;
  }
  function calleeChain(callee){
    const names=[];
    let n=callee;
    while(n&&names.length<5){
      if(n.type==='MemberExpression'||n.type==='OptionalMemberExpression'){const key=n.computed?undefined:propName(n);if(!key)break;names.unshift(key);n=n.object;continue;}
      if(n.type==='Identifier'){names.unshift(n.name);break;}
      break;
    }
    return names;
  }
  function simpleArgument(node,depth=0){
    if(!node||depth>3)return false;
    switch(node.type){
      case 'ObjectExpression':return node.properties.every(p=>p.type==='SpreadElement'?simpleArgument(p.argument,depth+1):(p.type==='ObjectProperty'?(p.computed?false:simpleArgument(p.value,depth+1)):p.type==='ObjectMethod'));
      case 'ArrayExpression':return node.elements.every(x=>x===null||simpleArgument(x,depth+1));
      case 'Identifier':case 'StringLiteral':case 'NumericLiteral':case 'BooleanLiteral':case 'NullLiteral':return true;
      case 'ConditionalExpression':return simpleArgument(node.test,depth+1)&&simpleArgument(node.consequent,depth+1)&&simpleArgument(node.alternate,depth+1);
      case 'TSAsExpression':case 'TSTypeAssertion':case 'TSNonNullExpression':case 'ParenthesizedExpression':return simpleArgument(node.expression||node.argument,depth+1);
      case 'UnaryExpression':return ['-','!','+'].includes(node.operator)&&simpleArgument(node.argument,depth+1);
      case 'TemplateLiteral':return node.expressions.every(x=>simpleArgument(x,depth+1));
      case 'SpreadElement':return simpleArgument(node.argument,depth+1);
      default:return false;
    }
  }
  function contractArgument(v){
    if(!v||typeof v!=='object')return null;
    if(v.kind==='object'||v.kind==='array'||v.kind==='choice')return contractSnapshot(v);
    if(v.kind==='input'&&(v.initial||(v.schema&&Object.keys(v.schema).length)))return contractSnapshot(v);
    return null;
  }
  function edgeKey(loc){return (loc?.path||'')+':'+(loc?.start||0)+':'+(loc?.name||'');}
  function mergeShapes(shapes,depth){
    const live=(shapes||[]).filter(s=>s&&Object.keys(s).length);
    if(!live.length)return {};
    if(depth>6)return {};
    const kinds=new Set(live.map(s=>s.type).filter(Boolean));
    const descriptions=live.map(s=>s.description).filter(d=>typeof d==='string'&&d);
    const description=descriptions.length&&descriptions.every(d=>d===descriptions[0])?descriptions[0]:undefined;
    if(kinds.size===1&&kinds.has('object')) {
      const props={},names=new Set();
      for(const s of live)for(const name of Object.keys(s.properties||{}))names.add(name);
      for(const name of [...names].slice(0,64)) {
        const parts=live.map(s=>s.properties?.[name]).filter(Boolean);
        props[name]=mergeShapes(parts,depth+1);
      }
      return {type:'object',properties:props,additionalProperties:true,...description?{description}:{}};
    }
    if(kinds.size===1&&kinds.has('array')) {
      const items=mergeShapes(live.map(s=>s.items).filter(Boolean),depth+1);
      return {type:'array',items:Object.keys(items).length?items:{}};
    }
    if(kinds.size===1)return {type:[...kinds][0],...description?{description}:{}};
    return {};
  }
  const runtimeField=name=>name==='_token'||name==='_method'||/csrf|xsrf|authenticity_token/i.test(name);
  function describeSchema(s,depth=0){
    if(!s||typeof s!=='object'||depth>2||!Object.keys(s).length)return '';
    if(s.type==='object') {
      const keys=Object.keys(s.properties||{}).slice(0,12);
      return keys.length?'{'+keys.map(k=>k+':'+(describeSchema(s.properties[k],depth+1)||'value')).join(', ')+'}':'object';
    }
    if(s.type==='array')return 'array of '+(describeSchema(s.items,depth+1)||'value');
    if(s.type)return s.type;
    return '';
  }
  function recoverContractSchemas(operations,callEdges,stateWrites){
    const globalParameterShapes=new Map();
    const writesByState=new Map();
    for(const w of stateWrites) {
      if(!w.state_path?.length)continue;
      const head=w.state_path[0];
      if(head===undefined||['__proto__','prototype','constructor'].includes(head))continue;
      if(!writesByState.has(w.state_id))writesByState.set(w.state_id,new Map());
      const map=writesByState.get(w.state_id);
      if(!map.has(head))map.set(head,[]);
      map.get(head).push({value:w.value,nested:w.state_path.length>1});
    }
    const edgesByTarget=new Map();
    for(const e of callEdges) {
      if(!e.args)continue;
      const key=edgeKey(e.to);
      if(!edgesByTarget.has(key))edgesByTarget.set(key,[]);
      edgesByTarget.get(key).push(e);
    }
    // A member access input (state.page) carries its root's initializer and writes,
    // so its recovered shape describes the whole state object. Descend along the
    // access path to keep the member's own (scalar) schema.
    function narrowByPath(schema,path){
      let current=schema;
      for(const key of path) {
        if(!current||typeof current!=='object')return {};
        current=current.properties?.[key]??(current.type==='array'&&/^[0-9]+$/.test(String(key))?current.items:undefined);
      }
      return current&&typeof current==='object'?current:{};
    }
    function shape(v,depth,seen,ownerFunction){
      if(depth>6||!v||typeof v!=='object')return {};
      if(v.kind==='object') {
        const fields=v.fields||{},props={};
        for(const name of Object.keys(fields).slice(0,64)) {
          if(['__proto__','prototype','constructor'].includes(name)||runtimeField(name))continue;
          // Property names are client evidence even when the value type is unknown.
          props[name]=shape(fields[name],depth+1,seen,ownerFunction);
        }
        const out={type:'object',properties:props,additionalProperties:true};
        // A nullable write (`plan[key] = null`) must not erase the object shape.
        const dynamic=(v.dynamic||[]).map(x=>shape(x,depth+1,seen,ownerFunction)).filter(s=>s&&Object.keys(s).length&&s.type!=='null');
        if(dynamic.length) {
          const mergedDynamic=mergeShapes(dynamic,depth);
          const summary=describeSchema(mergedDynamic);
          if(summary)out.description='Object whose keys are resolved at runtime; each value has shape: '+summary;
        }
        return out;
      }
      if(v.kind==='array') {
        const items=mergeShapes((v.items||[]).map(x=>shape(x,depth+1,seen,ownerFunction)),depth);
        return {type:'array',items:Object.keys(items).length?items:{}};
      }
      if(v.kind==='choice') {
        const shapes=(v.values||[]).map(x=>shape(x,depth+1,seen,ownerFunction));
        const merged=mergeShapes(shapes,depth);
        // `cond ? null : <unknown value>` must not advertise a null-only type.
        if(shapes.some(x=>!x||!x.type))delete merged.type;
        return merged;
      }
      if(v.kind==='literal') {
        const t=v.value===null?'null':typeof v.value;
        return ['string','number','boolean'].includes(t)?{type:t}:t==='null'?{type:'null'}:{};
      }
      if(v.kind==='template')return {type:'string'};
      if(v.kind==='deferred_value') {
        const values=deferredStates.get(v.state_id)||[];
        return mergeShapes(values.map(x=>shape(x,depth+1,seen,ownerFunction)),depth);
      }
      if(v.kind==='promise_resolved') {
        return mergeShapes((v.values||[]).map(x=>shape(x,depth+1,seen,ownerFunction)),depth);
      }
      if(v.kind==='json') {
        const inner=shape(v.value,depth+1,seen,ownerFunction);
        const keys=Object.keys(inner?.properties||{});
        if(keys.length)return {type:'string',description:'JSON-encoded client object; keys: '+keys.slice(0,24).join(', ')};
        if(inner?.description)return {type:'string',description:'JSON-encoded '+inner.description};
        return {type:'string'};
      }
      if(v.kind==='transform'&&v.operator==='JSON.stringify') {
        const inner=shape(v.value,depth+1,seen,ownerFunction);
        const keys=Object.keys(inner?.properties||{});
        if(keys.length)return {type:'string',description:'JSON-encoded client object; keys: '+keys.slice(0,24).join(', ')};
        if(inner?.description)return {type:'string',description:'JSON-encoded '+inner.description};
        return {type:'string'};
      }
      if(v.kind==='transform') {
        const t={'Number':'number','String':'string','Boolean':'boolean','encodeURIComponent':'string'}[v.operator];
        return t?{type:t}:{};
      }
      if(v.kind==='input') {
        const key=v.state_id||['param',v.name||'',v.evidence?.path||'',v.evidence?.start||0].join(':');
        if(seen.has(key))return {};
        const next=new Set([...seen,key]);
        const parts=[];
        if(v.initial)parts.push(shape(v.initial,depth+1,next,ownerFunction));
        if(v.schema&&Object.keys(v.schema).length)parts.push(v.schema);
        if(v.state_id) {
          const dyn=dynamicWrites.filter(w=>w.state_id===v.state_id);
          if(dyn.length) {
            const valueShape=mergeShapes(dyn.map(w=>shape(w.value,depth+1,next,ownerFunction)),depth);
            const summary=describeSchema(valueShape);
            parts.push({type:'object',properties:{},additionalProperties:true,
              ...summary?{description:'Object whose keys are resolved at runtime; each value has shape: '+summary}:{}});
          }
        }
        if(v.state_id&&deferredParamLinks.has(v.state_id)) {
          const resolved=shape(deferredParamLinks.get(v.state_id),depth+1,next,ownerFunction);
          if(resolved&&Object.keys(resolved.properties||{}).length)parts.push(resolved);
        }
        if(v.state_id&&deferredStates.has(v.state_id)) {
          const resolved=mergeShapes(deferredStates.get(v.state_id).map(x=>shape(x,depth+1,next,ownerFunction)),depth);
          if(resolved&&Object.keys(resolved.properties||{}).length)parts.push(resolved);
        }
        if(v.source==='shared_state'&&v.state_id&&writesByState.has(v.state_id)) {
          const props={};
          for(const [name,items] of writesByState.get(v.state_id)) {
            if(runtimeField(name))continue;
            // State writes are conditional/partial: keep the name, but only trust a
            // shape when the written expression is a literal or deterministic template.
            const candidates=items.map(item=>{
              if(item.nested)return {};
              const kind=item.value?.kind;
              if(!['literal','template','transform'].includes(kind))return {};
              return shape(item.value,depth+2,next,ownerFunction);
            }).filter(x=>x&&Object.keys(x).length);
            props[name]=candidates.length?mergeShapes(candidates,depth+1):{};
          }
          if(Object.keys(props).length)parts.push({type:'object',properties:props,additionalProperties:true});
        }
        if(v.source==='parameter'&&ownerFunction) {
          const edges=edgesByTarget.get(edgeKey(ownerFunction))||[];
          const index=edges.length&&edges[0].params?edges[0].params.indexOf(v.name):-1;
          if(index>=0) {
            const callShapes=edges.map(edge=>edge.args?.[index]).filter(Boolean)
              .map(arg=>shape(arg,depth+1,next,ownerFunction)).filter(x=>x&&Object.keys(x).length);
            if(callShapes.length)parts.push(mergeShapes(callShapes,depth+1));
          }
          const textual=textualParameterShapes(ownerFunction,v.name,depth,next);
          if(textual)parts.push(textual);
        }
        const merged=mergeShapes(parts,depth);
        return v.state_path?.length?narrowByPath(merged,v.state_path):merged;
      }
      if(v.kind==='unknown'&&v.known_fields)return shape({kind:'object',fields:v.known_fields},depth+1,seen,ownerFunction);
      return {};
    }
    // Promise/deferred resolutions provide shapes for callback parameters even when
    // the call site itself is not statically reachable (e.g. modal.add().done(cb)).
    for(const [name,values] of promiseParamHints) {
      const resolved=values.map(v=>shape(v,0,new Set(),null)).filter(x=>x&&Object.keys(x.properties||{}).length);
      const merged=mergeShapes(resolved,0);
      if(merged&&Object.keys(merged.properties||{}).length)globalParameterShapes.set(name,[merged]);
    }
    function textualParameterShapes(ownerFunction,name,depth,seen){
      if(depth>6||!ownerFunction?.path)return null;
      const params=functionIndex.get(ownerFunction.path+':'+ownerFunction.name);
      if(!params)return null;
      const index=params.indexOf(name);
      if(index<0)return null;
      const namespaces=moduleNamespaces.get(ownerFunction.path)||new Set();
      const shapes=[];
      for(const site of callSiteIndex) {
        if(site.chain.at(-1)!==ownerFunction.name)continue;
        if(namespaces.size&&!site.chain.slice(0,-1).some(segment=>namespaces.has(segment)))continue;
        const node=site.args[index];
        if(!simpleArgument(node))continue;
        try {
          const arg=evaluate(node,context({...site.evidence,kind:'call_argument'},owner.get(node)?.framework||'javascript'));
          const resolved=shape(arg,depth+1,seen,ownerFunction);
          if(resolved&&Object.keys(resolved).length)shapes.push(resolved);
        } catch {}
      }
      if(!shapes.length)return null;
      const merged=mergeShapes(shapes,depth+1);
      if(merged&&Object.keys(merged.properties||{}).length) {
        if(!globalParameterShapes.has(name))globalParameterShapes.set(name,[]);
        globalParameterShapes.get(name).push(merged);
      }
      return merged;
    }
    for(const op of operations) {
      const ownerFunction=op.call_chain?.at?.(-1)||op.entry;
      const seen=new Set();
      function walk(v){
        if(!v||typeof v!=='object')return;
        if(['promise_resolved','deferred_value'].includes(v.kind)&&!v.schema) {
          const recovered=shape(v,0,seen,ownerFunction);
          if(recovered&&Object.keys(recovered.properties||{}).length) {
            v.schema=recovered;
            v.contract='client_declared_promise';
          }
        }
        if(v.kind==='json'&&!v.schema) {
          const inner=shape(v.value,0,seen,ownerFunction);
          const keys=Object.keys(inner?.properties||{});
          if(keys.length) {
            v.schema={type:'string',description:'JSON-encoded client object; keys: '+keys.slice(0,24).join(', ')};
            v.contract='json_wrapped';
          } else if(inner?.description) {
            v.schema={type:'string',description:'JSON-encoded '+inner.description};
            v.contract='json_wrapped';
          }
        }
        if(v.kind==='transform'&&v.operator==='JSON.stringify'&&!v.schema) {
          const inner=shape(v.value,0,seen,ownerFunction);
          const keys=Object.keys(inner?.properties||{});
          if(keys.length) {
            v.schema={type:'string',description:'JSON-encoded client object; keys: '+keys.slice(0,24).join(', ')};
            v.contract='json_wrapped';
          } else if(inner?.description) {
            v.schema={type:'string',description:'JSON-encoded '+inner.description};
            v.contract='json_wrapped';
          }
        }
        if(v.kind==='input') {
          const hasSchema=v.schema&&Object.keys(v.schema).length;
          if(!hasSchema) {
            const recovered=shape(v,0,seen,ownerFunction);
            if(recovered&&Object.keys(recovered).length) {
              v.schema=recovered;
              v.contract='client_declared';
            }
          }
          if(v.initial)delete v.initial;
        }
        for(const child of Object.values(v)) {
          if(Array.isArray(child))child.forEach(walk);
          else if(child&&typeof child==='object')walk(child);
        }
      }
      walk(op.request);
    }
    // A payload parameter whose own call sites are not statically reachable may still
    // be proven by another client function that builds the same argument name. Only a
    // single app-wide merged shape is accepted; anything ambiguous stays unbound.
    for(const op of operations) {
      function fill(v){
        if(!v||typeof v!=='object')return;
        if(v.kind==='input'&&v.source==='parameter'&&(!v.schema||!Object.keys(v.schema).length)) {
          const candidates=(globalParameterShapes.get(v.name)||[]);
          const merged=mergeShapes(candidates,1);
          if(merged&&Object.keys(merged.properties||{}).length) {
            v.schema=merged;
            v.contract='client_declared_name_match';
          }
        }
        for(const child of Object.values(v)) {
          if(Array.isArray(child))child.forEach(fill);
          else if(child&&typeof child==='object')fill(child);
        }
      }
      fill(op.request);
    }
    // Argument snapshots are only needed while recovering parameter shapes.
    for(const edge of callEdges)if(edge.args)delete edge.args;
  }

  function invoke(fn,args,ctx,site) {
    if(ctx.calls.includes(fn)||ctx.calls.length>=12)return unknown('Recursive/deep call chain');
    const env=new Map(ctx.env),chain=[...ctx.chain,{...evidence(fn),name:fn.id?.name||keyName(fn)||'anonymous'}];
    fn.params.forEach((p,i)=>{
      const arg=args[i]??input('parameter',p.name||'arg'+i,p,typeOf(p));
      if(p.type==='Identifier'&&['deferred_value','promise_resolved'].includes(arg?.kind)) {
        if(!promiseParamHints.has(p.name))promiseParamHints.set(p.name,[]);
        promiseParamHints.get(p.name).push(arg);
        // A callback parameter can be mutated (e.g. `value.id = response.id`) and then
        // becomes shared state; link the state back to the resolved producer value.
        deferredParamLinks.set(stateId(p),arg);
      }
      bind(p,arg,env,ctx);
    });
    if(site) {
      const edge={from:ctx.chain.at(-1)||ctx.entry,to:chain.at(-1),call_site:evidence(site),
                  params:fn.params.map(p=>p.type==='Identifier'?p.name:null)};
      const shaped=args.map(contractArgument);
      if(shaped.some(Boolean))edge.args=shaped;
      callEdges.push(edge);
    }
    const next={...ctx,env,chain,calls:[...ctx.calls,fn],depth:0};
    if(fn.body.type!=='BlockStatement')return evaluate(fn.body,next);
    return statements(fn.body.body,next).value??literal(null);
  }
  function statements(nodes,ctx) {
    for(const n of nodes) {
      if(n.type==='ReturnStatement')return {returned:true,value:evaluate(n.argument,ctx)};
      if(n.type==='VariableDeclaration')for(const d of n.declarations)bind(d.id,evaluate(d.init,ctx),ctx.env,ctx);
      else if(n.type==='ExpressionStatement')evaluate(n.expression,ctx);
      else if(settings.inventory&&n.type==='ForOfStatement') {
        const collection=awaited(evaluate(n.right,ctx));
        const loop={expression:text(n.right),kind:'for_of',iteration:'symbolic',evidence:evidence(n)};
        const loopCtx={...ctx,env:new Map(ctx.env),guards:[...(ctx.guards||[]),loop]};
        const item=collection.kind==='array'?{kind:'choice',condition:'collection element',values:collection.items}:member(collection,'*',n,ctx);
        const pattern=n.left.type==='VariableDeclaration'?n.left.declarations[0].id:n.left;
        bind(pattern,item,loopCtx.env,loopCtx);
        statements(n.body.type==='BlockStatement'?n.body.body:[n.body],loopCtx);
        for(const [key,value] of ctx.env)if(loopCtx.env.get(key)!==value)ctx.env.set(key,unknown('Loop-carried value requires iteration analysis'));
      }
      else if(n.type==='IfStatement') {
        const note={code:'conditional_flow',evidence:evidence(n),message:text(n.test)};ctx.notes.push(note);
        const leftCtx={...ctx,env:new Map(ctx.env),guards:[...(ctx.guards||[]),{expression:text(n.test),branch:true,evidence:evidence(n.test)}]};
        const rightCtx={...ctx,env:new Map(ctx.env),guards:[...(ctx.guards||[]),{expression:text(n.test),branch:false,evidence:evidence(n.test)}]};
        const left=statements(n.consequent.type==='BlockStatement'?n.consequent.body:[n.consequent],leftCtx);
        const right=n.alternate?statements(n.alternate.type==='BlockStatement'?n.alternate.body:[n.alternate],rightCtx):{};
        for(const key of new Set([...ctx.env.keys(),...leftCtx.env.keys(),...rightCtx.env.keys()])) {
          const a=leftCtx.env.get(key),b=rightCtx.env.get(key);
          if(a===b){if(a!==undefined)ctx.env.set(key,a);}
          else ctx.env.set(key,{kind:'choice',condition:text(n.test),values:[a||unknown('Uninitialized branch'),b||unknown('Uninitialized branch')]});
        }
        if(left.returned&&right.returned)return {returned:true,value:{kind:'choice',condition:text(n.test),values:[left.value,right.value]}};
      } else if(n.type==='BlockStatement') {const r=statements(n.body,ctx);if(r.returned)return r;}
      else if(['FunctionDeclaration','EmptyStatement','TSInterfaceDeclaration','TSTypeAliasDeclaration'].includes(n.type))continue;
      else ctx.notes.push({code:'unsupported_statement',evidence:evidence(n),message:n.type});
    }
    return {};
  }
  function makeRequest(n,ctx,transport,method,url,body,query,encoding,config=object({})) {
    if(operations.length>=(settings.maxOperations||1000)){ctx.notes.push({code:'operation_limit'});return unknown('Operation limit');}
    // Servlet-style URLs carry dispatch parameters in the query string
    // ("LoginServlet?method=Login") and are written relative to the page.
    // Split an inline query into request.query fields (static pairs plus one
    // trailing "key=" + dynamic value); anything harder stays embedded.
    const split=splitInlineQuery(url);
    if(split) {
      url=split.url;
      if(split.query)query=query?.kind==='object'?object({...query.fields,...split.query.fields}):split.query;
    }
    // A bare relative name (no '/', no '..') is resolved against the context
    // root by forward-based JSP navigation (jsp:forward/servlet forwards keep
    // the browser URL at the root). Recorded as an assumption via diagnostic,
    // never as proof; paths expressing their own base stay untouched.
    if(url?.kind==='literal'&&typeof url.value==='string'&&!url.value.startsWith('/')&&!url.value.includes('/')) {
      url=literal('/'+url.value);
      ctx.notes.push({code:'relative_url_context_root',evidence:evidence(n),message:'Relative URL normalized to the application context root (JSP forward navigation keeps page URLs at the root); verify against deployment.'});
    }
    const id='request_'+operations.length,mod=owner.get(n);
    visitedRequests.add(n);
    const op={id,framework:ctx.framework||mod.framework||'javascript',entry:ctx.entry,call_chain:ctx.chain,
      request:{transport,method,url,body,query,encoding,headers:config.fields?.headers||object({}),credentials:config.fields?.credentials||literal('runtime')},
      response_reads:[],evidence:evidence(n),diagnostics:ctx.notes,guards:[...(ctx.guards||[])],triggers:unique((ctx.triggers||[]).map(t=>({event:t.event,element_id:t.element_id||null,selector:t.selector??null,framework:t.framework}))),source_kind:'http_call',context:ctx.contextId};
    if(ctx.calls.some(f=>owner.get(f)?.interceptors)||mod.interceptors)op.diagnostics.push({code:'interceptor_or_defaults',message:'Request/response interceptors or mutable defaults were detected; contract needs review.'});
    const supportedConfig=new Set(['url','method','type','body','data','params','headers','credentials','contentType','success','withCredentials']);
    if(transport==='jquery')for(const key of ['dataType','error','complete','cache','timeout','async','processData'])supportedConfig.add(key);
    if(config.kind!=='object'||Object.keys(config.fields).some(k=>!supportedConfig.has(k)))op.diagnostics.push({code:'request_configuration',message:'Unsupported request configuration may change serialization, authentication or response handling.'});
    if(transport==='jquery') {
      const fields=config.fields||{},dtype=valueOf(fields.dataType),process=valueOf(fields.processData),ctype=valueOf(fields.contentType);
      if(op.request.headers?.kind==='object') {
        const headers=op.request.headers.fields;
        if(!Object.keys(headers).some(k=>k.toLowerCase()==='accept'))headers.Accept=literal(({json:'application/json, text/javascript, */*; q=0.01',text:'text/plain, */*; q=0.01',html:'text/html, */*; q=0.01',xml:'application/xml, text/xml, */*; q=0.01'})[dtype]||'*/*');
        if(typeof ctype==='string'&&!Object.keys(headers).some(k=>k.toLowerCase()==='content-type'))headers['Content-Type']=literal(ctype);
        else if(body?.kind==='json'&&!Object.keys(headers).some(k=>k.toLowerCase()==='content-type'))headers['Content-Type']=literal('application/x-www-form-urlencoded;charset=UTF-8');
      }
      if(fields.dataType&&(!['json','text','html','xml'].includes(dtype)))op.diagnostics.push({code:'request_configuration',message:'Script/JSONP/custom response converters require an adapter.'});
      if(fields.cache&&valueOf(fields.cache)!==true&&valueOf(fields.cache)!==false)op.diagnostics.push({code:'request_configuration',message:'Dynamic cache option'});
      if(valueOf(fields.cache)===false)op.request.cache_bust=true;
      if(fields.timeout) {const timeout=valueOf(fields.timeout);if(typeof timeout==='number'&&timeout>0&&timeout<=30000)op.request.timeout_ms=timeout;else if(timeout!==0)op.diagnostics.push({code:'request_configuration',message:'Unsupported timeout'});}
      if(ctype===false)op.diagnostics.push({code:'request_configuration',message:'Content type suppression requires a raw-body adapter'});
      if(process===false&&!['json','form_values','literal'].includes(body?.kind))op.diagnostics.push({code:'request_configuration',message:'Raw non-string body with processData=false is unresolved'});
      op.jquery_options={data_type:dtype||null,process_data:process??true,content_type:ctype??null};
    }
    for(const [header,value] of Object.entries(op.request.headers?.fields||{}))if(/csrf|xsrf|authorization/i.test(header)&&value.kind==='literal')op.request.headers.fields[header]=unknown('Literal credential requires a runtime provider');
    operations.push(op);
    return {kind:transport==='axios'?'axios_response':transport==='fetch'?'fetch_response':'response',request_id:id,pointer:''};
  }
  function clientSummary(client,ctx) {
    const summary={request_interceptors:[],request_interceptors_safe:[],response_interceptors:[],response_projection:[],response_unknown:false};
    const mod=owner.get(client.node);
    if(!mod)return summary;
    function identity(n,seen=new Set()) {
      if(n?.type!=='Identifier')return null;
      const b=bindingFor(n,n.name);if(!b||seen.has(b.identifier))return null;seen.add(b.identifier);
      const p=b.path,ownerModule=owner.get(n);
      if(p.isImportDefaultSpecifier()||p.isImportSpecifier()) {
        const source=p.parent.source.value,name=p.isImportDefaultSpecifier()?'default':p.node.imported.name;
        if(source==='axios'&&name==='default')return 'axios:default';
        const target=resolveModule(ownerModule,source),entry=target?.exports.get(name);
        if(typeof entry==='string'){const def=target.globals.getBinding(entry);return def?identity(def.identifier,seen):null;}
        if(entry?.type==='Identifier')return identity(entry,seen);
        return null;
      }
      if(p.isVariableDeclarator())return p.node.init?.type==='Identifier'?identity(p.node.init,seen):p.node.init;
      return null;
    }
    const wanted=client.kind==='external'&&client.module==='axios'?'axios:default':client.node;
    for(const p of interceptorRegistrations) {
      const n=p.node,c=n.type==='CallExpression'?n.callee:null;
      if(c?.type!=='MemberExpression'||propName(c)!=='use')continue;
      const type=c.object,interceptors=type?.object,base=interceptors?.object;
      if(interceptors?.type!=='MemberExpression'||propName(interceptors)!=='interceptors'||base?.type!=='Identifier')continue;
      if(identity(base)!==wanted)continue;
      const kind=propName(type);
      function identityHandler(handler) {
        // A pass-through interceptor cannot change the wire request: `config => config`
        // or `function (config) { return config; }`.
        if(handler?.kind!=='function')return false;
        const fn=handler.node;
        if(fn.params.length!==1||fn.params[0].type!=='Identifier')return false;
        const name=fn.params[0].name;
        let body=fn.body;
        if(body?.type==='BlockStatement') {
          if(body.body.length!==1||body.body[0].type!=='ReturnStatement')return false;
          body=body.body[0].argument;
        }
        return body?.type==='Identifier'&&body.name===name;
      }
      if(kind==='request') {
        const handler=evaluate(n.arguments[0],{...ctx,notes:[]});
        const safe=identityHandler(handler);
        if(safe)summary.request_interceptors_safe.push(evidence(n));
        else summary.request_interceptors.push(evidence(n));
        if(safe)summary.notes=(summary.notes||[]).concat([{code:'identity_request_interceptor',evidence:evidence(n),message:'Pass-through request interceptor does not alter the wire request.'}]);
      }
      if(kind!=='response')continue;
      summary.response_interceptors.push(evidence(n));
      const handler=evaluate(n.arguments[0],{...ctx,notes:[]});
      let fn=handler.node,body=fn?.body;
      if(body?.type==='BlockStatement')body=body.body.length===1&&body.body[0].type==='ReturnStatement'?body.body[0].argument:null;
      const fields=[];
      while(body?.type==='MemberExpression'&&propName(body)!==undefined){fields.unshift(propName(body));body=body.object;}
      if(handler.kind!=='function'||fn.params.length!==1||body?.type!=='Identifier'||body.name!==fn.params[0].name)summary.response_unknown=true;
      else summary.response_projection.push(...fields);
    }
    if(summary.response_unknown)summary.response_projection=null;
    return summary;
  }
  function call(n,ctx) {
    const c=n.callee;
    const args=n.arguments.map(a=>evaluate(a.type==='SpreadElement'?a.argument:a,ctx));
    let target,receiver,key;
    if(c.type==='MemberExpression'||c.type==='OptionalMemberExpression') {
      receiver=evaluate(c.object,ctx);key=c.computed?valueOf(evaluate(c.property,ctx)):propName(c);target=['then','json',...(settings.inventory?['map','forEach','done','fail','always']:[])].includes(key)&&['response','axios_response','fetch_response','promise'].includes(receiver.kind)?unknown('Promise method'):member(receiver,key,c,ctx);
    } else target=evaluate(c,ctx);
    const ext=(module,name)=>target.kind==='external'&&target.module===module&&target.name===name;
    const builtin=name=>target.kind==='builtin'&&target.name===name;
    if(target?.kind==='function'&&target.builtin==='promise_resolve') {target.capture.push(args[0]||literal(null));return literal(null);}
    if(target?.kind==='function'&&target.builtin==='promise_reject') return literal(null);
    if(builtin('Promise')) {
      const capture=[];
      if(args[0]?.kind==='function')invoke(args[0].node,[{kind:'function',builtin:'promise_resolve',capture}],ctx);
      return promise({kind:'promise_resolved',values:capture});
    }
    if(target?.kind==='instance_method'){const result=invoke(target.node,args,{...ctx,thisValue:target.instance},n);return target.node.async?promise(result):result;}
    if(builtin('fetch')) {
      const cfg=args[1]||object({}),fields=cfg.fields||{};
      return promise(makeRequest(n,ctx,'fetch',fields.method||(cfg.kind==='object'?literal('GET'):unknown('Unresolved request method')),args[0]||unknown('Missing URL'),fields.body||(cfg.kind==='object'?literal(null):unknown('Unresolved request body')),object({}),fields.body?.kind==='json'?'json':fields.body?'unknown':'none',cfg));
    }
    if((receiver?.kind==='external'&&receiver.module==='axios'&&receiver.name==='default'&&key==='create'))return {kind:'axios_client',config:args[0]||object({}),node:n,evidence:evidence(n),interceptors:owner.get(n)?.interceptors};
    if(receiver?.kind==='axios_client'||receiver?.kind==='external'&&receiver.module==='axios'&&receiver.name==='default') {
      if(['get','post','put','patch','delete','head','options','request'].includes(key)) {
        if(receiver.interceptors)ctx.notes.push({code:'interceptor_or_defaults',evidence:receiver.evidence,message:'Imported client has interceptors or mutable defaults.'});
        const instanceDefaults=receiver.config?.fields||{};
        if(receiver.config && (receiver.config.kind!=='object'||Object.keys(instanceDefaults).some(k=>k!=='baseURL')))ctx.notes.push({code:'axios_defaults',message:'Instance defaults beyond baseURL require review.'});
        const write=['post','put','patch'].includes(key),cfg=key==='request'?args[0]:(args[write?2:1]||object({}));
        const fields=cfg?.fields||{},defaults=receiver.config?.fields||{},base=fields.baseURL||defaults.baseURL||literal('');
        const effective=object({...defaults,...fields});delete effective.fields.baseURL;
        const url=key==='request'?fields.url:args[0];
        const full=joinURL(base,url||unknown('Missing URL'));
        const result=makeRequest(n,ctx,'axios',key==='request'?(fields.method||literal('GET')):literal(key.toUpperCase()),full,key==='request'?(fields.data||literal(null)):write?(args[1]||literal(null)):(fields.data||defaults.data||literal(null)),fields.params||defaults.params||object({}),'json',effective);
        if(settings.inventory) {
          const op=operations.find(o=>o.id===result.request_id);
          if(!op)return promise(result);
          op.client=clientSummary(receiver,ctx);
          const summary=op.client;
          if(summary.response_projection) {let value=result;for(const field of summary.response_projection)value=member(value,field,n,ctx);return promise(value);}
          if(summary.response_unknown)return promise({kind:'unknown',reason:'Unresolved response interceptor',response_origin:result.request_id});
        }
        return promise(result);
      }
    }
    if(ext('react','useState')) {
      const parent=nodePaths.get(n)?.parentPath?.node;const id=parent?.id?.elements?.[0];
      const state={...input('react_state',id?.name||'state',id||n,typeOf(n.typeParameters?.params?.[0])),state_id:stateId(id||n),state_path:[]};
      return {kind:'array',items:[state,{kind:'state_setter',state}]};
    }
    if(ext('vue','ref')||ext('vue','reactive')) {
      const id=nodePaths.get(n)?.parentPath?.node?.id;const state={...input('vue_state',id?.name||'state',id||n),state_id:stateId(id||n),state_path:[]};
      return ext('vue','ref')?{kind:'ref',value:state}:state;
    }
    if(ext('vue-router','useRoute')||ext('react-router-dom','useParams')||ext('react-router','useParams'))return input('route',ext('vue-router','useRoute')?'route':'params',n);
    const queryModule=target.kind==='external'&&['@tanstack/react-query','@tanstack/vue-query'].includes(target.module);
    if(settings.inventory&&queryModule&&target.name==='useMutation')return {kind:'mutation',options:args[0]?.fields||{}};
    if(settings.inventory&&queryModule&&target.name==='useQueryClient')return {kind:'query_client'};
    if(settings.inventory&&queryModule&&target.name==='useQuery') {
      const fields=args[0]?.fields||{},before=operations.length;
      const value=fields.queryFn?.kind==='function'?awaited(invoke(fields.queryFn.node,[],{...ctx,guards:[...(ctx.guards||[]),{kind:'query_enabled',condition:fields.enabled||literal(true)}]},n)):unknown('Unresolved queryFn');
      queryRegistrations.push({key:fields.queryKey,operations:operations.slice(before).map(o=>o.id),evidence:evidence(n)});
      return {kind:'query_result',value};
    }
    if(settings.inventory&&receiver?.kind==='query_client'&&key==='invalidateQueries') {
      invalidations.push({key:args[0]?.fields?.queryKey,exact:args[0]?.fields?.exact||literal(false),source_requests:ctx.mutationRequests||[],evidence:evidence(n)});
      return promise(literal(null));
    }
    if(settings.inventory&&target.kind==='mutation_call') {
      const options=target.spec.options,before=operations.length;
      const result=options.mutationFn?.kind==='function'?awaited(invoke(options.mutationFn.node,args,ctx,n)):unknown('Unresolved mutationFn');
      const next={...ctx,mutationRequests:operations.slice(before).map(o=>o.id),guards:[...(ctx.guards||[]),{kind:'mutation_success',evidence:evidence(n)}]};
      for(const callback of [options.onSuccess,args[1]?.fields?.onSuccess])if(callback?.kind==='function')invoke(callback.node,[result,args[0]],next,n);
      return target.async?promise(result):literal(null);
    }
    if(settings.inventory&&receiver?.kind==='xhr') {
      if(key==='open') {const m=args[0];receiver.method=m?.kind==='literal'&&typeof m.value==='string'?literal(m.value.toUpperCase()):m||unknown('Unresolved XHR method');receiver.url=args[1]||unknown('Unresolved XHR URL');receiver.openSite=evidence(n);return literal(null);}
      if(key==='setRequestHeader') {const name=valueOf(args[0]);if(typeof name==='string')receiver.headers[name]=args[1]||unknown('Header value');return literal(null);}
      if(key==='send') {
        const body=args[0]||literal(null);
        const encoding=body.kind==='json'?'json':body.kind==='form_values'?'form_urlencoded':['literal','template'].includes(body.kind)?'none':'unknown';
        const result=makeRequest(n,ctx,'xhr',receiver.method||unknown('Missing XHR method'),receiver.url||unknown('Missing XHR URL'),body,object({}),encoding,object({headers:object(receiver.headers)}));
        receiver.request_id=result.request_id;
        // The open() site is a candidate in request_sites; the operation lands
        // on send(). Link them so the open site is not reported unresolved.
        if(receiver.openSite){const s=requestSites.find(x=>x.kind==='call'&&x.evidence.path===receiver.openSite.path&&x.evidence.offset===receiver.openSite.offset);if(s)s.resolved_operation=result.request_id;}
        if(receiver.handler?.kind==='function')invoke(receiver.handler.node,[],{...ctx,thisValue:receiver},n);
        return literal(null);
      }
      if(key==='addEventListener'&&args[1]?.kind==='function'&&['load','readystatechange','loadend'].includes(valueOf(args[0])||'')) {
        receiver.handler=args[1];
        if(receiver.request_id)invoke(args[1].node,[],{...ctx,thisValue:receiver},n);
        return literal(null);
      }
    }
    if(target.kind==='function'){const result=invoke(target.node,args,ctx,n);return target.node.async?promise(result):result;}
    if(target.kind==='state_setter') {if(settings.inventory)stateWrites.push({state_id:target.state.state_id,state_path:[],value:args[0],context:ctx.contextId,guards:ctx.guards||[],evidence:evidence(n)});ctx.notes.push({code:'react_state_snapshot',evidence:evidence(n),message:'Setter schedules a render; current closure retains its state input.'});return literal(null);}
    if(builtin('$')||builtin('jQuery')||ext('jquery','default'))return args[0]?.kind==='jquery_selection'?{...args[0],jquery_global:target.kind==='builtin'?target.name:null}:{kind:'jquery_selection',selector:args[0]||unknown('Missing selector'),jquery_global:target.kind==='builtin'?target.name:null};
    if(settings.inventory&&receiver?.kind==='builtin'&&receiver.name==='document'&&['querySelector','querySelectorAll'].includes(key))return {kind:'jquery_selection',selector:args[0]||unknown('Missing selector'),native:true};
    if(settings.inventory&&receiver?.kind==='builtin'&&receiver.name==='document'&&key==='getElementById')return {kind:'jquery_selection',selector:args[0]?.kind==='literal'?literal('#'+args[0].value):unknown('Dynamic element id'),native:true};
    if(settings.inventory&&receiver?.kind==='jquery_selection') {
      const selector=valueOf(receiver.selector),argument=valueOf(args[0]);
      if(key==='addEventListener'&&args[1]?.kind==='function'){
        // Same identity rules as jQuery .on(): resolve the template element in
        // this file; otherwise register a script-side element and let the UI
        // graph merge cross-file twins (template wins, alias kept). runEvent
        // also records the handler as an entry function so later candidate
        // passes do not rediscover it.
        const bound=typeof selector==='string'?selector:null;
        let elementId=null;
        if(bound&&domElements) {
          elementId=domElements.resolve(evidence(n).path,bound);
          if(!elementId) {
            const attrs={};
            if(bound.startsWith('#'))attrs.id=bound.slice(1);
            else if(bound.startsWith('[name="')&&bound.endsWith('"]'))attrs.name=bound.slice(7,-2);
            elementId=domElements.register({tag:argument==='submit'?'form':'button',attrs,text:null,framework:'dom',evidence:evidence(n),source:evidence(n),constraints:{}});
          }
        }
        runEvent(args[1],{...ctx,thisValue:receiver,guards:[...(ctx.guards||[]),{kind:'event',event:argument,selector:bound}]},{framework:'dom',event:argument,selector:bound,element_id:elementId,evidence:evidence(n)});
        return literal(null);
      }
      if(typeof selector==='string'&&['attr','getAttribute','data'].includes(key)&&args.length===1&&typeof argument==='string') {
        const attr=key==='data'?'data-'+argument.replace(/[A-Z]/g,c=>'-'+c.toLowerCase()):argument;
        return dom.read(selector,attr,key==='data'?argument:null,receiver.jquery_global||null);
      }
      if(typeof selector==='string'&&key==='closest'&&typeof argument==='string'){const selected=dom.closestSelector(selector,argument);return selected?{...receiver,selector:literal(selected)}:unknown('Closest DOM ancestor is not uniquely bound in source');}
      if(typeof selector==='string'&&key==='find'&&typeof argument==='string'&&!selector.includes(',')&&!argument.includes(','))return {...receiver,selector:literal(selector+' '+argument)};
      if(typeof selector==='string'&&['serialize','serializeArray'].includes(key)&&!args.length)return {kind:'form_values',selector,representation:key==='serialize'?'encoded':'pairs',definitions:dom.formDefinitions(selector),evidence:evidence(n)};
      if(['each','forEach'].includes(key)&&args[0]?.kind==='function')return invoke(args[0].node,key==='each'?[input('iteration','index',n,'number'),receiver]:[receiver],{...ctx,thisValue:receiver},n);
    }
    if(receiver?.kind==='jquery_selection'&&key==='val'&&!args.length)return input('dom_value',valueOf(receiver.selector)||'<dynamic selector>',n,'string');
    if(receiver?.kind==='builtin'&&receiver.name==='JSON'&&key==='stringify')return {kind:'json',value:args[0]||unknown('Missing JSON value')};
    if(['Number','String','Boolean','encodeURIComponent'].some(builtin))return {kind:'transform',operator:target.name,value:args[0]||unknown('Missing argument')};
    if(receiver?.kind==='fetch_response'&&key==='json')return promise({kind:'response',request_id:receiver.request_id,pointer:''});
    if(settings.inventory&&['map','forEach'].includes(key)&&['response','input','array'].includes(receiver?.kind)&&args[0]?.kind==='function') {
      const items=receiver.kind==='array'?receiver.items.slice(0,32):[member(receiver,'*',n,ctx)];
      const next={...ctx,guards:[...(ctx.guards||[]),{expression:text(c.object),kind:key,iteration:'symbolic',evidence:evidence(n)}]};
      return {kind:'array',items:items.map(item=>invoke(args[0].node,[item],next,n))};
    }
    if(receiver?.kind==='input'&&receiver.state_id&&key==='resolve') {
      deferredValues(receiver.state_id).push(args[0]||literal(null));
      return literal(null);
    }
    if(receiver?.kind==='input'&&receiver.state_id&&key==='reject') return literal(null);
    if(receiver?.kind==='input'&&receiver.state_id&&key==='promise')return promise({kind:'deferred_value',state_id:receiver.state_id});
    if(receiver?.kind==='input'&&receiver.state_id&&['done','always'].includes(key)&&args[0]?.kind==='function')return invoke(args[0].node,[{kind:'deferred_value',state_id:receiver.state_id}],{...ctx,thisValue:receiver},n);
    if(receiver?.kind==='promise'&&['then',...(settings.inventory?['done']:[])].includes(key)&&args[0]?.kind==='function'){let resolved=receiver.value;if(resolved?.kind==='promise_resolved'&&resolved.values?.length===1)resolved=resolved.values[0];const value=invoke(args[0].node,[resolved],{...ctx,thisValue:receiver.callback_context},n);return key==='done'?receiver:promise(value);}
    if(settings.inventory&&receiver?.kind==='promise'&&['fail','always'].includes(key))return receiver;
    if(['fetch_response','axios_response','response'].includes(receiver?.kind)&&key==='then'&&args[0]?.kind==='function')return invoke(args[0].node,[receiver],ctx,n);
    const jqueryReceiver=receiver?.kind==='builtin'&&['$','jQuery'].includes(receiver.name)||receiver?.kind==='external'&&receiver.module==='jquery';
    if(jqueryReceiver&&key==='Deferred')return {kind:'deferred'};
    // ---- Table-driven pure-function registry (P1) ----------------------------
    // Tables hold data, not logic: extending coverage means adding rows, never
    // new code paths. Only value-normalizing, side-effect-free helpers are
    // listed; anything absent stays on the generic fallback (P0 parameterization).
    const pureReturnType=PURE_GLOBAL_FUNCS.get(target.name)&&target.kind==='builtin'?PURE_GLOBAL_FUNCS.get(target.name):null;
    if(pureReturnType)return {kind:'transform',operator:target.name,value:args[0]||unknown('Missing argument'),type:pureReturnType,dataless:true};
    if(jqueryReceiver&&JQUERY_PURE_FUNCS.has(key))return {kind:'transform',operator:'trim',value:args[0]||unknown('Missing argument'),type:JQUERY_PURE_FUNCS.get(key),dataless:true};
    if(receiver?.kind==='external'&&LODASH_PURE_FUNCS.has(key))return {kind:'transform',operator:key,value:args[0]||unknown('Missing argument'),type:LODASH_PURE_FUNCS.get(key),dataless:true};
    // namespace_member arrives on the member() result (the call target), not the receiver.
    if(target?.kind==='unknown'&&target.namespace_member&&LODASH_PURE_FUNCS.has(target.namespace_member))return {kind:'transform',operator:target.namespace_member,value:args[0]||unknown('Missing argument'),type:LODASH_PURE_FUNCS.get(target.namespace_member),dataless:true};
    // Date instances: member() already produced a typed, dataless transform — pass it through.
    if(target?.kind==='transform'&&target.dataless)return target;
    if(BUILTIN_WRAPPER_TYPES.has(key)&&receiver?.kind==='builtin'&&['Number','String','Boolean'].includes(receiver.name))return {kind:'transform',operator:key,value:receiver,type:BUILTIN_WRAPPER_TYPES.get(key),dataless:true};
    if(PURE_METHOD_RETURN_TYPES.has(key)&&['input','transform','template','literal'].includes(receiver?.kind))return {kind:'transform',operator:key,value:receiver,type:PURE_METHOD_RETURN_TYPES.get(key),dataless:true};
    if(jqueryReceiver&&['get','post','getJSON'].includes(key)) {
      const data=args[1]?.kind==='function'?literal(null):args[1]||literal(null);
      const method=key==='post'?'POST':'GET';
      const result=makeRequest(n,ctx,'jquery',literal(method),args[0]||unknown('Missing URL'),method==='POST'?data:literal(null),method==='GET'?data:object({}),method==='POST'?'form_urlencoded':'none');
      const callback=args.find((a,i)=>i>0&&a.kind==='function');if(callback)invoke(callback.node,[result],ctx,n);
      return promise(result);
    }
    if(jqueryReceiver&&key==='ajax') {
      const cfg=args[0]?.kind==='literal'?args[1]:args[0],fields=cfg?.fields||{};
      const contentType=valueOf(fields.contentType)||'';
      const method=fields.method||fields.type||literal('GET'),read=['GET','HEAD'].includes(String(valueOf(method)).toUpperCase());
      const data=fields.data||literal(null),form=data.kind==='form_values';
      const result=makeRequest(n,ctx,'jquery',method,args[0]?.kind==='literal'?args[0]:fields.url||unknown('Missing URL'),read?literal(null):data,read?data:object({}),
        read?'none':data.kind==='json'?'json':form?'form_urlencoded':fields.data?'form_urlencoded':'none',cfg);
      if(form){const op=operations.find(o=>o.id===result.request_id);if(op)op.request.form_data=data;}
      if(fields.success?.kind==='function')invoke(fields.success.node,[result],{...ctx,thisValue:cfg},n);
      const response=promise(result);if(settings.inventory)response.callback_context=cfg;return response;
    }
    // EasyUI data widgets: $("#grid").datagrid({url:"Servlet?method=List", method:"post"}).
    // The plugin fetches the URL itself (queryParams join the request the same
    // way as jQuery's data option; pagination params are runtime state the
    // source never spells out, so they are not invented here). Only the
    // initialization call carries the URL; reload/load calls re-fetch it.
    if(receiver?.kind==='jquery_selection'&&EASYUI_DATA_WIDGETS.has(key)&&args[0]?.kind==='object'&&args[0].fields?.url) {
      const fields=args[0].fields;
      const method=fields.method||fields.type||literal('POST');
      const read=['GET','HEAD'].includes(String(valueOf(method)).toUpperCase());
      const params=fields.queryParams?.kind==='object'?fields.queryParams:null;
      const config={kind:'object',fields:{url:fields.url,...(fields.method?{method:fields.method}:{})}};
      const result=makeRequest(n,ctx,'jquery',method,fields.url,read||!params?literal(null):params,read&&params?params:object({}),read?'none':params?'form_urlencoded':'none',config);
      if(fields.onLoadSuccess?.kind==='function')invoke(fields.onLoadSuccess.node,[result],ctx,n);
      return promise(result);
    }
    const safeObserver=c.type==='MemberExpression'&&!c.computed&&((c.object.type==='Identifier'&&c.object.name==='console'&&!bindingFor(c.object,'console'))||['preventDefault','stopPropagation'].includes(propName(c)));
    if(!safeObserver)ctx.notes.push({code:'unresolved_call',evidence:evidence(n),message:'Unresolved call may transform values or cause side effects: '+text(c).slice(0,100)});
    return unknown('Unresolved call: '+text(c).slice(0,120));
  }
  function joinURL(base,url) {
    if(valueOf(url)?.match?.(/^(?:https?:)?\/\//))return url;
    if(valueOf(base)==='')return url;
    if(typeof valueOf(base)==='string') {
      const b=valueOf(base).replace(/\/$/,'');
      if(typeof valueOf(url)==='string')return literal(b+'/'+valueOf(url).replace(/^\//,''));
      if(url.kind==='template'&&typeof valueOf(url.parts[0])==='string')return {kind:'template',parts:[literal(b+'/'+valueOf(url.parts[0]).replace(/^\//,'')),...url.parts.slice(1)]};
    }
    return {kind:'unknown',reason:'Unresolved API base URL',base,url};
  }
  const context=(entry,framework,thisValue)=>({contextId:JSON.stringify(entry),guards:[],env:new Map(),resolving:new Set(),exports:new Set(),calls:[],chain:[],notes:[],depth:0,entry,framework,thisValue});
  const entryFunctions=new Set();
  function runEvent(handler,ctx,event) {
    events.push(event);
    // The triggering event travels with the interpretation so that a request
    // discovered underneath can name the element a user acted on. It is kept
    // separate from `guards`, which describes control flow (loops, branches):
    // conflating the two would make "why did this run" unanswerable.
    const next={...ctx,triggers:[...(ctx.triggers||[]),event]};
    if(handler?.kind==='function') {entryFunctions.add(handler.node);invoke(handler.node,[input('event','event',handler.node)],next);}
    else {event.diagnostic='Handler could not be resolved';}
  }
  // Pass 1: pre-register template elements. Imperative event bindings in the
  // same file resolve their target by identity, so the index must be complete
  // before any event interpretation runs. Purely structural: no expressions
  // are evaluated here, the interpretive pass below visits the template again.
  // JSP templates parse raw (holes stay visible for the honest guards); other
  // server templates are masked first so <%%> islands cannot break the parser.
  const templateSource=mod=>mod.jspHoles?mod.template.content:stripServerTags(mod.template.content);
  if(domElements)for(const mod of modules.values()) {
    if(!mod.template)continue;
    let tree;try{tree=parseTemplate(templateSource(mod));}catch{continue;}
    const previsit=node=> {
      if(node.type===1) {
        const line=(mod.template.loc?.start.line||1)+node.loc.start.line-1;
        const attrs=Object.fromEntries(node.props.filter(p=>p.type===6).map(p=>[p.name,p.value?.content??'']));
        domElements.register({tag:node.tag,attrs,text:templateTextOf(node),framework:mod.framework||'html',evidence:{path:mod.path,start:line,end:line},constraints:htmlConstraints(attrs,a=>a)});
      }
      for(const child of node.children||[])previsit(child);
    };
    previsit(tree);
  }
  // Static route declarations and navigation call sites (P1). Shares the same
  // honesty rules: literal targets only, dynamic expressions stay partial.
  if(settings.inventory) {
    const collected=collectRoutes(modules, null);
    routes.push(...collected.routes);
    navigations.push(...collected.navigations);
  }
  for(const mod of modules.values()) {
    if(settings.inventory)for(const p of mod.paths) {
      const n=p.node;
      if(n.type==='CallExpression'&&n.callee) {
        const chain=calleeChain(n.callee);
        if(chain.length)callSiteIndex.push({module:mod.path,chain,args:n.arguments,evidence:evidence(n)});
      } else if(n.type==='FunctionDeclaration'&&n.id?.name) {
        const key=mod.path+':'+n.id.name;
        if(!functionIndex.has(key))functionIndex.set(key,n.params.map(x=>x.type==='Identifier'?x.name:null));
      } else if(p.isAssignmentExpression()) {
        const parts=globalPath(n.left);
        if(parts&&parts.length>=2) {
          if(!moduleNamespaces.has(mod.path))moduleNamespaces.set(mod.path,new Set());
          moduleNamespaces.get(mod.path).add(parts[parts.length-1]);
        }
      }
    }
    for(const p of mod.paths) {
      const n=p.node;
      if(n.type==='JSXOpeningElement') {
        const attrs=Object.fromEntries(n.attributes.filter(a=>a.type==='JSXAttribute').map(a=>[a.name.name,a]));
        const ctx=context(evidence(n),'react');
        const tag=n.name.name||'<member component>';
        const expr=a=>a?.value?.type==='JSXExpressionContainer'?a.value.expression:a?.value;
        // Static attribute values only. A JSX expression container is dynamic and
        // must not be treated as a literal identity or a literal label.
        const literals={};for(const [name,a] of Object.entries(attrs)){const v=a.value?.type==='JSXExpressionContainer'?null:a?.value;if(v&&typeof v.value==='string')literals[name]=v.value;}
        const constraints=htmlConstraints(attrs,a=>a.value===null?true:valueOf(evaluate(expr(a),ctx)));
        // Element text lives in sibling JSXText nodes, which the opening-element
        // walk never sees; without it a <button>Save</button> has no label.
        const elementId=domElements?.register({tag,attrs:literals,text:jsxTextOf(p),framework:'react',evidence:evidence(n),source:evidence(n),constraints});
        // Conditional rendering: {cond && <el/>} or {cond ? <el/> : null}. The
        // opening element never sees the wrapper expression; climb one more
        // level to the expression container's parent to read the condition.
        if(settings.inventory&&elementId) {
          const vg=jsxVisibility(p,mod.code);
          if(vg.length)visibilityGuards.set(elementId,vg);
        }
        if(attrs.value||attrs.checked)controls.push({framework:'react',tag,element_id:elementId,binding:evaluate(expr(attrs.value||attrs.checked),ctx),constraints,evidence:evidence(n),custom_component:!/^[a-z]/.test(tag)});
        for(const [name,a] of Object.entries(attrs))if(/^on[A-Z]/.test(name)&&name!=='onChange') {
          const handler=evaluate(expr(a),ctx);runEvent(handler,ctx,{framework:'react',event:name,target:tag,element_id:elementId,evidence:evidence(a)});
        }
        // <Link to="/x"> / <NavLink to="/x">: declarative navigation anchors.
        // A literal to-string is a route reference; expression targets stay
        // partial rather than guessed.
        if(settings.inventory&&(tag==='Link'||tag==='NavLink')&&attrs.to) {
          const to=attrs.to.value?.type==='JSXExpressionContainer'?null:(attrs.to.value?.value??null);
          navigations.push({kind:'link',target:typeof to==='string'&&to.length?to:null,expression:to===null?'<dynamic>':null,certainty:to===null?'partial':'literal',framework:'react',element_id:elementId,evidence:evidence(attrs.to)});
        }
      }
      if(n.type==='CallExpression'&&n.callee.type==='MemberExpression'&&['on','click','submit'].includes(propName(n.callee))) {
        const ctx=context(evidence(n),'jquery');const target=evaluate(n.callee.object,ctx);
        if(target.kind!=='jquery_selection')continue;
        const args=n.arguments,handler=args.at(-1);const fn=evaluate(handler,ctx);
        const delegated=propName(n.callee)==='on'&&args.length>=3?valueOf(evaluate(args[1],ctx)):null;
        const eventSelector=delegated?(valueOf(target.selector)?valueOf(target.selector)+' '+delegated:delegated):valueOf(target.selector);
        ctx.thisValue={...target,kind:'jquery_selection',selector:typeof eventSelector==='string'?literal(eventSelector):unknown('Dynamic event target')};
        // Delegated events name their real target in the delegate argument,
        // not in the receiver ($(document) is only the listener surface).
        // The target usually is a template element registered while indexing
        // this file's template: resolve it by identity first so imperative and
        // template views agree on one element_id. Only when no template
        // element matches does the selector itself become the identity.
        const boundSelector=typeof delegated==='string'?delegated:typeof valueOf(target.selector)==='string'?valueOf(target.selector):null;
        let elementId=null;
        if(boundSelector&&domElements) {
          const known=domElements.resolve(evidence(n).path,boundSelector);
          if(known)elementId=known;
          else {
            const attrs={};
            if(boundSelector.startsWith('#'))attrs.id=boundSelector.slice(1);
            else if(boundSelector.startsWith('[name="')&&boundSelector.endsWith('"]'))attrs.name=boundSelector.slice(7,-2);
            elementId=domElements.register({tag:propName(n.callee)==='submit'?'form':'button',attrs,text:null,framework:'jquery',evidence:evidence(n),source:evidence(n),constraints:{}});
          }
        }
        runEvent(fn,ctx,{framework:'jquery',event:propName(n.callee)==='on'?valueOf(evaluate(args[0],ctx)):propName(n.callee),selector:valueOf(target.selector),delegated_selector:delegated,element_id:elementId,evidence:evidence(n)});
      }
    }
    if(mod.template) {
      let template;
      try {template=parseTemplate(templateSource(mod));}catch {diagnostics.push({code:'template_parse_error',path:mod.path});continue;}
      // Vue Options API: data is state, methods are callable; no execution of data().
      const option=mod.exports.get('default');const raw=option?.type==='ObjectExpression'?option:null;
      const methods=raw?.properties.find(p=>keyName(p)==='methods')?.value;
      const thisFields=Object.create(null);
      for(const m of methods?.properties||[])thisFields[keyName(m)]={kind:'function',node:m.type==='ObjectMethod'?m:m.value};
      const data=raw?.properties.find(p=>keyName(p)==='data');const dataFn=data?.type==='ObjectMethod'?data:data?.value;
      if(dataFn)for(const r of dataFn.body?.body||[])if(r.type==='ReturnStatement'&&r.argument?.type==='ObjectExpression')for(const p of r.argument.properties)thisFields[keyName(p)]=input('vue_state',keyName(p),p);
      const thisValue=object(thisFields);
      function templateExpr(code,ctx) {
        try {
          const n=parseExpression(code,options);
          // Template names resolve in script setup, or through Options methods/state.
          function attach(node) {
            if(!node||typeof node!=='object')return;
            if(node.type){owner.set(node,mod);nodePaths.set(node,{scope:{getBinding:name=>mod.globals.getBinding(name)}});if(node.loc){node.loc.start.line+=ctx.entry.start-1;node.loc.end.line+=ctx.entry.start-1;}}
            for(const [k,v] of Object.entries(node))if(!['loc','extra'].includes(k)){if(Array.isArray(v))v.forEach(attach);else attach(v);}
          }
          attach(n);
          if(n.type==='Identifier'&&thisFields[n.name])return thisFields[n.name];
          return evaluate(n,ctx);
        }catch{return unknown('Unsupported template expression: '+code);}
      }
      function visit(node,inherited=[]) {
        let guardsForChildren=inherited;
        if(node.type===1) {
          const line=(mod.template.loc?.start.line||1)+node.loc.start.line-1;
          const ev={path:mod.path,start:line,end:line};
          const attrs=Object.fromEntries(node.props.filter(p=>p.type===6).map(p=>[p.name,p]));
          const ctx={...context(ev,mod.framework,thisValue),templateLocals:thisFields};
          // Template attributes are literal only when written as static values;
          // a bound attribute (:id / v-bind) is dynamic and is not an identity.
          const literals={};for(const [name,p] of Object.entries(attrs)){const v=(p.value?.content??'');if(typeof v==='string')literals[name]=v;}
          const constraints=htmlConstraints(attrs,a=>a.value?.content??true);
          // Interpretive pass: template elements were registered by the
          // structural pre-pass; look them up so the two passes agree on ids.
          const elementId=domElements?domElements.lookup({tag:node.tag,attrs:literals,text:templateTextOf(node),evidence:ev}):null;
          if(settings.inventory&&node.tag==='form') {
            const action=attrs.action?.value?.content||'';
            const method=(attrs.method?.value?.content||'GET').toUpperCase();
            const site={kind:'html_form',callee:'form',method_hint:method,arguments:[action],evidence:ev,certainty:'declaration'};
            requestSites.push(site);
            operations.push({id:'request_'+operations.length,framework:mod.framework||'html',entry:ev,call_chain:[],context:JSON.stringify(ev),source_kind:'html_form',evidence:ev,
              request:{transport:'form',method:literal(method),url:action.startsWith('/')&&!/[{<]/.test(action)?literal(action):unknown('Rendered or implicit form action'),body:unknown('Form successful controls and CSRF require serialization binding'),query:object({}),headers:object({}),credentials:literal('runtime'),encoding:'form_urlencoded'},response_reads:[],guards:[],diagnostics:[{code:'form_binding_required'}]});
          }
          for(const prop of node.props)if(prop.type===7&&prop.name==='model') {
            const value=templateExpr(prop.exp?.content||'',ctx);
            controls.push({framework:'vue',tag:node.tag,element_id:elementId,binding:value.kind==='ref'?value.value:value,constraints,modifiers:prop.modifiers.map(m=>typeof m==='string'?m:m.content),evidence:ev,custom_component:node.tagType!==0});
          } else if(prop.type===7&&prop.name==='on') {
            const code=prop.exp?.content||'';
            const handler=templateExpr(/^[A-Za-z_$][\w$]*$/.test(code)?code:'($event) => { '+code+' }',ctx);
            runEvent(handler,ctx,{framework:'vue',event:prop.arg?.content,target:node.tag,element_id:elementId,evidence:ev});
          }
          if(mod.framework==='jquery'&&['input','select','textarea'].includes(node.tag)) {
            const id=attrs.id?.value?.content,name=attrs.name?.value?.content;
            controls.push({framework:'jquery',tag:node.tag,element_id:elementId,selector:id?'#'+id:name?'[name="'+name+'"]':null,constraints,evidence:ev});
          }
          // Conditional rendering (v-if / v-show / v-for): record what can be
          // statically read from the directive expression. Not exhaustive —
          // the goal is to warn the planner that this element may be absent.
          // Directives apply to descendants too: a v-for <li> (itself not an
          // interactive element) renders its interactive children per
          // iteration, so guards must be collected even without elementId and
          // passed down.
          if(settings.inventory) {
            const own=[];
            for(const prop of node.props) {
              if(prop.type!==7)continue;
              if(prop.name==='if')own.push({kind:'v-if',expression:prop.exp?.content||'',evidence:ev});
              else if(prop.name==='show')own.push({kind:'v-show',expression:prop.exp?.content||'',evidence:ev});
              else if(prop.name==='for')own.push({kind:'v-for',expression:prop.exp?.content||'',evidence:ev});
            }
            if(elementId&&(own.length||inherited.length))visibilityGuards.set(elementId,[...inherited,...own]);
            guardsForChildren=own.length?[...inherited,...own]:inherited;
          }
        }
        for(const child of node.children||[])visit(child,guardsForChildren);
      }
      visit(template);
    }
  }
  if(settings.inventory) {
    for(const mod of modules.values()) {
      statements(mod.ast.program.body.filter(n=>['ExpressionStatement','VariableDeclaration'].includes(n.type)),context({...evidence(mod.ast.program),kind:'module_initializer'},mod.framework));
      for(const p of mod.paths) {
        const n=p.node;
        if(n.type==='CallExpression') {
          const name=n.callee.type==='Identifier'?n.callee.name:propName(n.callee);
          // Ambiguous method names need a plausible HTTP client receiver:
          // echarts/jquery internals call .get() on maps and models all day.
          const ambiguous=n.callee.type==='MemberExpression'&&AMBIGUOUS_METHOD_NAMES.has(name);
          if(['fetch','ajax','getJSON','get','post','put','patch','delete','request','open','send','sendBeacon','query','mutate','subscribe'].includes(name)
             &&(!ambiguous||HTTP_CLIENT_RECEIVERS.has(text(n.callee.object)))) {
            requestSites.push({kind:'call',callee:text(n.callee),arguments:n.arguments.slice(0,3).map(a=>/csrf|xsrf|authorization|password/i.test(text(a))?'<credential-related source expression; see source evidence>':text(a).slice(0,1200)),method_hint:['get','post','put','patch','delete'].includes(name)?name.toUpperCase():null,evidence:evidence(n),owner:evidence(p.getFunctionParent()?.node),certainty:'candidate'});
          }
        }
        if(n.type==='ObjectExpression') {
          const properties=new Map(n.properties.filter(x=>x.type==='ObjectProperty'&&!x.computed).map(x=>[keyName(x),x.value]));
          const method=properties.get('method'),url=properties.get('path')||properties.get('url');
          if(method?.type==='StringLiteral'&&/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(method.value)&&url&&(p.parentPath?.isReturnStatement()||p.parentPath?.isArrowFunctionExpression())) {
            descriptorSites.push(n);
            requestSites.push({kind:'request_descriptor',callee:'request descriptor',evidence:evidence(n),owner:evidence(p.getFunctionParent()?.node),certainty:'structural_candidate'});
          }
        }
      }
      // Function roots include wrappers/orchestrators, not just direct HTTP callers.
      for(const fn of mod.functions) {
        const parent=nodePaths.get(fn)?.parentPath;
        const top=!parent?.getFunctionParent();
        if(top&&!entryFunctions.has(fn))invoke(fn,[],context({...evidence(fn),kind:'function_candidate'},mod.framework));
      }
      for(const p of mod.paths) {
        if(p.node.type!=='CallExpression'||visitedRequests.has(p.node))continue;
        const name=p.node.callee.type==='Identifier'?p.node.callee.name:propName(p.node.callee);
        if(!['fetch','ajax','getJSON','get','post','put','patch','delete','request','sendBeacon'].includes(name))continue;
        const ctx=context({...evidence(p.node),kind:'site_candidate'},mod.framework);
        const fn=p.getFunctionParent()?.node;
        if(fn)ctx.chain=[{...evidence(fn),name:fn.id?.name||keyName(fn)||'anonymous'}];
        try{evaluate(p.node,ctx);}catch(e){diagnostics.push({code:'site_analysis_error',...evidence(p.node),message:String(e.message).slice(0,200)});}
      }
    }
    for(const node of descriptorSites) {
      const mod=owner.get(node),ctx=context({...evidence(node),kind:'descriptor_candidate'},mod.framework);
      const v=evaluate(node,ctx),fields=v.fields||v.known_fields||{};
      const output=makeRequest(node,ctx,'descriptor',fields.method,fields.path||fields.url,fields.body||fields.data||literal(null),fields.params||object({}),fields.body?.kind==='json'?'json':fields.body?'unknown':'json',object({}));
      const op=operations.find(x=>x.id===output.request_id);
      if(op){op.source_kind='request_descriptor';op.diagnostics.push({code:'dispatcher_unresolved',message:'A request declaration was found; its client base URL/auth/serialization binding is not yet proven.'});}
    }
  }
  // Analyze unbound API helpers too. Each is a candidate, not a reachable UI action.
  if(!settings.inventory)for(const mod of modules.values()) {
    const candidates=new Set(mod.paths.filter(p=>p.node.type==='CallExpression'&&/\b(fetch|ajax|post|get|put|patch|request)\b/.test(text(p.node.callee))).map(p=>p.getFunctionParent()?.node));
    for(const fn of mod.functions)if(!entryFunctions.has(fn)&&candidates.has(fn))invoke(fn,[],context({...evidence(fn),kind:'function_candidate'},mod.framework));
  }
  // Do not silently drop request-like sites under loops/try/dynamic callbacks.
  for(const mod of modules.values())for(const p of mod.paths) {
    const n=p.node;
    if(n.type!=='CallExpression'||visitedRequests.has(n))continue;
    if(/(?:^fetch$|[.](?:ajax|getJSON|post|put|patch|request)$)/.test(text(n.callee))) {
      diagnostics.push({code:'unanalyzed_request_candidate',...evidence(n),message:'Request-like call was not resolved in the supported flow subset: '+text(n.callee).slice(0,120)});
    }
  }
  function clean(v) {
    if(!v||typeof v!=='object')return v;
    if(['function','builtin','external','axios_client','jquery_selection','state_setter','module_namespace','global_namespace','mutation','mutation_call','query_client'].includes(v.kind))return unknown('Non-data value: '+v.kind);
    if(Array.isArray(v))return v.map(clean);
    return Object.fromEntries(Object.entries(v).filter(([k])=>k!=='node').map(([k,x])=>[k,clean(x)]));
  }
  if(settings.inventory)recoverContractSchemas(operations,callEdges,stateWrites);
  for(const op of operations) {
    op.request=clean(op.request);op.diagnostics=unique(op.diagnostics);op.response_reads=unique(op.response_reads);
    const inputs=[],unknowns=[];
    function scan(v){if(!v||typeof v!=='object')return;if(v.kind==='input')inputs.push(v);if(v.kind==='unknown')unknowns.push(v.reason);for(const x of Object.values(v))if(Array.isArray(x))x.forEach(scan);else scan(x);}
    scan(op.request);op.inputs=unique(inputs);op.unresolved=unique(unknowns);
    // Controls feed request inputs. Exact binding match first; for dom_value
    // reads the template control usually lives in another file (views/*.php
    // vs pages/*.js), so a selector match with the same file stem (account.php
    // ↔ account.js, appointments_modal.*) is accepted — different stems with
    // the same selector stay unmatched rather than guessed.
    const stemOf=p=>String(p||'').split('/').pop().replace(/\.[^.]+$/,'');
    op.controls=controls.filter(c=>op.inputs.some(i=>c.binding?.kind==='input'&&c.binding.source===i.source&&c.binding.name===i.name&&c.binding.evidence.path===i.evidence.path||i.source==='dom_value'&&c.selector===i.name&&(c.evidence.path===i.evidence.path||stemOf(c.evidence.path)===stemOf(i.evidence.path)))).map(clean);
    const method=valueOf(op.request.method)?.toUpperCase?.();
    op.endpoint_resolved=!!routeTemplate(op.request.url)&&['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(method);
    op.route_template=routeTemplate(op.request.url);op.http_method=method||null;
    op.request_resolved=!!op.route_template&&['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(method)&&!unknowns.length&&!op.diagnostics.length&&['json','none'].includes(op.request.encoding);
    op.validation='static_only';
  }
  const base={schema:'fcompiler.frontend-contracts/1',operations,controls:clean(controls),events,diagnostics,request_sites:requestSites,call_edges:unique(callEdges),dom_forms:dom?.forms||[],state_writes:clean(stateWrites),query_registrations:clean(queryRegistrations),cache_invalidations:clean(invalidations)};
  if(settings.inventory){base.routes=unique(routes);base.navigations=unique(navigations);}
  // The element index exists only in inventory mode; other callers must not see
  // an empty key that implies elements were looked for and not found.
  if(domElements){
    for(const e of domElements.list())if(visibilityGuards.has(e.element_id))e.visibility_guards=visibilityGuards.get(e.element_id);
    base.elements=domElements.list();
  }
  return base;
}
function htmlConstraints(attrs,value) {
  const out={};for(const name of ['required','min','max','minlength','maxlength','minLength','maxLength','pattern','type','multiple'])if(attrs[name])out[name]=value(attrs[name]);return out;
}
// Read the visible label of a JSX element from its literal text children.
// Dynamic labels ({label}) are skipped rather than guessed, so an element never
// gets a fake static name. Only the nearest JSXElement contributes: a parent's
// text is a different element's label.
function jsxTextOf(path) {
  const element=path?.parentPath?.node;
  if(!element||element.type!=='JSXElement')return '';
  const parts=[];
  for(const child of element.children||[])if(child.type==='JSXText')parts.push(child.value);
  return parts.join(' ').replace(/\s+/g,' ').trim();
}
// Same rule for template elements: concatenate literal text children only.
// Mustache interpolations live in separate expression nodes and are skipped.
function templateTextOf(node) {
  const parts=[];
  for(const child of node.children||[])if(child.type===2&&typeof child.content==='string')parts.push(child.content);
  return parts.join(' ').replace(/\s+/g,' ').trim();
}
// Conditional rendering wrappers around a JSX element:
//   {cond && <button/>}   {cond ? <button/> : null}   {list.map(x => <row/>)}
// The opening element lives inside an expression container; climb from it to
// the wrapper expression and read the condition text verbatim. Conditions are
// recorded as source text, not evaluated — the planner needs "depends on X",
// not a runtime truth value.
function jsxVisibility(path,code) {
  const out=[];
  const source=n=>code&&n?.start!=null?code.slice(n.start,n.end):'';
  // The opening element's direct parent is its own JSXElement; conditions live
  // one level above it (LogicalExpression / ConditionalExpression / map call).
  let cur=path?.parentPath?.parentPath, depth=0;
  while(cur&&depth<3) {
    const node=cur.node;
    if(node?.type==='LogicalExpression'&&node.operator==='&&') {
      out.push({kind:'jsx_and',expression:source(node.left),evidence:null});
      break;
    }
    if(node?.type==='ConditionalExpression') {
      out.push({kind:'jsx_conditional',expression:source(node.test),evidence:null});
      break;
    }
    if(node?.type==='CallExpression'&&node.callee?.type==='MemberExpression'&&!node.callee.computed&&['map','filter'].includes(node.callee.property?.name)) {
      out.push({kind:'jsx_map',expression:source(node.callee.object),evidence:null});
      break;
    }
    if(node?.type==='JSXElement'||node?.type==='JSXFragment')break;
    cur=cur.parentPath;depth++;
  }
  return out;
}
// Inline query strings on template/literal URLs: static "a=b" pairs and the
// trailing "key=" + <dynamic value> shape (cache-bust timestamps). Returns
// {url,query} with the query lifted into request.query fields, or null when
// the shape is anything less provable (mixed dynamics, repeated keys).
// Absolute-path literals ('/x?a=b') split here; all-literal relative URLs
// ('LoginServlet?method=Login') are left embedded for the context-root
// normalization and the lowering-side query split.
const BARE_RELATIVE=/^[A-Za-z0-9_\-]+(?:\.[A-Za-z0-9_\-]+)*$/;
function splitInlineQuery(url) {
  if(url?.kind==='template'&&url.parts[0]?.kind==='literal'&&typeof url.parts[0].value==='string') {
    const first=url.parts[0].value,i=first.indexOf('?');
    if(i<0)return null;
    const head=first.slice(0,i),qs=first.slice(i+1);
    if(!(head.startsWith('/')&&!head.startsWith('//'))&&!BARE_RELATIVE.test(head))return null;
    if(qs.includes('#'))return null;
    const fields=Object.create(null),rest=url.parts.slice(1);
    const pairs=qs.split('&');
    let pending=null;
    for(let j=0;j<pairs.length;j++) {
      const pair=pairs[j],last=j===pairs.length-1;
      if(!pair){if(!last)return null;continue;}
      const eq=pair.indexOf('=');
      if(eq===-1)return null;
      const k=pair.slice(0,eq),v=pair.slice(eq+1);
      if(!k||k in fields)return null;
      if(last&&v===''&&rest.length===1&&rest[0].kind!=='literal'){pending=k;continue;}
      fields[k]=literal(v);
    }
    if(pending) {fields[pending]=rest[0];return {url:literal(head),query:object(fields)};}
    // Dynamic values anywhere else (mid-string, several) are not provable.
    if(rest.some(p=>p.kind!=='literal'))return null;
    if(rest.length)return splitInlineQuery(literal(first+rest.map(p=>p.value).join('')));
    return {url:literal(head),query:Object.keys(fields).length?object(fields):null};
  }
  if(url?.kind==='literal'&&typeof url.value==='string') {
    const i=url.value.indexOf('?');
    if(i<0)return null;
    const head=url.value.slice(0,i);
    if(!(head.startsWith('/')&&!head.startsWith('//')))return null;
    return splitInlineQuery({kind:'template',parts:[url]});
  }
  return null;
}
function routeTemplate(v) {
  let next=0;
  function part(x){
    if(x?.kind==='literal'&&typeof x.value==='string')return x.value;
    if(['input','response'].includes(x?.kind))return '{arg'+next+++'}';
    if(x?.kind==='transform'&&x.operator==='encodeURIComponent'&&x.value?.kind==='input')return '{arg'+next+++'}';
    if(x?.kind==='template'){const xs=x.parts.map(part);return xs.some(x=>x===null)?null:xs.join('');}
    return null;
  }
  const result=part(v);
  if(result===null)return null;
  // Embedded (static or already-split) query does not change the endpoint
  // identity: validate and report the path portion only. Fragments stay
  // rejected — they never belong on a request URL.
  const q=result.indexOf('?');
  const path=q===-1?result:result.slice(0,q);
  return path.startsWith('/')&&!path.startsWith('//')&&!path.includes('#')&&!path.includes('\\')&&!path.split('/').some(s=>s==='.'||s==='..')?path:null;
}
if(process.argv[1] && import.meta.url===new URL('file://'+process.argv[1]).href) {
  const input=await readJSONStdin();process.stdout.write(JSON.stringify(analyzeFrontend(Array.isArray(input)?input:input.sources,Array.isArray(input)?{}:input.options||{})));
}
