// Source-only form contract recovery.
//
// Recovers the client-side form path that a submit handler actually uses:
//   const formSchema = z.object({...})          // Zod validators
//   useForm({ validate: zodResolver(formSchema), initialValues })
//   <form onSubmit={form.onSubmit(...)}>        // framework submit
//   handleSubmit -> mutation.mutateAsync(...)   // mutation hook
//   mutationFn -> service function -> HTTP call // catalog request
//
// This module never imports or executes application code. It reports only
// evidence-backed facts and leaves native draft/submit binding unresolved.
//
// A second, jQuery/EasyUI path recovers the classic server-rendered pattern:
//   <form id="addForm"> with <input name data-options="required:true,...">
//   handler: $("#addForm").form("validate")
//   $.ajax({url: "XxxServlet?method=AddXxx", data: $("#addForm").serialize()})
//   datagrid({url: "XxxServlet?method=XxxList"}) as the readback surface
import path from 'node:path';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {parse as parseHTML} from '@vue/compiler-dom';
import {stripServerTags} from './dom_bindings.mjs';
import {readJSONStdin} from './input.mjs';
const traverse = traverseModule.default || traverseModule;

const PARSER = {sourceType: 'unambiguous', plugins: ['jsx', 'typescript'], errorRecovery: true};
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
// Markup hosts whose inline <script> blocks carry the form logic. Everything
// else in the file is masked to same-length spaces so parse offsets stay valid.
const INLINE_HOSTS = /\.(?:html?|php|erb|ejs|hbs|twig|jsp|jspf|tag|vue)$/i;
const JSP_HOSTS = /\.(?:jsp|jspf|tag)$/i;
const EASYUI_DATA_WIDGETS = new Set(['datagrid', 'treegrid', 'combobox', 'combotree', 'combogrid', 'tree']);
const WRITE_VERBS = /add|create|save|store|insert|import|upload|update|edit|modif|del|remove|register|submit|set|reset|bind|audit|check|deal|handle|pass|cancel|login/i;
const READ_VERBS = /list|search|query|page|all|find|load|info|view|export|stat|get/i;
const FORM_LIB_PREFIXES = {
  '@mantine/form': 'mantine',
  'react-hook-form': 'react-hook-form',
  'formik': 'formik',
  'antd': 'antd',
};

const lit = node => {
  if (!node) return undefined;
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') return node.value;
  if (node.type === 'NullLiteral') return null;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis.map(q => q.value.cooked).join('');
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument?.type === 'NumericLiteral') return -node.argument.value;
  return undefined;
};
const nameOf = node => node?.type === 'Identifier' ? node.name : node?.type === 'StringLiteral' ? node.value : undefined;
const memberName = node => node?.type === 'MemberExpression' && !node.computed ? nameOf(node.property) : node?.type === 'MemberExpression' ? nameOf(node.property) : undefined;

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (value && typeof value === 'object') walk(value, visit);
  }
}

function evidence(node, mod) {
  return {path: mod.path, offset: node?.start ?? 0, start: node?.loc?.start?.line ?? 1, end: node?.loc?.end?.line ?? 1};
}

function objectProperties(node) {
  if (node?.type !== 'ObjectExpression') return new Map();
  const out = new Map();
  for (const p of node.properties) {
    if (p.type !== 'ObjectProperty' || p.computed) continue;
    const name = nameOf(p.key);
    if (name) out.set(name, p.value);
  }
  return out;
}

function primitiveSchema(value) {
  if (value === null) return {type: 'null'};
  if (typeof value === 'string') return {type: 'string'};
  if (typeof value === 'number') return Number.isInteger(value) ? {type: 'integer'} : {type: 'number'};
  if (typeof value === 'boolean') return {type: 'boolean'};
  if (Array.isArray(value)) return {type: 'array'};
  return {};
}

function parseZodChain(node) {
  const ops = [];
  let cur = node;
  while (cur?.type === 'CallExpression') {
    const callee = cur.callee;
    if (callee?.type === 'MemberExpression') {
      const name = memberName(callee);
      if (!name) break;
      ops.unshift({name, args: cur.arguments || [], node: cur});
      cur = callee.object;
    } else if (callee?.type === 'Identifier') {
      ops.unshift({name: callee.name, args: cur.arguments || [], node: cur});
      break;
    } else break;
  }
  return ops;
}

function regexSource(node, mod) {
  if (!node) return null;
  const raw = mod.code.slice(node.start, node.end);
  if (node.type === 'RegExpLiteral') return {source: node.pattern, flags: node.flags || '', raw};
  if (node.type === 'StringLiteral') return {source: node.value, flags: '', raw};
  if (node.type === 'NewExpression' && nameOf(node.callee) === 'RegExp') {
    const source = lit(node.arguments?.[0]);
    const flags = lit(node.arguments?.[1]) || '';
    return typeof source === 'string' ? {source, flags, raw} : {source: null, flags, raw};
  }
  return {source: null, raw};
}

function zodField(node, mod) {
  const chain = parseZodChain(node);
  const baseIndex = chain.findIndex(x => ['string', 'number', 'boolean', 'bigint', 'date', 'array', 'object', 'enum', 'literal', 'any', 'unknown'].includes(x.name));
  if (baseIndex < 0) return null;
  const base = chain[baseIndex];
  const ops = chain.slice(baseIndex + 1);
  const schema = {};
  const normalization = [];
  let required = true;
  let nonempty = false;
  const defaults = [];
  const type = base.name === 'enum' ? 'string' : base.name === 'bigint' ? 'integer' : base.name;
  schema.type = type;
  if (base.name === 'string' && base.args?.[0] && base.args[0].type === 'StringLiteral') schema.description = base.args[0].value;
  for (const op of ops) {
    const arg0 = op.args?.[0];
    if (op.name === 'trim') normalization.push('trim');
    else if (op.name === 'optional') required = false;
    else if (op.name === 'nullable') { required = false; }
    else if (op.name === 'nullish') required = false;
    else if (op.name === 'min' && (type === 'string' || type === 'array')) schema.minLength = lit(arg0);
    else if (op.name === 'max' && (type === 'string' || type === 'array')) schema.maxLength = lit(arg0);
    else if (op.name === 'length' && (type === 'string' || type === 'array')) { schema.minLength = lit(arg0); schema.maxLength = lit(arg0); }
    else if (op.name === 'nonempty') { schema.minLength = 1; nonempty = true; }
    else if (op.name === 'min' && (type === 'number' || type === 'integer')) schema.minimum = lit(arg0);
    else if (op.name === 'max' && (type === 'number' || type === 'integer')) schema.maximum = lit(arg0);
    else if (op.name === 'positive') schema.exclusiveMinimum = 0;
    else if (op.name === 'nonnegative') schema.minimum = 0;
    else if (op.name === 'email') schema.format = 'email';
    else if (op.name === 'url') schema.format = 'uri';
    else if (op.name === 'uuid') schema.format = 'uuid';
    else if (op.name === 'regex') {
      const rx = regexSource(arg0, mod);
      if (rx.source) schema.pattern = rx.source;
    } else if (op.name === 'default') {
      defaults.push({value: lit(arg0), node: op.node});
      required = false;
    }
  }
  if (typeof schema.minLength === 'number' && schema.minLength > 0) nonempty = true;
  return {schema, normalization, required, nonempty, defaults, evidence: evidence(node, mod)};
}

function formSchemaFields(schemaVar, mod, diagnostics) {
  let decl = null;
  walk(mod.ast, node => {
    if (decl) return;
    if (node.type === 'VariableDeclarator' && nameOf(node.id) === schemaVar && node.init) decl = node;
  });
  if (!decl) { diagnostics.push({code: 'form_schema_not_found', path: mod.path, name: schemaVar}); return null; }
  const init = decl.init;
  const fields = new Map();
  // z.object({...}) or z.object({...}).optional()
  let objectNode = init;
  let cur = init;
  while (cur?.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
    const called = memberName(cur.callee);
    if (called === 'object') { objectNode = cur.arguments?.[0]; break; }
    cur = cur.callee.object;
  }
  if (objectNode?.type !== 'ObjectExpression') { diagnostics.push({code: 'form_schema_not_zod_object', path: mod.path, name: schemaVar}); return null; }
  for (const property of objectNode.properties) {
    if (property.type !== 'ObjectProperty' || property.computed) continue;
    const field = nameOf(property.key);
    if (!field) continue;
    const parsed = zodField(property.value, mod);
    if (parsed) fields.set(field, parsed);
    else diagnostics.push({code: 'unsupported_zod_field', path: mod.path, field});
  }
  return {fields, evidence: evidence(decl, mod), object_evidence: evidence(objectNode, mod)};
}

function useFormContract(functionNode, mod, diagnostics) {
  let formCall = null;
  walk(functionNode, node => {
    if (formCall) return;
    if (node.type === 'CallExpression' && nameOf(node.callee) === 'useForm') formCall = node;
  });
  if (!formCall) return null;
  const props = objectProperties(formCall.arguments?.[0]);
  const validate = props.get('validate');
  let resolver = null, schemaVar = null;
  if (validate?.type === 'CallExpression') {
    resolver = nameOf(validate.callee) || memberName(validate.callee) || null;
    schemaVar = nameOf(validate.arguments?.[0]);
  }
  const initialValues = new Map();
  const initialNode = props.get('initialValues');
  if (initialNode?.type === 'ObjectExpression') {
    for (const [key, value] of objectProperties(initialNode)) initialValues.set(key, lit(value));
  }
  return {formCall, resolver, schemaVar, initialValues, initialEvidence: evidence(formCall, mod)};
}

function localFunctions(functionNode, mod) {
  const out = new Map();
  walk(functionNode, node => {
    if (node === functionNode) return; // exclude the component itself
    if (node.type === 'FunctionDeclaration' && node.id?.name) out.set(node.id.name, node);
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && (node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression')) out.set(node.id.name, node.init);
  });
  return out;
}

function callsIn(node) {
  const out = [];
  walk(node, n => { if (n.type === 'CallExpression') out.push(n); });
  return out;
}

function mutationInfo(functionNode, componentBody, mod) {
  const calls = callsIn(componentBody || functionNode);
  const mutationCall = calls.find(c => ['mutateAsync', 'mutate'].includes(memberName(c.callee)));
  if (!mutationCall) return null;
  const receiver = mutationCall.callee.object;
  const receiverName = nameOf(receiver);
  let hookName = null;
  if (receiverName) {
    const functions = localFunctions(componentBody, mod);
    walk(componentBody, node => {
      if (node.type === 'VariableDeclarator' && nameOf(node.id) === receiverName && node.init?.type === 'CallExpression') {
        hookName = nameOf(node.init.callee) || memberName(node.init.callee);
      }
    });
  }
  // Payload field names (object literal, or a local object variable).
  let payloadFields = [];
  const arg = mutationCall.arguments?.[0];
  if (arg?.type === 'ObjectExpression') payloadFields = [...objectProperties(arg).keys()];
  else if (arg?.type === 'Identifier') {
    walk(componentBody, node => {
      if (node.type === 'VariableDeclarator' && nameOf(node.id) === nameOf(arg) && node.init?.type === 'ObjectExpression') {
        payloadFields = [...objectProperties(node.init).keys()];
      }
    });
  }
  let handler = null;
  for (const [name, node] of localFunctions(componentBody, mod)) {
    if (callsIn(node).includes(mutationCall)) { handler = name; break; }
  }
  return {call: mutationCall, evidence: evidence(mutationCall, mod), receiver: receiverName, hook: hookName, payload_fields: payloadFields, handler};
}

function derivationInfo(componentBody, mod) {
  const out = [];
  const variables = new Map();
  walk(componentBody, node => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) variables.set(node.id.name, node.init);
  });
  for (const call of callsIn(componentBody)) {
    if (memberName(call.callee) !== 'setFieldValue') continue;
    const field = lit(call.arguments?.[0]);
    let value = call.arguments?.[1];
    // The common pattern is `const slug = computeSlug(name); form.setFieldValue("slug", slug)`.
    for (let depth = 0; value?.type === 'Identifier' && variables.has(value.name) && depth < 4; depth += 1) {
      value = variables.get(value.name);
    }
    if (!field || value?.type !== 'CallExpression') continue;
    const fn = nameOf(value.callee) || memberName(value.callee);
    if (!fn) continue;
    const inputs = (value.arguments || []).map(arg => nameOf(arg) || memberName(arg)).filter(Boolean);
    out.push({field, function_ref: fn, inputs, evidence: evidence(call, mod), call_evidence: evidence(value, mod)});
  }
  return out;
}

function jsxControls(componentBody, mod) {
  const controls = [];
  walk(componentBody, node => {
    if (node.type !== 'JSXOpeningElement' || node.name?.type !== 'JSXIdentifier') return;
    const attrs = new Map();
    for (const attr of node.attributes || []) {
      if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue;
      if (attr.value?.type === 'StringLiteral') attrs.set(attr.name.name, attr.value.value);
      else if (attr.value?.type === 'JSXExpressionContainer') {
        const expr = attr.value.expression;
        if (expr.type === 'StringLiteral') attrs.set(attr.name.name, expr.value);
        else attrs.set(attr.name.name, true);
      } else attrs.set(attr.name.name, true);
    }
    const id = attrs.get('id');
    if (typeof id !== 'string') return;
    controls.push({field: id, element: node.name.name, evidence: evidence(node, mod), required_attribute: !!attrs.get('withAsterisk'), label_present: attrs.has('label')});
  });
  return controls;
}

function resolveModuleImport(fromPath, source, modulePaths) {
  const candidates = [];
  if (source.startsWith('@/')) {
    const suffix = '/src/' + source.slice(2);
    for (const p of modulePaths) if (p.endsWith(suffix) || p.endsWith(suffix + '.ts') || p.endsWith(suffix + '.tsx') || p.endsWith(suffix + '/index.ts') || p.endsWith(suffix + '/index.tsx')) candidates.push(p);
  } else if (source.startsWith('.')) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath || ''), source));
    for (const p of modulePaths) if (p === base || p === base + '.ts' || p === base + '.tsx' || p === base + '.js' || p === base + '.jsx' || p === base + '/index.ts' || p === base + '/index.tsx') candidates.push(p);
  }
  return candidates[0] || null;
}

// module-level mutable used only by resolveModuleImport; set per module before resolving.
let sourceFile = null;
let modulePaths = [];

// ---------------------------------------------------------------------------
// jQuery / EasyUI form recovery
// ---------------------------------------------------------------------------

// Mask everything outside <script> blocks to same-length spaces (newlines
// kept) so Babel offsets still point into the original file, and mask server
// template holes (<% %>, <?php ?>) plus JSTL-style taglibs (<c:if ...>) inside
// the scripts the same way.
const maskAll = (text, patterns) => {
  let out = text;
  for (const re of patterns) out = out.replace(re, m => ' '.repeat(m.length));
  return out;
};
const JSTL_TAGS = [/<\/?[A-Za-z][\w.-]*:[^<>]*>/g];

function prepareCode(source) {
  if (!INLINE_HOSTS.test(source.path)) return source.text;
  const chars = source.text.split('').map(c => (c === '\n' ? '\n' : ' '));
  const host = stripServerTags(source.text);
  for (const m of host.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    const start = m.index + m[0].indexOf('>') + 1;
    const script = maskAll(stripServerTags(m[2]), JSTL_TAGS);
    for (let i = 0; i < script.length && start + i < chars.length; i++) chars[start + i] = script[i];
  }
  return chars.join('');
}

// Static-DOM form scan (forms + controls + EasyUI validation attributes).
function scanFormDOM(sources) {
  const byFile = new Map();
  for (const file of sources) {
    if (!INLINE_HOSTS.test(file.path)) continue;
    const html = JSP_HOSTS.test(file.path) ? file.text : stripServerTags(file.text);
    let tree;
    try { tree = parseHTML(html); } catch { continue; }
    const forms = [], labels = new Set();
    const visit = (n, form) => {
      if (n.type === 1) {
        const attrs = Object.fromEntries(n.props.filter(p => p.type === 6).map(p => [p.name, p.value?.content ?? '']));
        const ev = {path: file.path, start: n.loc.start.line, end: n.loc.end.line};
        if (n.tag === 'label' && attrs.for) labels.add(attrs.for);
        if (n.tag === 'form') {
          const fresh = {selector: attrs.id ? '#' + attrs.id : null, method: (attrs.method || 'GET').toUpperCase(),
            action: attrs.action || null, controls: [], evidence: ev};
          forms.push(fresh);
          for (const child of n.children || []) visit(child, fresh);
          return;
        }
        if (form && ['input', 'select', 'textarea'].includes(n.tag) && attrs.name && typeof attrs.name === 'string' && attrs.name.trim()) {
          form.controls.push({name: attrs.name, tag: n.tag, type: attrs.type || '', id: attrs.id || null,
            required: 'required' in attrs, value: attrs.value ?? null, class: attrs.class || '',
            dataOptions: attrs['data-options'] || '', evidence: ev});
        }
      }
      for (const child of n.children || []) visit(child, form);
    };
    visit(tree, null);
    byFile.set(file.path, {forms, labels});
  }
  return byFile;
}

// URL literal with string-concat tolerance: dynamic tail segments are cut off
// and a dangling `&t=` style query fragment left by the cut is trimmed.
function urlLiteral(node) {
  if (!node) return null;
  const direct = lit(node);
  if (typeof direct === 'string') return direct;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const parts = [];
    const flatten = n => {
      if (n?.type === 'BinaryExpression' && n.operator === '+') { flatten(n.left); flatten(n.right); }
      else parts.push(typeof lit(n) === 'string' ? lit(n) : '\x00');
    };
    flatten(node);
    const joined = parts.join('');
    const cut = joined.indexOf('\x00');
    const url = cut < 0 ? joined : joined.slice(0, cut);
    return url.replace(/[?&][A-Za-z_]\w*$/, '');
  }
  return null;
}

// 'XxxServlet?method=AddXxx&t=123' -> {path: '/XxxServlet', query: {method: 'AddXxx'}}
function splitURL(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const rest = url.trim().replace(/^[a-z]+:\/\/[^/]+/i, '');
  const q = rest.indexOf('?');
  const rawPath = (q >= 0 ? rest.slice(0, q) : rest) || '/';
  const path = rawPath.startsWith('/') ? rawPath : '/' + rawPath;
  if (!/^\/[\w./-]*$/.test(path)) return null;
  const query = {};
  if (q >= 0) for (const [key, value] of new URLSearchParams(rest.slice(q + 1))) query[key] = value;
  delete query.t; delete query._;  // cache busters
  return {path, query};
}

function easyuiField(control) {
  const classes = (control.class || '').split(/\s+/);
  const widget = (classes.find(name => /^easyui-/.test(name)) || '').slice(7) || null;
  const opts = control.dataOptions || '';
  const schema = {};
  let required = !!control.required;
  if (/\brequired\s*:\s*true\b/.test(opts)) required = true;
  const type = (control.type || '').toLowerCase();
  if (widget === 'numberbox' || type === 'number') schema.type = 'number';
  else if (type === 'checkbox') schema.type = 'boolean';
  else schema.type = 'string';
  if (widget === 'datebox' || type === 'date') schema.format = 'date';
  if (widget === 'datetimebox') schema.format = 'date-time';
  if (type === 'email') schema.format = 'email';
  if (type === 'url') schema.format = 'uri';
  const vt = opts.match(/validType\s*:\s*(?:'([^']+)'|"([^"]+)")/);
  const validType = vt ? (vt[1] ?? vt[2]) : null;
  if (validType) {
    const len = validType.match(/^length\[(\d+)\s*,\s*(\d+)\]$/i);
    if (validType === 'email') schema.format = 'email';
    else if (validType === 'url') schema.format = 'uri';
    else if (len) { schema.minLength = Number(len[1]); schema.maxLength = Number(len[2]); }
    else schema['x-easyui-validType'] = validType;
  }
  return {schema, required, element: widget ? 'easyui-' + widget : control.tag};
}

const isDollarCall = node => node?.callee?.type === 'Identifier' && (node.callee.name === '$' || node.callee.name === 'jQuery');
const handlerName = fn => fn?.type === 'FunctionDeclaration' && fn.id?.name ? fn.id.name
  : fn?.type === 'ObjectMethod' ? nameOf(fn.key) : null;

function jqueryContracts(sources, modules, diagnostics, dom) {
  const contracts = [];
  const fnKinds = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod']);
  for (const mod of modules.values()) {
    if (!INLINE_HOSTS.test(mod.path)) continue;
    // Map every call to its innermost enclosing function; collect markers/requests.
    const enclosing = new Map();
    const visit = (node, fn) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const item of node) visit(item, fn); return; }
      let current = fn;
      if (typeof node.type === 'string' && fnKinds.has(node.type)) current = node;
      if (node.type === 'CallExpression') enclosing.set(node, current);
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments') continue;
        const value = node[key];
        if (value && typeof value === 'object') visit(value, current);
      }
    };
    visit(mod.ast, null);
    const markers = [], requests = [];
    for (const [call, fn] of enclosing) {
      const callee = call.callee;
      if (!callee) continue;
      if (callee.type === 'MemberExpression') {
        const prop = memberName(callee);
        const object = callee.object;
        if (prop && object?.type === 'CallExpression' && isDollarCall(object)) {
          const selector = lit(object.arguments?.[0]);
          if (typeof selector === 'string') {
            if (prop === 'form') {
              const action = lit(call.arguments?.[0]);
              if (typeof action === 'string') {
                const options = action === 'submit' ? call.arguments?.[1] : null;
                markers.push({selector, kind: action, fn, node: call,
                  url: options ? urlLiteral(objectProperties(options).get('url')) : null});
              }
            } else if (prop === 'submit') {
              // $(sel).submit() triggers the native form submission; the URL
              // lives in the form's action attribute.
              markers.push({selector, kind: 'submit', fn, node: call, url: null, nativeSubmit: true});
            } else if (prop === 'serialize') {
              markers.push({selector, kind: 'serialize', fn, node: call});
            } else if (prop === 'ajaxSubmit') {
              const options = call.arguments?.[0];
              markers.push({selector, kind: 'submit', fn, node: call,
                url: options ? urlLiteral(objectProperties(options).get('url')) : null});
            }
          }
        }
        if (prop && object?.type === 'Identifier' && (object.name === '$' || object.name === 'jQuery')) {
          if (prop === 'ajax') {
            const options = objectProperties(call.arguments?.[0]);
            const split = splitURL(urlLiteral(options.get('url')));
            if (split) {
              const method = String(lit(options.get('type')) || lit(options.get('method')) || 'GET').toUpperCase();
              requests.push({kind: 'ajax', ...split, method, fn, node: call, optionsNode: call.arguments?.[0]});
            }
          } else if (['post', 'get', 'getJSON'].includes(prop)) {
            const split = splitURL(urlLiteral(call.arguments?.[0]));
            if (split) requests.push({kind: prop, ...split, method: prop === 'post' ? 'POST' : 'GET', fn, node: call, optionsNode: call.arguments?.[1]});
          }
        }
        if (prop && EASYUI_DATA_WIDGETS.has(prop) && object?.type === 'CallExpression' && call.arguments?.[0]?.type === 'ObjectExpression') {
          const options = objectProperties(call.arguments[0]);
          const split = splitURL(urlLiteral(options.get('url')));
          if (split) {
            const method = String(lit(options.get('method')) || 'POST').toUpperCase();
            requests.push({kind: 'widget', ...split, method, fn, node: call, optionsNode: call.arguments[0]});
          }
        }
      } else if (callee.type === 'Identifier' && callee.name === 'fetch') {
        const split = splitURL(urlLiteral(call.arguments?.[0]));
        if (split) {
          const init = objectProperties(call.arguments?.[1]);
          const method = String(lit(init.get('method')) || 'GET').toUpperCase();
          requests.push({kind: 'fetch', ...split, method, fn, node: call, optionsNode: call.arguments?.[1]});
        }
      }
    }
    if (!markers.length) continue;
    for (const request of requests) {
      request.serializeSelectors = new Set();
      walk(request.optionsNode, n => {
        if (n.type === 'CallExpression' && memberName(n.callee) === 'serialize' && isDollarCall(n.callee?.object)) {
          const selector = lit(n.callee.object.arguments?.[0]);
          if (typeof selector === 'string') request.serializeSelectors.add(selector);
        }
      });
    }
    const writeRequests = requests.filter(r => r.kind !== 'widget');
    const readbackPool = requests.filter(r => READ_VERBS.test(Object.values(r.query).join(' ')));
    const fileDOM = dom.get(mod.path) || {forms: [], labels: new Set()};
    const failedSelectors = [], succeededSelectors = new Set();
    for (const marker of markers) {
      if (marker.kind === 'serialize') continue;  // pairs indirectly via request.serializeSelectors
      const domForm = fileDOM.forms.find(f => f.selector === marker.selector) || null;
      let request = null, note = null;
      let submitURL = marker.url;
      if (!submitURL && marker.nativeSubmit) submitURL = domForm?.action || null;
      if (submitURL) {
        const split = splitURL(submitURL);
        if (split) {
          const method = marker.nativeSubmit ? (domForm?.method || 'POST') : 'POST';
          request = {kind: 'form-submit', ...split, method, node: marker.node, serializeSelectors: new Set([marker.selector])};
        }
      }
      if (!request) {
        const same = writeRequests.filter(r => r.fn === marker.fn);
        const strong = same.filter(r => r.serializeSelectors.has(marker.selector));
        if (strong.length) request = strong[0];
        else if (same.length === 1) request = same[0];
        else if (same.length > 1) {
          const word = (marker.selector.match(/#(?:new)?(add|edit|update|create|import|upload|reset|pass)[\w-]*/i) || [])[1];
          const verbs = r => Object.values(r.query).join(' ').toLowerCase();
          const hinted = same.filter(r => {
            if (!word) return WRITE_VERBS.test(verbs(r));
            if (word === 'add' || word === 'create') return /add|create|save|import|upload|insert/.test(verbs(r));
            if (word === 'edit' || word === 'update') return /edit|update|modif|save/.test(verbs(r));
            return verbs(r).includes(word.toLowerCase());
          });
          if (hinted.length === 1) request = hinted[0];
          else if (hinted.length > 1) { request = hinted[0]; note = 'submit request chosen among several write-looking calls in the same handler'; }
        }
        if (!request) {
          const viaSerialize = writeRequests.filter(r => r.serializeSelectors.has(marker.selector));
          if (viaSerialize.length === 1) request = viaSerialize[0];
        }
      }
      if (!request) { failedSelectors.push(marker.selector); continue; }
      const controls = domForm?.controls || [];
      const fields = {}, controlRows = [], initial = {};
      let initialEvidence = null;
      for (const control of controls) {
        const info = easyuiField(control);
        fields[control.name] = {schema: info.schema, required: info.required, nonempty: info.required,
          normalization: [], evidence: control.evidence};
        controlRows.push({field: control.name, element: info.element, selector: control.id ? '#' + control.id : null,
          required_attribute: info.required, label_present: fileDOM.labels.has(control.id)});
        if (typeof control.value === 'string' && control.value) {
          initial[control.name] = control.value;
          initialEvidence = initialEvidence || control.evidence;
        }
      }
      const readbacks = readbackPool
        .filter(r => r !== request)
        .sort((a, b) => (b.path === request.path) - (a.path === request.path))
        .slice(0, 3)
        .map(r => ({service_function: null, path: r.path, query: r.query, method: r.method, evidence: evidence(r.node, mod)}));
      contracts.push({
        component: {name: marker.selector, path: mod.path, evidence: evidence(marker.node, mod)},
        form_library: 'jquery',
        schema_var: null,
        resolver: null,
        schema_evidence: null,
        fields,
        required: Object.keys(fields).filter(name => fields[name].required !== false),
        initial_values: initial,
        initial_evidence: initialEvidence,
        controls: controlRows,
        submit: {
          handler: handlerName(marker.fn),
          mutation_variable: null,
          payload_fields: Object.keys(fields),
          mutation_hook: null,
          request: {path: request.path, method: request.method, query: request.query, evidence: evidence(request.node, mod)},
          service_function: null,
          service_evidence: null,
          readback_candidates: readbacks,
          evidence: evidence(marker.node, mod),
        },
        derivations: [],
        unresolved: [
          ...(domForm ? [] : ['form markup not found in static DOM; field set is unknown']),
          ...(note ? [note] : []),
          'field schemas are inferred from static HTML and EasyUI attributes, not from runtime validation',
        ],
      });
      succeededSelectors.add(marker.selector);
    }
    // A validate/submit marker that found no request only counts as unresolved
    // when no other marker for the same form selector produced a contract.
    for (const selector of failedSelectors) {
      if (!succeededSelectors.has(selector)) diagnostics.push({code: 'form_submit_not_resolved', path: mod.path, selector});
    }
  }
  return contracts;
}

export function analyzeForms(sources) {
  const modules = new Map();
  const diagnostics = [];
  sourceFile = null; modulePaths = sources.map(s => s.path);
  for (const source of sources) {
    try {
      const code = prepareCode(source);
      const ast = parse(code, PARSER);
      modules.set(source.path, {path: source.path, code, ast, imports: new Map()});
    } catch (error) {
      diagnostics.push({code: 'parse_error', path: source.path, message: String(error.message).slice(0, 300)});
    }
  }
  // Collect imports/exports/functions once.
  for (const mod of modules.values()) {
    walk(mod.ast, node => {
      if (node.type === 'ImportDeclaration') {
        for (const spec of node.specifiers) {
          if (spec.local?.name) mod.imports.set(spec.local.name, {source: node.source.value, imported: spec.imported?.name || spec.local.name});
        }
      }
    });
  }
  const functionIndex = new Map();  // name -> [{mod, node}]
  for (const mod of modules.values()) {
    walk(mod.ast, node => {
      let name = null, fnNode = null;
      if (node.type === 'FunctionDeclaration' && node.id?.name) { name = node.id.name; fnNode = node; }
      if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && (node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression')) { name = node.id.name; fnNode = node.init; }
      if (name && fnNode) {
        if (!functionIndex.has(name)) functionIndex.set(name, []);
        functionIndex.get(name).push({mod, node: fnNode});
      }
    });
  }
  const callsByFunction = new Map(); // function node -> request info
  for (const entries of functionIndex.values()) {
    for (const entry of entries) {
      const requests = [];
      for (const call of callsIn(entry.node)) {
        const method = memberName(call.callee);
        if (!HTTP_METHODS.has(method)) continue;
        const url = lit(call.arguments?.[0]);
        if (typeof url !== 'string' || !url.startsWith('/')) continue;
        requests.push({method: method.toUpperCase(), path: url, evidence: evidence(call, entry.mod)});
      }
      callsByFunction.set(entry.node, requests);
    }
  }
  function resolveFunction(name, fromMod) {
    if (!name) return null;
    const importInfo = fromMod?.imports.get(name);
    if (importInfo) {
      const resolved = resolveModuleImport(fromMod?.path, importInfo.source, modulePaths);
      const candidates = functionIndex.get(name) || [];
      const hit = resolved ? candidates.find(c => c.mod.path === resolved) : null;
      if (hit) return hit;
    }
    const candidates = functionIndex.get(name) || [];
    return candidates[0] || null;
  }
  function requestForFunction(node) {
    return (callsByFunction.get(node) || []).concat([]);
  }
  const contracts = [];
  for (const mod of modules.values()) {
    // Only component-like functions that call useForm.
    for (const [fnName, entries] of functionIndex) {
      for (const entry of entries) {
        if (entry.mod.path !== mod.path) continue;
        const form = useFormContract(entry.node, mod, diagnostics);
        if (!form) continue;
        if (!form.schemaVar) { diagnostics.push({code: 'form_validator_not_resolved', path: mod.path, component: fnName, resolver: form.resolver}); continue; }
        const schema = formSchemaFields(form.schemaVar, mod, diagnostics);
        if (!schema) continue;
        const mutation = mutationInfo(entry.node, entry.node, mod);
        if (!mutation) { diagnostics.push({code: 'form_submit_mutation_not_resolved', path: mod.path, component: fnName}); continue; }
        const hook = resolveFunction(mutation.hook, mod);
        let service = null, request = null, readbacks = [];
        if (hook) {
          const mutationFnCalls = callsIn(hook.node).filter(c => nameOf(c.callee) && resolveFunction(nameOf(c.callee), hook.mod));
          for (const call of mutationFnCalls) {
            const fn = resolveFunction(nameOf(call.callee), hook.mod);
            const reqs = requestForFunction(fn.node);
            if (reqs.length) { service = fn; request = reqs[0]; break; }
          }
        }
        if (service && request) {
          const serviceReqs = callsIn(service.node).length ? requestForFunction(service.node) : [];
          for (const fnName2 of functionIndex.keys()) {
            const fnEntries = functionIndex.get(fnName2) || [];
            for (const fnEntry of fnEntries) {
              if (fnEntry.mod.path !== service.mod.path) continue;
              const reqs = requestForFunction(fnEntry.node);
              for (const req of reqs) {
                if (!req.path.endsWith('/info')) continue;
                const base = request.path.replace(/\/[^/]*$/, '');
                if (!req.path.startsWith(base)) continue;
                readbacks.push({service_function: fnName2, path: req.path, method: req.method, evidence: req.evidence});
              }
            }
          }
        }
        const derivation = derivationInfo(entry.node, mod);
        for (const item of derivation) {
          const fnEntry = resolveFunction(item.function_ref, mod);
          item.resolution = fnEntry ? 'known' : 'unknown';
          if (fnEntry) item.function_evidence = evidence(fnEntry.node, fnEntry.mod);
        }
        const fields = {};
        for (const [name, parsed] of schema.fields) {
          fields[name] = {
            schema: parsed.schema,
            required: parsed.required,
            nonempty: parsed.nonempty,
            normalization: parsed.normalization,
            evidence: parsed.evidence,
          };
        }
        const present = Object.keys(fields);
        const contract = {
          component: {name: fnName, path: mod.path, evidence: evidence(entry.node, mod)},
          form_library: (() => {
            for (const info of mod.imports.values()) {
              for (const [prefix, name] of Object.entries(FORM_LIB_PREFIXES)) if (info.source === prefix) return name;
            }
            return null;
          })(),
          schema_var: form.schemaVar,
          resolver: form.resolver,
          schema_evidence: schema.evidence,
          fields,
          required: present.filter(name => fields[name].required !== false),
          initial_values: Object.fromEntries(form.initialValues),
          initial_evidence: form.initialEvidence,
          controls: jsxControls(entry.node, mod),
          submit: {
            handler: mutation.handler || null,
            mutation_variable: mutation.receiver || null,
            payload_fields: mutation.payload_fields,
            mutation_hook: mutation.hook,
            request: request ? {path: request.path, method: request.method, evidence: request.evidence} : null,
            service_function: service?.node?.id?.name || null,
            service_evidence: service ? evidence(service.node, service.mod) : null,
            readback_candidates: readbacks,
            evidence: mutation.evidence,
          },
          derivations: derivation,
          unresolved: [
            ...(request ? [] : ['submit request path not resolved']),
            ...(hook ? [] : ['mutation hook not resolved']),
          ],
        };
        contracts.push(contract);
      }
    }
  }
  // jQuery/EasyUI path: server-rendered markup hosts with inline scripts.
  contracts.push(...jqueryContracts(sources, modules, diagnostics, scanFormDOM(sources)));
  // Stable order and de-duplicate by component+request path.
  contracts.sort((a, b) => a.component.path.localeCompare(b.component.path));
  const seen = new Set();
  const unique = contracts.filter(contract => {
    const request = contract.submit?.request || {};
    const key = [contract.component.path, contract.component.name, request.path,
      JSON.stringify(request.query || {})].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {schema: 'fcompiler.form-contracts/1', contracts: unique, diagnostics};
}

const input = await readJSONStdin();
const report = analyzeForms(Array.isArray(input) ? input : input.sources || []);
process.stdout.write(JSON.stringify(report));
