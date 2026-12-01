// Resolve declared DOM bindings immediately before one HTTP request. Never expose
// CSRF values as model arguments, mutate controls, click buttons, or follow links.
function prepareDomRequest(request, api, origin) {
  const secrets = new Set();
  const protectedField = name => name === '_method' || name === '_token' || /csrf|xsrf|authenticity_token/i.test(name);
  const remember = value => { if (typeof value === 'string' && value) {secrets.add(value);secrets.add(encodeURIComponent(value));secrets.add(encodeURIComponent(value).replace(/%20/g,'+'));} };
  function one(selector) {
    const nodes = document.querySelectorAll(selector);
    if (nodes.length !== 1) throw new Error('DOM binding requires exactly one element: ' + selector);
    return nodes[0];
  }
  function read(recipe, allowAbsent=false) {
    if(recipe.script_text) {
      // Server-side holes (JSP EL/scriptlet expressions) are substituted before the
      // page ships. The surrounding script text survives rendering verbatim, so the
      // value between these anchors is the wire-exact runtime value.
      const {prefix,suffix}=recipe.script_text;
      const found=[];
      for(const node of document.querySelectorAll('script:not([src])')) {
        const text=node.textContent;
        let i=text.indexOf(prefix);
        while(i!==-1) {
          const j=text.indexOf(suffix,i+prefix.length);
          if(j===-1)break;
          found.push(text.slice(i+prefix.length,j));
          i=text.indexOf(prefix,j+suffix.length);
        }
      }
      if(found.length!==1)throw new Error('Server-rendered value requires exactly one script anchor match');
      const value=found[0];
      if(value.length>10000)throw new Error('Server-rendered value exceeds size limit');
      if(/[\r\n]/.test(value))throw new Error('Server-rendered value must be a single-line scalar');
      return value;
    }
    if(recipe.script_json) {
      const {prefix,suffix}=recipe.script_json;
      const scripts=[...document.querySelectorAll('script:not([src])')].map(n=>n.textContent).filter(s=>s.startsWith(prefix)&&s.endsWith(suffix));
      if(scripts.length!==1)throw new Error('Injected JSON requires exactly one matching inline script');
      const raw=scripts[0].slice(prefix.length,-suffix.length);
      if(raw.length>2000000)throw new Error('Injected JSON exceeds size limit');
      let value;
      try {value=JSON.parse(raw);} catch {throw new Error('Injected configuration is not valid JSON');}
      for(const key of recipe.path) {
        if(['__proto__','prototype','constructor'].includes(key)||!value||typeof value!=='object'||!Object.hasOwn(value,key))throw new Error('Injected JSON field unavailable');
        value=value[key];
      }
      if(recipe.path.some(protectedField))remember(value);
      if(recipe.falsy_absent&&!value)value=undefined;
      if(value===undefined&&!allowAbsent)throw new Error('Injected JSON value is absent');
      return value;
    }
    const node = one(recipe.selector);
    let value;
    if (recipe.data_key !== undefined) {
      const jq=window[recipe.jquery_global || 'jQuery'];
      if(typeof jq!=='function'||!jq.fn?.jquery)throw new Error('The source jQuery data cache is not accessible');
      value=jq(node).data(recipe.data_key);
    } else value = recipe.property === 'value' ? node.value : node.getAttribute(recipe.attribute);
    if (value === undefined || value === null && recipe.data_key === undefined) throw new Error('DOM binding value is unavailable: ' + recipe.selector);
    if(/csrf|xsrf|authenticity_token/i.test(recipe.selector))remember(value);
    return value;
  }
  for (const binding of request.dom_bindings || []) {
    const path = binding.path;
    if (!['body','query','headers'].includes(path[0]) || path.some(k => ['__proto__','constructor','prototype'].includes(k))) throw new Error('Invalid DOM binding destination');
    let target = request;
    for (const key of path.slice(0,-1)) { if (target[key] === undefined || target[key] === null) throw new Error('DOM binding destination disappeared'); target = target[key]; }
    const value = read(binding.recipe);
    target[path[path.length-1]] = value;
    if (protectedField(String(path[path.length-1]))) remember(value);
  }
  let raw = request.path;
  function urlParts(parts) {
    return parts.map(part=>{
      if(Object.hasOwn(part,'literal'))return part.literal;
      if(part.conditional) {
        const choice=part.conditional;
        return urlParts(read(choice.test,true)?choice.consequent:choice.alternate);
      }
      const value=read(part.dom);
      if(!['string','number','boolean'].includes(typeof value))throw new Error('URL runtime values must be scalar');
      return String(value);
    }).join('');
  }
  if(request.path_binding)raw=urlParts(request.path_binding.parts);
  const url = new URL(raw, request.path_binding ? document.baseURI : origin);
  if (!['http:','https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password || url.hash || !url.pathname.startsWith(api.prefix)) throw new Error('Request outside capability origin/prefix');
  const baseAction = url.href;
  function jqueryParam(value) {
    if (typeof value === 'string') return value;
    const pairs=[];
    const add=(name,value)=>{if(pairs.length>=5000)throw new Error('Form/query pair limit exceeded');pairs.push(encodeURIComponent(name)+'='+encodeURIComponent(value==null?'':String(value)));};
    const build=(prefix,value,depth=0)=>{
      if(depth>12)throw new Error('Form/query nesting limit exceeded');
      if(Array.isArray(value))value.forEach((v,i)=>/\[\]$/.test(prefix)?add(prefix,v):build(prefix+'['+(v!==null&&typeof v==='object'?i:'')+']',v,depth+1));
      else if(value!==null&&typeof value==='object')Object.entries(value).forEach(([k,v])=>build(prefix+'['+k+']',v,depth+1));
      else add(prefix,value);
    };
    if(Array.isArray(value)) {
      if(!value.every(v=>v&&typeof v.name==='string'&&Object.hasOwn(v,'value')))throw new Error('Root form array requires name/value pairs');
      value.forEach(v=>add(v.name,v.value));
    } else if(value&&typeof value==='object')Object.entries(value).forEach(([k,v])=>build(k,v));
    else if(value!=null)throw new Error('Unsupported form/query data');
    return pairs.join('&');
  }
  const appendQuery=encoded=>{if(encoded)url.search+=(url.search?'&':'?')+encoded;};
  if (request.query_encoding === 'scalar' && Object.values(request.query || {}).some(v => v && typeof v === 'object')) throw new Error('Query values must be pre-serialized scalars');
  if(request.query_encoding==='jquery')appendQuery(jqueryParam(request.query));
  else for (const [key, value] of Object.entries(request.query || {})) {
    for (const item of Array.isArray(value) ? value : [value]) if (item !== null) url.searchParams.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item));
  }
  const headers = {'Accept':'application/json','X-Requested-With':'XMLHttpRequest',...(request.headers || {})};
  for (const [key, value] of Object.entries(headers)) {
    if (!['string','number','boolean'].includes(typeof value) || /[\r\n]/.test(String(value))) throw new Error('Invalid resolved header value');
    headers[key] = String(value);
  }
  const csrf = request.csrf || api.csrf;
  if (csrf && (csrf.all_methods || request.method !== 'GET')) {
    let value;
    if (csrf.selector || csrf.script_text) value = read(csrf);
    else if (csrf.global) value = globalThis[csrf.global];
    else if (csrf.cookie) {
      const entry = document.cookie.split('; ').find(c => c.startsWith(csrf.cookie + '='));
      value = entry && decodeURIComponent(entry.slice(csrf.cookie.length + 1));
    }
    if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) throw new Error('Application CSRF token unavailable');
    for (const key of Object.keys(headers)) if (key.toLowerCase() === csrf.header.toLowerCase()) delete headers[key];
    headers[csrf.header] = value; remember(value);
  }
  if (api.csrf_form && !['GET', 'HEAD'].includes(String(request.method).toUpperCase())
      && request.encoding === 'jquery_form' && Object.hasOwn(request, 'body')) {
    const field = api.csrf_form.field;
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('CSRF form binding requires an object body');
    if (body[field] === undefined) {
      const value = read(api.csrf_form);
      if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) throw new Error('Application CSRF token unavailable');
      body[field] = value;
    }
  }
  let formBody;
  if (request.form) {
    const spec = request.form;
    let forms = [...document.querySelectorAll(spec.selector)].filter(n => n.tagName === 'FORM');
    if (spec.expected_action) forms = forms.filter(f => new URL(f.action,document.baseURI).href === baseAction);
    if (forms.length !== 1) throw new Error('Form binding requires exactly one matching form');
    const form = forms[0];
    if (spec.require_visible && (!form.getClientRects().length || getComputedStyle(form).visibility === 'hidden')) throw new Error('Bound form is not visible');
    if (spec.expected_method && form.method.toUpperCase() !== spec.expected_method) throw new Error('Form method differs from source declaration');
    const enabled = [...form.elements].filter(e => e.name && !e.matches(':disabled') && /^(INPUT|SELECT|TEXTAREA|KEYGEN)$/.test(e.tagName) && !/^(submit|button|image|reset|file)$/i.test(e.type));
    const groups = new Map();
    for (const e of enabled) { if (!groups.has(e.name)) groups.set(e.name, []); groups.get(e.name).push(e); }
    const overrides = spec.overrides || {};
    if (!overrides || Array.isArray(overrides) || typeof overrides !== 'object') throw new Error('Form overrides must be an object');
    const values = new Map(), checked = new Map(), selected = new Map();
    const scalar = v => { if (v !== null && typeof v === 'object') throw new Error('Form values must be scalars'); return v == null ? '' : String(v); };
    const optionEnabled = o => !o.disabled && !(o.parentElement?.tagName === 'OPTGROUP' && o.parentElement.disabled);
    for (const [name, value] of Object.entries(overrides)) {
      if (protectedField(name)) throw new Error('Protected form field cannot be overridden: ' + name);
      const group = groups.get(name);
      if (!group) throw new Error('Unknown or disabled form field: ' + name);
      const boxes = group.filter(e => e.type === 'checkbox'), radios = group.filter(e => e.type === 'radio'), selects = group.filter(e => e.tagName === 'SELECT');
      if (boxes.length) {
        if (boxes.length === 1 && typeof value === 'boolean') {
          checked.set(boxes[0],value);
        } else {
          if (!Array.isArray(value)) throw new Error('Checkbox group override must be an array: ' + name);
          const chosen = value.map(scalar);
          if (chosen.some(v => !boxes.some(b => b.value === v))) throw new Error('Unknown checkbox option: ' + name);
          for (const b of boxes) checked.set(b,chosen.includes(b.value));
        }
      } else if (radios.length) {
        const choice = value === null ? null : radios.find(e => e.value === scalar(value));
        if (value !== null && !choice) throw new Error('Unknown radio option: ' + name);
        for (const radio of radios) checked.set(radio,radio === choice);
      } else if (selects.length) {
        if (selects.length !== 1 || group.some(e => e.tagName !== 'SELECT' && e.type !== 'hidden')) throw new Error('Mixed select group needs explicit binding: ' + name);
        const select = selects[0], choices = value === null ? [] : select.multiple ? (Array.isArray(value) ? value.map(scalar) : null) : [scalar(value)];
        if (!choices) throw new Error('Multiple select override must be an array: ' + name);
        if (choices.some(v => ![...select.options].some(o => optionEnabled(o) && o.value === v))) throw new Error('Unknown or disabled select option: ' + name);
        selected.set(select,new Set(choices));
      } else if (group.length > 1) {
        if (!Array.isArray(value) || value.length !== group.length) throw new Error('Repeated field override must match the number of controls: ' + name);
        group.forEach((e,i) => values.set(e,scalar(value[i])));
      } else values.set(group[0],scalar(value));
    }
    const pairs = [], add = (e,v) => {
      const value = String(v).replace(/\r?\n/g,'\r\n');
      if ((protectedField(e.name) && e.name !== '_method') || e.type === 'password') remember(value);
      pairs.push([e.name,value]);
    };
    for (const e of enabled) {
      if (/^(checkbox|radio)$/.test(e.type) && !(checked.has(e) ? checked.get(e) : e.checked)) continue;
      if (e.tagName === 'SELECT') {
        for (const option of e.options) if (optionEnabled(option) && (selected.has(e) ? selected.get(e).has(option.value) : option.selected)) add(e,option.value);
      } else add(e,values.has(e) ? values.get(e) : e.value);
    }
    if (spec.expected_method_override) {
      const methods = pairs.filter(([name]) => name === '_method').map(([,v]) => v.toUpperCase());
      const actual = methods.length === 0 ? 'absent' : methods.length === 1 ? methods[0] : 'ambiguous';
      if (actual !== spec.expected_method_override) throw new Error('Form method override differs from source declaration');
    }
    const encoded = new URLSearchParams(pairs);
    if (request.method === 'GET' || request.method === 'HEAD') for (const [name,value] of encoded) url.searchParams.append(name,value);
    else { formBody = encoded.toString(); if(!Object.keys(headers).some(key=>key.toLowerCase()==='content-type'))headers['Content-Type']='application/x-www-form-urlencoded;charset=UTF-8'; }
  }
  if(request.encoding==='jquery_form'&&Object.hasOwn(request,'body')) {formBody=jqueryParam(request.body).replace(/%20/g,'+');if(!Object.keys(headers).some(key=>key.toLowerCase()==='content-type'))headers['Content-Type']='application/x-www-form-urlencoded;charset=UTF-8';}
  if (request.cache_bust && ['GET','HEAD'].includes(request.method)) {url.search=url.search.replace(/([?&])_=[^&]*/,'$1').replace(/[?&]$/,'');appendQuery('_='+Date.now());}
  function redact(value) {
    if (typeof value === 'string') { for (const secret of [...secrets].sort((a,b)=>b.length-a.length)) value=value.split(secret).join('[runtime credential]'); return value; }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,redact(v)]));
    return value;
  }
  return {url,headers,formBody,redact};
}
