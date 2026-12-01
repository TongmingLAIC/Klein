// Template facts only. No template execution, DOM mutation, or network access.
import {parse as parseHTML} from '@vue/compiler-dom';
import {parse as parseSFC} from '@vue/compiler-sfc';

// Server-template tags (<?php ?>, <%= %>, {% %}) are not HTML: the DOM parser
// throws on "<?" outside XML and mis-nests ERB/Jinja blocks. Replace each
// server island with a same-length space run that keeps line/column offsets
// stable, so evidence points back at the original source. Double-brace
// interpolation ({{ }}) is deliberately untouched: the Vue parser accepts it
// natively and Blade route(...) expressions in attributes are bound later via
// route_map, so stripping them would erase bindable route names.
// JSP pages opt out (see indexDOM): masking their <%= %>/EL holes would let a
// stripped form action like "/x?a=<%= v %>" pass the literal guards below as
// "/x?a=" + spaces; raw text keeps those guards honest.
export function stripServerTags(text) {
  if (!/<[?%]|{%/.test(text)) return text;
  const patterns=[/<\?(?:php|=)?[\s\S]*?(?:\?>|$)/gi, /<%[\s\S]*?(?:%>|$)/g, /\{%[\s\S]*?%\}/g];
  let out=text;
  for(const re of patterns){
    out=out.replace(re,m=>' '.repeat(m.length));
  }
  return out;
}

// ${...} (JSP EL) and <prefix:tag> (JSP taglibs) are server-rendered too.
const unresolved=v=>typeof v!=='string'||/\{\{|<[%?]|\$[A-Za-z_{]|<[A-Za-z][\w.-]*:/.test(v);
// After stripServerTags a server-rendered attribute value is blank space, not a
// usable literal. Only non-blank values that are also resolved qualify.
const solid=v=>typeof v==='string'&&v.trim()&&!unresolved(v);
const protectedName=name=>name==='_method'||name==='_token'||/csrf|xsrf|authenticity_token/i.test(name);
export function indexDOM(sources) {
  const nodes=[],forms=[],diagnostics=[];
  for(const file of sources) {
    let html,offset=0;
    if(file.path.endsWith('.vue')){const block=parseSFC(file.text).descriptor.template;if(!block)continue;html=block.content;offset=block.loc.start.line-1;}
    else if(/\.(?:html?|php|erb|ejs|hbs|twig)$/.test(file.path))html=stripServerTags(file.text);
    // JSP keeps raw text: scriptlet/EL holes must stay visible so `unresolved`
    // blocks them instead of masking them into (fabricatable) blank literals.
    else if(/\.(?:jsp|jspf|tag)$/.test(file.path))html=file.text;
    else continue;
    let tree;try{tree=parseHTML(html);}catch{diagnostics.push({code:'dom_template_parse_error',path:file.path});continue;}
    function visit(n,parent=null,form=null) {
      if(n.type===1) {
        const attrs=Object.fromEntries(n.props.filter(p=>p.type===6).map(p=>[p.name,p.value?.content??'']));
        const node={tag:n.tag,attrs,parent,evidence:{path:file.path,start:offset+n.loc.start.line,end:offset+n.loc.end.line}};nodes.push(node);
        if(n.tag==='form') {
          const id=attrs.id,action=attrs.action;
          form={selector:id&&solid(id)?'#'+id:null,method:(attrs.method||'GET').toUpperCase(),action:action||null,enctype:attrs.enctype||'application/x-www-form-urlencoded',controls:[],evidence:node.evidence,node};
          forms.push(form);
        }
        if(form&&['input','select','textarea','button'].includes(n.tag)&&attrs.name&&solid(attrs.name)) {
          const control={name:attrs.name,tag:n.tag,type:attrs.type||(n.tag==='input'?'text':n.tag),multiple:'multiple' in attrs,required:'required' in attrs,disabled:'disabled' in attrs,protected:protectedName(attrs.name),evidence:node.evidence};
          if(!control.protected&&['checkbox','radio'].includes(control.type)&&!unresolved(attrs.value??'on'))control.choice=attrs.value??'on';
          if(attrs.name==='_method')form.method_override=unresolved(attrs.value)?'dynamic':String(attrs.value).toUpperCase();          form.controls.push(control);
        }
        parent=node;
      }
      for(const child of n.children||[])visit(child,parent,form);
    }
    visit(tree);
  }
  function pieces(selector) {
    if(typeof selector!=='string'||/[>,+~:]/.test(selector.replace(/\[[^\]]*\]/g,'')))return null;
    const result=[];let current='',quote=null,depth=0;
    for(const ch of selector){if(quote){current+=ch;if(ch===quote)quote=null;continue;}if(ch==='"'||ch==="'"){quote=ch;current+=ch;}else if(ch==='['){depth++;current+=ch;}else if(ch===']'){depth--;current+=ch;}else if(/\s/.test(ch)&&!depth){if(current)result.push(current);current='';}else current+=ch;}
    if(current)result.push(current);return result.length?result:null;
  }
  function simple(node,part) {
    let rest=part;const tag=rest.match(/^[A-Za-z][\w-]*|^\*/);if(tag){if(tag[0]!=='*'&&node.tag!==tag[0].toLowerCase())return false;rest=rest.slice(tag[0].length);}
    while(rest){let m;
      if((m=rest.match(/^#([\w-]+)/))){if(node.attrs.id!==m[1])return false;}
      else if((m=rest.match(/^\.([\w-]+)/))){if(unresolved(node.attrs.class)||!node.attrs.class.split(/\s+/).includes(m[1]))return false;}
      else if((m=rest.match(/^\[([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/))){const value=node.attrs[m[1]];if(value===undefined)return false;const wanted=m[2]??m[3]??m[4];if(wanted!==undefined&&value!==wanted)return false;}
      else return false;
      rest=rest.slice(m[0].length);
    }
    return true;
  }
  function matches(node,parts){if(!simple(node,parts.at(-1)))return false;let parent=node.parent;for(let i=parts.length-2;i>=0;i--){while(parent&&!simple(parent,parts[i]))parent=parent.parent;if(!parent)return false;parent=parent.parent;}return true;}
  function find(selector){const parts=pieces(selector);return parts?nodes.filter(n=>matches(n,parts)):[];}
  function closestSelector(selector, ancestor) {
    const parts=pieces(ancestor);if(!parts)return null;
    const found=find(selector);if(!found.length)return null;
    const parents=[];
    for(const node of found){let parent=node;while(parent&&!matches(parent,parts))parent=parent.parent;if(!parent)return null;parents.push(parent);}
    const selectors=parents.map(n=>n.attrs.id&&!unresolved(n.attrs.id)&&/^[A-Za-z_][\w-]*$/.test(n.attrs.id)?'#'+n.attrs.id:null);
    return selectors.every(s=>s&&s===selectors[0])?selectors[0]:null;
  }
  function formDefinitions(selector){return forms.filter(f=>find(selector).includes(f.node)).map(({node,...f})=>f);}
  function read(selector,attribute,dataKey=null,jqueryGlobal=null) {
    const matched=find(selector),definitions=matched.filter(n=>attribute in n.attrs).map(n=>({value:protectedName(attribute)||/csrf|xsrf/i.test(selector)?null:n.attrs[attribute],evidence:n.evidence}));
    return {kind:'dom_attribute',selector,attribute,...(dataKey!==null?{data_key:dataKey,jquery_global:jqueryGlobal}:{}),definitions:definitions.map(d=>({value:solid(d.value)?d.value:null,evidence:d.evidence})),sensitive:/csrf|xsrf/i.test(selector)};
  }
  return {read,formDefinitions,closestSelector,forms:forms.map(({node,...f})=>f),diagnostics};
}
