"""Extract interface inventory, dependency graph and single-request MCP tools without a model.

A generated tool accepts wire-ready request values. Source transformations remain
in the graph; no arbitrary source expression or workflow is executed by a tool.
"""
from __future__ import annotations
import argparse
from collections import defaultdict, Counter
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlsplit, parse_qsl, unquote_plus
from .frontend import analyze_sources, collect_sources
from .capabilities import SCHEMA, validate_catalog, validate_dom_recipe


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:16]


def walk(value, location=()):
    if isinstance(value, dict):
        yield location, value
        for key, item in value.items():
            yield from walk(item, location + (key,))
    elif isinstance(value, list):
        for i, item in enumerate(value):
            yield from walk(item, location + (str(i),))


def location_pointer(parts):
    return '/' + '/'.join(str(x).replace('~', '~0').replace('/', '~1') for x in parts)


class CannotBind(ValueError): pass


# Keys that, paired with a Date timestamp transform, mark cache busting
# ("...?method=List&t=" + new Date().getTime()), not a caller-supplied field.
CACHE_BUSTER_KEY = re.compile(r'^(?:t|ts|time|timestamp|_|v|ver|version|rand|random|cache|ck|nocache)$', re.IGNORECASE)
DATE_TIMESTAMP_OPERATORS = {'getTime', 'valueOf', 'now', 'toISOString'}


class LowerRequest:
    def __init__(self, operation, origin=None, descriptor_base=None, forms=None, route_map=None):
        self.operation = deepcopy(operation)
        self.forms = forms or []
        self.route_map = route_map or {}
        self.form_binding = None
        self.url_binding = None
        self.csrf = None
        self.cache_bust = False
        self.context_root = False
        self.descriptor_base = descriptor_base
        self.origin = origin.rstrip('/') if origin else None
        self.properties, self.required, self.parameters, self.used = {}, [], [], {}
        self.path_slots = 0
        self.jquery = operation['request'].get('transport') == 'jquery'
        self.form = operation['request'].get('encoding') == 'form_urlencoded' and not self.jquery

    def parameter(self, value, location, path=False):
        # Request-boundary values deliberately do not deduplicate different transformations.
        identity = digest(value)
        if identity in self.used:
            name = self.used[identity]
            self.parameters.append({'parameter': name, 'request_location': location, 'source': value})
            return name
        base = re.sub(r'[^A-Za-z0-9_]+', '_', '_'.join(location)).strip('_') or 'value'
        if not base[0].isalpha(): base = 'arg_' + base
        base = base[:40]
        name, count = base, 2
        while name in self.properties:
            name = base + '_' + str(count); count += 1
        schema = {}
        if path:
            schema = {'type': ['string', 'number'], 'description': 'Raw path segment; encoded once by the runtime.'}
        elif value.get('kind') == 'input' and value.get('schema'):
            schema = deepcopy(value['schema'])
        elif value.get('kind') == 'input' and value.get('type') in ('string','number','integer','boolean'):
            schema = {'type': value['type']}
        elif value.get('kind') in ('promise_resolved','deferred_value') and value.get('schema'):
            schema = deepcopy(value['schema'])
        elif value.get('kind') == 'json' and value.get('schema'):
            # JSON.stringify(...) is a JSON-string parameter; recovered field names live in the description.
            schema = deepcopy(value['schema'])
        elif value.get('kind') == 'transform' and value.get('schema'):
            # JSON.stringify-wrapped client objects keep their field names as a description.
            schema = deepcopy(value['schema'])
        elif value.get('kind') == 'transform':
            # Analyzer registry rows carry a precise type; the static map only
            # covers legacy transforms without one.
            kind = value.get('type') or {'Number':'number','String':'string','Boolean':'boolean','encodeURIComponent':'string','trim':'string'}.get(value.get('operator'))
            if kind: schema = {'type': kind, 'description': 'Value after the source transformation; the tool does not execute source code.'}
        elif value.get('kind') == 'unknown':
            # The source computes this value via an expression static analysis cannot
            # resolve; the caller supplies the wire-ready value and the unresolved
            # expression is preserved here as provenance.
            schema = {'type': ['string','number','boolean','null'],
                      'description': 'Wire-ready value for a source-computed field the analyzer could not resolve (' + str(value.get('reason','unknown'))[:120] + '); see dependencies.json for the expression.'}
        if location==['query'] and not self.jquery:
            schema={'type':'object','additionalProperties':{'type':['string','number','boolean','null']},'description':'Pre-serialized query values. Do not supply nested objects or arrays; see source serialization details in interfaces.json.'}
        elif location[0]=='query' and not self.jquery and schema.get('type') in ('array','object'):
            raise CannotBind('Structured query field needs a serializer binding')
        if self.form and not path and location[0]=='body':
            if schema.get('type') in ('object','array'):raise CannotBind('Nested form data needs a serializer adapter')
            if not schema:schema={'type':['string','number','boolean','null']}
        self.properties[name] = schema
        if path or not value.get('optional'):
            self.required.append(name)
        self.used[identity] = name
        self.parameters.append({'parameter': name, 'request_location': location, 'source': value})
        return name

    def mapping(self, value, location):
        kind = value.get('kind')
        if kind == 'literal': return {'literal': value.get('value')}
        if kind in ('dom_attribute','injected_json','server_rendered'):return {'dom':self.dom_recipe(value)}
        if kind=='input' and value.get('source')=='dom_value' and self.protected_field(str(location[-1])):
            return {'dom':{'selector':value['name'],'property':'value'}}
        if kind == 'object':
            if set(value['fields']) in ({'arg'}, {'literal'}, {'dom'}): raise CannotBind('Object shape collides with the runtime binding representation')
            if any(k in ('__proto__','prototype','constructor') for k in value['fields']): raise CannotBind('Unsupported object field name')
            return {k:self.mapping(v, location+[k]) for k,v in value['fields'].items() if v.get('kind') != 'absent'}
        if location[0]=='query' and not self.jquery and (kind=='array' or kind=='object' and len(location)>1):raise CannotBind('Structured query field needs a serializer binding')
        if kind == 'array': return [self.mapping(v,location+[str(i)]) for i,v in enumerate(value['items'])]
        if kind == 'json':
            # A whole JSON body is structured (the runtime serializes it); a JSON.stringify
            # field nested inside a form body is a pre-serialized string argument.
            if len(location) > 1:
                return {'arg': self.parameter(value, location)}
            return self.mapping(value['value'], location)
        if kind in ('promise_resolved','deferred_value'): return {'arg': self.parameter(value, location)}
        if kind == 'absent': raise CannotBind('Absent root value')
        if kind in ('input','response','transform','choice'):
            return {'arg':self.parameter(value,location)}
        if kind == 'template':
            if all(p.get('kind')=='literal' for p in value['parts']): return {'literal':''.join(str(p['value']) for p in value['parts'])}
            return {'arg':self.parameter(value,location)}
        # Field-level unknowns inside body/query degrade to caller-supplied
        # parameters (the tool never executes source, so the value is wire-ready);
        # a root-level unknown still vetoes: an unresolvable whole payload/URL
        # would fabricate a contract shape nothing in the source guarantees.
        if kind == 'unknown' and len(location) > 1:
            return {'arg': self.parameter(value, location)}
        # Do not expose an arbitrary unknown URL/config/blob as a fabricated complete contract.
        raise CannotBind('Unresolved value at ' + '.'.join(location) + ': ' + str(value.get('reason',kind)))

    def url(self, value):
        kind=value.get('kind')
        if kind=='literal' and isinstance(value.get('value'),str): return value['value']
        if kind=='template': return ''.join(self.url(p) for p in value['parts'])
        if kind in ('input','response'):
            slot=self.path_slots;self.path_slots+=1
            return '{'+self.parameter(value,['path',str(slot)],path=True)+'}'
        # Only registry-certified value transforms (dataless, typed) may wrap a
        # path segment; arbitrary operators stay vetoed.
        if kind=='transform' and value.get('dataless') and value.get('type') and value.get('value',{}).get('kind') in ('input','response'):
            slot=self.path_slots;self.path_slots+=1
            return '{'+self.parameter(value['value'],['path',str(slot)],path=True)+'}'
        if kind=='transform' and value.get('operator') in ('encodeURIComponent','Number','trim') and value.get('value',{}).get('kind') in ('input','response'):
            slot=self.path_slots;self.path_slots+=1
            return '{'+self.parameter(value['value'],['path',str(slot)],path=True)+'}'
        raise CannotBind('URL/base path is not statically bound')

    def split_url(self, value):
        """Split a URL value at the first literal '?' into (path, query) segments.

        Templates are flattened into ordered ('lit', text)/('val', value)
        segments first, so nested concatenation trees parse the same way as
        flat ones. query_segments is None when no literal '?' exists anywhere.
        """
        segments=[]
        def flatten(v):
            if v.get('kind')=='literal' and isinstance(v.get('value'),str): segments.append(('lit',v['value']))
            elif v.get('kind')=='template':
                for part in v['parts']: flatten(part)
            else: segments.append(('val',v))
        flatten(value)
        for index,(kind,text) in enumerate(segments):
            if kind!='lit' or '?' not in text: continue
            head,_,tail=text.partition('?')
            return [*segments[:index],('lit',head)],[('lit',tail),*segments[index+1:]]
        return segments,None

    @staticmethod
    def template_of(segments):
        return {'kind':'template','parts':[{'kind':'literal','value':payload} if kind=='lit' else payload for kind,payload in segments]}

    def cache_buster(self, key, value):
        """`key=<Date timestamp>` is cache busting, not a caller-supplied field."""
        return (value.get('kind')=='transform' and value.get('dataless')
                and value.get('operator') in DATE_TIMESTAMP_OPERATORS and bool(CACHE_BUSTER_KEY.fullmatch(key)))

    def query_pairs(self, segments):
        """Bind URL-template query segments: literal pairs stay literal, one
        dynamic value per `key=` pair becomes an argument/DOM binding."""
        if not any(kind=='val' for kind,_ in segments):
            pairs=parse_qsl(''.join(text for _,text in segments),keep_blank_values=True)
            if len({k for k,_ in pairs})!=len(pairs): raise CannotBind('Repeated URL query keys need explicit serialization')
            return {k:{'literal':v} for k,v in pairs}
        tokens,current=[],[]
        for kind,payload in segments:
            if kind=='val': current.append(('val',payload)); continue
            pieces=payload.split('&')
            for index,piece in enumerate(pieces):
                current.append(('lit',piece))
                if index<len(pieces)-1: tokens.append(current); current=[]
        tokens.append(current)
        pairs={}
        for pair in tokens:
            # Merge the pair into literal text around at most one dynamic value;
            # `key=` + val + `` concatenations are one bound value, not compounds.
            pre,value,post=[],None,[]
            for kind,payload in pair:
                if kind=='lit': (post if value is not None else pre).append(payload)
                elif value is None: value=payload
                else: raise CannotBind('Multiple dynamic values in one URL query pair')
            text=''.join(pre)
            if value is None:
                if not text: continue  # stray '&' separators, as parse_qsl tolerates
                key,_,val=text.partition('=')
                key=unquote_plus(key)
                if not key or key in pairs: raise CannotBind('Empty or repeated URL query key: '+str(key))
                pairs[key]={'literal':unquote_plus(val)}
                continue
            if ''.join(post): raise CannotBind('Compound URL query value needs an explicit serializer binding')
            key,sep,rest=text.partition('=')
            key=unquote_plus(key)
            if not key or sep!='=' or rest: raise CannotBind('URL query key must end with = before its dynamic value: '+text[:40])
            if key in pairs: raise CannotBind('Repeated URL query key: '+key)
            binding=self.query_binding(key,value)
            if binding is not None: pairs[key]=binding
        return pairs

    def query_binding(self, key, value):
        """Bind one dynamic query value; None marks a cache-buster pair to drop."""
        if self.cache_buster(key,value):
            self.cache_bust=True
            return None
        kind=value.get('kind')
        if kind=='dom_attribute':
            values=[d.get('value') for d in value.get('definitions') or []]
            if len(values)>=2 and all(isinstance(v,str) and v for v in values):
                # Several source-defined attribute values (one widget per
                # button): reading the first matching element would freeze one
                # button's value, so the caller picks from the declared set.
                name=self.parameter(value,['query',key])
                self.properties[name]={'type':'string','enum':list(dict.fromkeys(values)),
                    'description':f"One of the source-defined {value.get('selector')}[{value.get('attribute')}] values."}
                return {'arg':name}
            return {'dom':self.dom_recipe(value)}
        if kind=='transform':
            if not (value.get('dataless') and value.get('type') or value.get('operator') in ('encodeURIComponent','Number','String','Boolean','trim')):
                raise CannotBind('Query value transform needs a certified dataless binding: '+key)
            return {'arg':self.parameter(value,['query',key])}
        if kind in ('input','response','choice','unknown','template','promise_resolved','deferred_value'):
            return {'arg':self.parameter(value,['query',key])}
        raise CannotBind('Unsupported dynamic query value for '+key+': '+str(kind))

    def dom_recipe(self, value):
        if value.get('kind')=='server_rendered':
            anchors=value.get('script_text')
            if not isinstance(anchors,dict) or set(anchors)!={'prefix','suffix'} or any(not isinstance(anchors[k],str) or not anchors[k] or len(anchors[k])>10000 for k in ('prefix','suffix')):
                raise CannotBind('Server-rendered value needs bounded script anchors')
            return {'script_text':deepcopy(anchors)}
        if value.get('kind')=='injected_json':
            if not value.get('path'):raise CannotBind('Whole injected configuration is not a request field')
            return {k:deepcopy(value[k]) for k in ('script_json','path','falsy_absent') if k in value}
        selector=value.get('selector')
        if not isinstance(selector,str) or not selector or len(selector)>500:raise CannotBind('DOM binding needs a fixed selector')
        recipe={'selector':selector}
        if value.get('property')=='value':recipe['property']='value'
        elif isinstance(value.get('attribute'),str):recipe['attribute']=value['attribute']
        else:raise CannotBind('DOM binding needs a fixed attribute')
        if value.get('data_key') is not None:
            if value.get('jquery_global') not in ('$','jQuery'):raise CannotBind('Module-local jQuery data cache needs an explicit runtime binding')
            recipe['data_key']=value['data_key'];recipe['jquery_global']=value['jquery_global']
        return recipe

    def url_parts(self, value):
        kind=value.get('kind')
        if kind=='template':return [part for item in value['parts'] for part in self.url_parts(item)]
        if kind=='literal' and isinstance(value.get('value'),str):return [{'literal':value['value']}]
        if kind in ('dom_attribute','injected_json','server_rendered'):return [{'dom':self.dom_recipe(value)}]
        if kind=='runtime_choice':return [{'conditional':{'test':self.dom_recipe(value['test']),'consequent':self.url_parts(value['consequent']),'alternate':self.url_parts(value['alternate'])}}]
        if kind in ('input','response') or kind=='transform' and value.get('operator') in ('encodeURIComponent','Number','trim'):
            actual=value['value'] if kind=='transform' else value
            return [{'arg':self.parameter(actual,['url',str(len(self.parameters))],path=True)}]
        if kind=='transform' and value.get('dataless') and value.get('type'):
            return [{'arg':self.parameter(value['value'],['url',str(len(self.parameters))],path=True)}]
        raise CannotBind('URL expression needs an unsupported transformation')

    @staticmethod
    def protected_field(name):
        return name in ('_method','_token') or bool(re.search(r'csrf|xsrf|authenticity_token',name,re.I))

    def form_parameters(self, descriptor):
        definitions=descriptor.get('definitions') or []
        # Only one matching source definition supplies a typed schema. Ambiguous
        # fragments remain runtime-bound and checked against actual controls.
        controls=definitions[0].get('controls',[]) if len(definitions)==1 else []
        groups=defaultdict(list)
        for control in controls:
            if not self.protected_field(control['name']) and control.get('type') not in ('file','submit','button','image','reset'):
                groups[control['name']].append(control)
        scalar={'type':['string','number','boolean','null','array'],'items':{'type':['string','number','boolean','null']}}
        schema={'type':'object','properties':{},'additionalProperties':False if controls else scalar,
                'description':'Optional overrides for current enabled form controls. Omitted names keep current page values. CSRF and method-override fields are runtime-only.'}
        for name,items in groups.items():
            checkboxes=[c for c in items if c.get('type')=='checkbox']
            if checkboxes:schema['properties'][name]={'type':'boolean'} if len(checkboxes)==1 else {'type':'array','items':{'type':'string'}}
            elif any(c.get('type')=='radio' for c in items):schema['properties'][name]={'type':['string','null']}
            elif any(c.get('multiple') for c in items) or len(items)>1:schema['properties'][name]={'type':'array','items':{'type':['string','number']}}
            else:schema['properties'][name]={'type':['string','number','null']}
        name='form_values'
        self.properties[name]=schema
        self.parameters.append({'parameter':name,'request_location':['form'],'source':descriptor})
        return {'selector':descriptor['selector'],'overrides':{'arg':name},'require_visible':True}

    def prepare_form_declaration(self, op):
        definition=next((f for f in self.forms if f['evidence']['path']==op['evidence']['path'] and f['evidence']['start']==op['evidence']['start']),None)
        if not definition:raise CannotBind('Form definition could not be linked')
        if definition.get('enctype','application/x-www-form-urlencoded')!='application/x-www-form-urlencoded':raise CannotBind('Native form encoding needs an explicit adapter')
        if any(c.get('type') in ('submit','image') for c in definition['controls']):raise CannotBind('Named native-form submitter needs an explicit binding')
        if definition.get('method_override')=='dynamic':raise CannotBind('Dynamic form method override needs a binding')
        if any(c.get('type')=='file' for c in definition['controls']):raise CannotBind('Native file forms need a multipart binding')
        action=definition.get('action') or ''
        route=re.search(r"route\(\s*['\"]([^'\"]+)['\"]",action)
        if route:
            mapped=self.route_map.get(route[1])
            if isinstance(mapped,dict):
                methods=mapped.get('methods') or []
                if methods and definition.get('method_override',definition['method']) not in methods:raise CannotBind('Route-map method differs from form declaration')
                mapped=mapped.get('uri')
            if not isinstance(mapped,str):raise CannotBind('Named form route needs an explicit route map: '+route[1])
            action='/'+mapped.lstrip('/')
        if not action.startswith('/') or action.startswith('//') or re.search(r'\{\{|\$\{|<[%?]|<[A-Za-z][\w.-]*:',action):raise CannotBind('Rendered/implicit form action needs a binding')
        parts=[]
        for part in re.split(r'(\{[A-Za-z_]\w*\})',action):
            if part.startswith('{') and part.endswith('}'):
                parts.append({'kind':'input','source':'route_map','name':part[1:-1]})
            elif part:parts.append({'kind':'literal','value':part})
        descriptor={'kind':'form_values','selector':definition.get('selector') or 'form','definitions':[definition]}
        op['request']['url']={'kind':'template','parts':parts}
        op['request']['body']={'kind':'literal','value':None}
        op['request']['query']={'kind':'object','fields':{}}
        op['request']['form_data']=descriptor
        op['request']['encoding']='form_urlencoded'
        self.form_binding=self.form_parameters(descriptor)
        self.form_binding.update({'expected_action':True,'expected_method':definition['method'],'expected_method_override':definition.get('method_override','absent')})
        return op

    def lower(self):
        op=self.operation
        if op.get('source_kind')=='html_form':op=self.prepare_form_declaration(op)
        request=op['request'];method=op.get('http_method')
        if method not in ('GET','POST','PUT','PATCH','DELETE'): raise CannotBind('Unsupported or unknown HTTP method')
        if op.get('source_kind') not in ('http_call','html_form') and not (op.get('source_kind')=='request_descriptor' and self.descriptor_base is not None): raise CannotBind('Declaration requires a dispatcher/form binding')
        if op.get('client',{}).get('request_interceptors'): raise CannotBind('Request interceptor may alter the wire request')
        if any(d.get('code')=='request_configuration' for d in op['diagnostics']): raise CannotBind('Unsupported request configuration')
        encoding=request.get('encoding')
        if encoding not in ('json','none','form_urlencoded'): raise CannotBind('Unknown body encoding')
        form=request.get('form_data')
        if form and not self.form_binding:self.form_binding=self.form_parameters(form)
        # The query string is separated from the path first: pairs in the query
        # may bind dynamic values (DOM/unknown/input), which the path rules
        # would veto even though they are ordinary scalar query parameters.
        path_segments,query_segments=self.split_url(request['url'])
        path_value=self.template_of(path_segments)
        dynamic_dom=any(v.get('kind') in ('dom_attribute','injected_json','server_rendered') for _,v in walk(path_value))
        if dynamic_dom:
            self.url_binding={'parts':self.url_parts(path_value)}
            url='/__runtime_dom_url__'
        else:
            url=self.url(path_value)
        if op.get('source_kind')=='request_descriptor':
            if not self.descriptor_base.startswith('/') or self.descriptor_base.startswith('//'):raise CannotBind('Descriptor base must be a same-origin path')
            url=self.descriptor_base.rstrip('/')+'/'+url.lstrip('/')
        if not url.startswith('/') and re.fullmatch(r'[A-Za-z0-9_\-]+(?:\.[A-Za-z0-9_\-]+)*',url):
            # Forward-based JSP navigation keeps the browser at the context
            # root, so a bare relative servlet name resolves there — the same
            # assumption the analyzer records for literal URLs; templates that
            # skip its splitter reach lowering unnormalized.
            url='/'+url;self.context_root=True
        parts=urlsplit(url)
        if parts.scheme or parts.netloc:
            if self.origin is None or parts.scheme+'://'+parts.netloc != self.origin: raise CannotBind('Absolute URL needs matching --origin')
            url=parts.path+('?' + parts.query if parts.query else '')
        if not url.startswith('/') or url.startswith('//') or parts.fragment or '\\' in url: raise CannotBind('A bounded same-origin path is required')
        if not re.search(r'/[A-Za-z0-9_-]+',url.split('?',1)[0]): raise CannotBind('Dynamic whole-path interfaces are inventory-only')
        path,_,query=url.partition('?')
        result={'method':method}
        if self.url_binding:result['path_binding']=self.url_binding
        else:result['path']=path
        if request.get('timeout_ms'):result['timeout_ms']=request['timeout_ms']
        if self.form_binding:result['form']=self.form_binding
        query_value=request.get('query',{'kind':'object','fields':{}})
        if query_value.get('kind')=='object':
            # The analyzer may split `?...&t=<Date.getTime()>` pairs into query
            # fields; a timestamp pair is cache busting, not a request field.
            kept={name:field for name,field in query_value['fields'].items() if not self.cache_buster(name,field)}
            if len(kept)!=len(query_value['fields']):
                self.cache_bust=True;query_value={**query_value,'fields':kept}
        query_mapping={} if query_value.get('kind')=='form_values' else self.mapping(query_value,['query'])
        url_query=self.query_pairs(query_segments) if query_segments is not None else None
        if url_query is None and query:
            if '{' in query: raise CannotBind('Dynamic URL query needs an explicit query binding')
            pairs=parse_qsl(query,keep_blank_values=True)
            if len({k for k,v in pairs})!=len(pairs): raise CannotBind('Repeated embedded query keys need explicit serialization')
            url_query={k:{'literal':v} for k,v in pairs}
        if url_query and query_mapping not in ({},{'literal':None}):
            raise CannotBind('Mixed embedded and configured query arguments')
        query_binding=url_query or (query_mapping if query_mapping not in ({},{'literal':None}) else None)
        if query_binding:
            result['query']=query_binding;result['query_encoding']='jquery' if self.jquery else 'scalar'
        # Checked last: query binding above may discover `t=<timestamp>` pairs.
        if request.get('cache_bust') or self.cache_bust:result['cache_bust']=True
        headers=request.get('headers',{'kind':'object','fields':{}})
        if headers.get('kind')!='object': raise CannotBind('Unresolved headers')
        headers=deepcopy(headers)
        for name,value in list(headers['fields'].items()):
            if re.search(r'csrf|xsrf',name,re.I):
                if value.get('kind') in ('dom_attribute','server_rendered'):recipe=self.dom_recipe(value)
                elif value.get('kind')=='input' and value.get('source')=='dom_value':recipe={'selector':value['name'],'property':'value'}
                else:raise CannotBind('CSRF must be supplied by a proven DOM runtime binding')
                if self.csrf:raise CannotBind('Multiple CSRF header providers need an explicit adapter')
                self.csrf={**recipe,'header':name,'all_methods':True};del headers['fields'][name]
            elif name.lower() in ('authorization','proxy-authorization','cookie','x-api-key'):
                raise CannotBind('Credential headers require a runtime provider, not model arguments')
        if headers['fields']: result['headers']=self.mapping(headers,['headers'])
        if self.csrf:result['csrf']=self.csrf
        body=request.get('body',{'kind':'literal','value':None})
        if body.get('kind')=='form_values':body={'kind':'literal','value':None}
        if self.form_binding:encoding='none'
        for _,node in walk(body):
            if re.search(r'\b(FormData|Blob|File|ArrayBuffer)\b',node.get('type_annotation') or ''):raise CannotBind('Binary or multipart body needs a transport adapter')
        for name,value in headers.get('fields',{}).items():
            if name.lower()=='content-type':
                content=value.get('value') if value.get('kind')=='literal' else None
                if not isinstance(content,str):raise CannotBind('Dynamic content type')
                if 'multipart/' in content or 'octet-stream' in content:raise CannotBind('Binary/multipart encoding is not supported')
                if 'x-www-form-urlencoded' in content and encoding!='form_urlencoded' and not self.jquery:raise CannotBind('Content-type driven serialization needs an adapter')
        if encoding=='form_urlencoded' and not self.jquery and body.get('kind')!='object':raise CannotBind('Form encoding needs statically identified scalar fields')
        if encoding=='form_urlencoded' and not self.jquery and any(v.get('kind') in ('object','array') for v in body.get('fields',{}).values()):raise CannotBind('Nested form encoding needs an adapter')
        if body.get('kind')!='literal' or body.get('value') is not None:
            if method in ('GET','HEAD'): raise CannotBind('GET request body cannot be represented by this runtime')
            result['body']=self.mapping(body,['body'])
            if encoding=='form_urlencoded': result['encoding']='jquery_form' if self.jquery else 'form'
        if request.get('credentials',{}).get('value')=='omit': raise CannotBind('Source omits credentials; browser-session runtime would change that')
        source=op['evidence'];name=method.lower()+'_'+re.sub(r'[^A-Za-z0-9]+','_',path).strip('_')
        url_hint=''.join(str(v['value']) for _,v in walk(request['url']) if v.get('kind')=='literal' and isinstance(v.get('value'),str))
        if self.url_binding:name=method.lower()+'_'+re.sub(r'[^A-Za-z0-9]+','_',url_hint).strip('_')
        name=name[:42]+'_'+digest([source,method,path])[:10]
        description=(f'{method} {path if not self.url_binding else "runtime-bound URL (source literals: "+url_hint+")"}. One HTTP request extracted from {source["path"]}:{source["start"]}. '
                     'Supply wire-ready values; source transformations are recorded in the dependency graph, not executed. '
                     'Returns the raw JSON/text body in data; HTTP success does not prove business success. '
                     + 'Source functions: ' + ', '.join(dict.fromkeys(c.get('name','anonymous') for c in op.get('call_chain',[]))))
        if self.form_binding:description+=' Requires exactly one visible matching form on the current page: '+self.form_binding['selector']+'. Disabled/file/submit controls are excluded; repeated fields are preserved.'
        if self.context_root:description+=' The bare relative source URL was normalized to the application context root (JSP forward navigation keeps page URLs at the root); verify against deployment.'
        if self.url_binding:description+=' URL attributes are read at call time; the resulting URL must stay on the connected application origin.'
        return {'name':name,'description':description,'inputSchema':{'type':'object','properties':self.properties,'required':self.required,'additionalProperties':False},
                'outputSchema':{'type':'object','properties':{'data':{}},'required':['data'],'additionalProperties':False},
                'request':result,'response':{'fields':{'data':''},'mode':'auto'},'evidence':[{'path':source['path'],'start':source['start'],'end':source['end']}]}


TOKEN_FIELD = re.compile(r'^[_a-z0-9-]*(?:csrf|xsrf|authenticity_token)[_a-z0-9-]*$', re.IGNORECASE)


def evidence_output_schema(op):
    """Build an outputSchema from the response paths the source itself reads.

    Pointer tree under `data`: `*` and numeric segments mean list iteration, so
    `/items/*/id` becomes data.items = array of objects carrying `id`. Fields
    only appear when some source expression read them (presence: read_observed);
    leaf types stay `{}` (type_status: unknown) — nothing is invented. Returns
    None when no read evidence exists, leaving the untyped envelope in place.
    """
    def unescape(segment):
        return segment.replace('~1', '/').replace('~0', '~')
    root = {}

    def node_at(segments):
        node = root
        for index, segment in enumerate(segments):
            if segment == '*':
                node['__array__'] = True
                node = node.setdefault('__item__', {})
            else:
                node = node.setdefault(segment, {})
            if index == len(segments) - 1:
                node['__leaf__'] = True
        return node

    for read in op.get('response_reads') or []:
        if read.get('presence') != 'read_observed':
            continue
        pointer = read.get('pointer') or ''
        segments = [('*' if seg.isdigit() else unescape(seg))
                    for seg in pointer.split('/')[1:] if seg]
        if not segments:
            # The whole response body is consumed (e.g. a bare array/scalar).
            whole_body = True
            break
        node_at(segments)
    else:
        whole_body = False

    def to_props(tree, depth):
        return {key: to_schema(value, depth)
                for key, value in tree.items() if not key.startswith('__')}

    def to_schema(node, depth):
        if depth > 8:
            return {}
        if node.get('__array__') or '__item__' in node:
            inner = node.get('__item__') or {}
            inner_props = to_props(inner, depth + 1)
            items = {'type': 'object', 'properties': inner_props} if inner_props else {}
            return {'type': 'array', 'items': items}
        props = to_props(node, depth + 1)
        if props:
            return {'type': 'object', 'properties': props}
        return {}

    if whole_body:
        return None  # whole-body reads carry no field-level evidence
    if root.get('__array__') or '__item__' in root:
        # The response body itself is a list; `/*` and `/*/field` reads describe
        # its element shape, so `data` is an array, not an object.
        data_schema = to_schema(root, 0)
        data_schema = {**data_schema, 'description': 'Fields below are paths the frontend '
                        'source itself reads (read_observed); other fields may exist at runtime.'}
        return {'type': 'object', 'properties': {'data': data_schema},
                'required': ['data'], 'additionalProperties': False}
    data_props = to_props(root, 0)
    if not data_props:
        return None
    data_schema = {'type': 'object', 'properties': data_props,
                   'additionalProperties': True,
                   'description': 'Fields below are paths the frontend source itself reads '
                                   '(read_observed); other fields may exist at runtime.'}
    return {'type': 'object', 'properties': {'data': data_schema},
            'required': ['data'], 'additionalProperties': False}


def form_token_binding(operations):
    """Recover an app-wide form CSRF field from frontend request bodies.

    A token read from the page (injected JSON config, DOM attribute, or jQuery
    value) is only promoted to the catalog when at least two request sites agree on
    the same field and the same recipe; ambiguous apps stay without a binding.
    """
    def recipe(value):
        kind = value.get('kind')
        if kind == 'injected_json':
            result = {'script_json': value['script_json'], 'path': value['path']}
            if value.get('falsy_absent'):
                result['falsy_absent'] = True
            return result
        if kind == 'dom_attribute':
            return {key: value[key] for key in ('selector', 'attribute', 'property', 'data_key', 'jquery_global') if key in value}
        if kind == 'server_rendered':
            anchors = value.get('script_text')
            if not isinstance(anchors, dict) or set(anchors) != {'prefix', 'suffix'}:
                return None
            return {'script_text': dict(anchors)}
        if kind == 'input' and value.get('source') == 'dom_value':
            return {'selector': value['name'], 'property': 'value'}
        return None
    variants = defaultdict(lambda: defaultdict(int))
    for op in operations:
        body = (op.get('request') or {}).get('body') or {}
        if body.get('kind') != 'object':
            continue
        for name, value in (body.get('fields') or {}).items():
            if not isinstance(name, str) or not TOKEN_FIELD.fullmatch(name):
                continue
            candidate = recipe(value)
            if candidate is not None:
                variants[name][json.dumps(candidate, sort_keys=True)] += 1
    chosen = None
    for name in sorted(variants):
        recipes = variants[name]
        if len(recipes) != 1:
            continue  # ambiguous token sources: leave it to an explicit adapter
        encoded, occurrences = next(iter(recipes.items()))
        if occurrences < 2:
            continue
        binding = {'field': name, **json.loads(encoded)}
        validate_dom_recipe({key: value for key, value in binding.items() if key != 'field'})
        chosen = binding
    return chosen


def _control_semantic_hints(op, element_names):
    """Map input identity -> human description from the form control that feeds it.

    Two control shapes reach here: framework bindings (React/Vue, with a value
    graph `binding`) and jQuery template controls (selector only, feeding a
    `dom_value` input of the same selector name). jQuery controls live in
    another file than the script reading them, so the dom_value arm matches by
    selector, not by evidence path.
    """
    hints = {}
    for c in op.get('controls') or []:
        label = element_names.get(c.get('element_id')) or c.get('selector') or c.get('tag')
        cons = c.get('constraints') or {}
        bits = ['From form input "' + str(label) + '"' if label else 'From form input']
        if cons.get('required'):
            bits.append('required')
        if cons.get('type'):
            bits.append('type=' + str(cons['type']))
        if cons.get('pattern'):
            bits.append('pattern=' + str(cons['pattern']))
        text = '; '.join(bits[:1] + ['(' + ', '.join(bits[1:]) + ')']) if len(bits) > 1 else bits[0]
        b = c.get('binding') or {}
        if b.get('kind') == 'input':
            key = (b.get('source'), b.get('name'), (b.get('evidence') or {}).get('path'))
        elif c.get('selector'):
            key = ('dom_value', c['selector'], None)
        else:
            continue
        hints[key] = text
    return hints


def compile_interfaces(report, *, origin=None, descriptor_base=None, route_map=None):
    """No name-based guesses about dependencies: edges originate in symbolic values."""
    if origin is not None:
        parsed=urlsplit(origin)
        if parsed.scheme not in ('http','https') or not parsed.netloc or parsed.username or parsed.password or parsed.path not in ('','/') or parsed.query or parsed.fragment:
            raise ValueError('--origin must be an HTTP(S) origin without credentials, path, query or fragment')
        origin=origin.rstrip('/')
    if descriptor_base is not None and (not descriptor_base.startswith('/') or descriptor_base.startswith('//') or '?' in descriptor_base or '#' in descriptor_base or '\\' in descriptor_base):
        raise ValueError('--descriptor-base must be a same-origin path')
    interfaces=[];graph_nodes=[];edges=[];tools={};op_to_node={};op_to_interface={};op_to_parameters={};op_to_tool={}
    element_names={e['element_id']:e.get('semantic_name') for e in report.get('elements') or [] if e.get('element_id')}
    grouped={}; occurrences=Counter()
    def stable_refs(value):
        if isinstance(value, dict):
            return {k:op_to_node.get(v,v) if k in ('request_id','response_origin') else stable_refs(v) for k,v in value.items()}
        if isinstance(value, list): return [stable_refs(v) for v in value]
        return value
    for op in report['operations']:
        site=op['evidence'];key=[site['path'],site.get('offset',site['start']),op.get('source_kind'),op.get('http_method'),op.get('route_template')]
        identity='interface_'+digest(key)
        occurrence_key=digest([key,op.get('context'),stable_refs(op['request'])]);ordinal=occurrences[occurrence_key];occurrences[occurrence_key]+=1
        occurrence='operation_'+occurrence_key+'_'+str(ordinal)
        op_to_node[op['id']]=occurrence;op_to_interface[op['id']]=identity
        graph_nodes.append({'id':occurrence,'interface_id':identity,'context':op.get('context'),'call_chain':op['call_chain'],'guards':op.get('guards',[]),'evidence':site})
        item=grouped.setdefault(identity,{'id':identity,'source_kind':op.get('source_kind'),'method':op.get('http_method'),'path_template':op.get('route_template'),'evidence':site,'variants':[],'tools':[],'blockers':[]})
        candidate={'operation_id':occurrence,'request':op['request'],'response_reads':op['response_reads'],'diagnostics':op['diagnostics'],'guards':op.get('guards',[])}
        lower=LowerRequest(op,origin,descriptor_base,report.get('dom_forms',[]),route_map)
        control_hints=_control_semantic_hints(op,element_names)
        try:
            tool=lower.lower()
            evidence_schema=evidence_output_schema(op)
            if evidence_schema:
                tool['outputSchema']=evidence_schema
            # Same site/path with differently constructed requests must not overwrite a variant.
            tool['name']=tool['name'][:50]+'_'+digest(tool['request'])[:8]
            # Parameter semantics: enrich descriptions with the form control
            # provenance so the planner can pick values by visible field.
            for p in lower.parameters:
                src = p['source']
                keys = {(src.get('source'), src.get('name'), (src.get('evidence') or {}).get('path')),
                        ('dom_value', src.get('name'), None)}
                hint = next((control_hints[k] for k in keys if k in control_hints), None)
                if hint:
                    prop=tool['inputSchema']['properties'].get(p['parameter'])
                    if isinstance(prop,dict):
                        desc=prop.get('description')
                        prop['description']=(desc+' '+hint if desc else hint)
            for receipt in tool['evidence']:
                if receipt['path'] in report.get('source_sha256',{}):receipt['sha256']=report['source_sha256'][receipt['path']]
            validate_catalog({'schema':SCHEMA,'api':{'prefix':'/'},'tools':[tool]})
            if tool['name'] in tools:
                existing=tools[tool['name']]
                for key,value in tool['inputSchema']['properties'].items():
                    if existing['inputSchema']['properties'].get(key)!=value:existing['inputSchema']['properties'][key]={}
            else:
                tools[tool['name']]=tool
            op_to_parameters[op['id']]=lower.parameters;op_to_tool[op['id']]=tool['name']
            item['tools'].append(tool['name']);candidate.update({'tool':tool['name'],'parameters':lower.parameters,'runtime_requirements':{k:tool['request'][k] for k in ('form','csrf','path_binding') if k in tool['request']}})
        except (CannotBind,ValueError) as exc:
            item['blockers'].append(str(exc));candidate['blocker']=str(exc)
        item['variants'].append(candidate)
    # Add unresolved syntax candidates rather than silently dropping them.
    covered={(o['evidence']['path'],o['evidence'].get('offset',o['evidence']['start'])) for o in report['operations']}
    for site in report.get('request_sites',[]):
        e=site['evidence']
        if (e['path'],e.get('offset',e['start'])) in covered or site.get('resolved_operation'):continue
        identity='interface_'+digest([e,site['kind']])
        grouped[identity]={'id':identity,'source_kind':site['kind'],'method':site.get('method_hint'),'path_template':None,'evidence':e,'variants':[],'tools':[],'blockers':['Unresolved request-like site; may not be an HTTP request'],'candidate':site}
    for op in report['operations']:
        target=op_to_node[op['id']]
        for position,value in walk(op['request']):
            source=value.get('request_id') if value.get('kind')=='response' else value.get('response_origin')
            if source not in op_to_node:continue
            definite=value.get('kind')=='response'
            edge={'from':op_to_node[source],'to':target,'kind':'data_flow' if definite else 'unresolved_response_flow',
                  'response_pointer':value.get('pointer') if definite else None,'request_location':location_pointer(position),
                  'certainty':'source_derived' if definite else 'partial','guards':op.get('guards',[]),'transforms':[],
                  'source_interface':op_to_interface[source],'target_interface':op_to_interface[op['id']]}
            if definite and '*' in value.get('pointer','').split('/'):
                edge['kind']='collection_data_flow';edge['response_selector']=edge['response_pointer'];edge['response_pointer']=None
            # Conditions selecting a value are part of its provenance, not a mandatory workflow.
            cursor=op['request']
            for part in position:
                if isinstance(cursor,dict) and cursor.get('kind')=='transform':
                    edge['transforms'].append({'operator':cursor.get('operator')})
                if isinstance(cursor,dict) and cursor.get('kind')=='template':
                    edge['transforms'].append({'operator':'template','expression':stable_refs(cursor)})
                if isinstance(cursor,dict) and cursor.get('kind')=='choice':
                    edge['guards']=[*edge['guards'],{'expression':cursor.get('condition'),'operator':cursor.get('operator'),'kind':'value_choice'}]
                cursor=cursor.get(part) if isinstance(cursor,dict) else cursor[int(part)] if isinstance(cursor,list) else None
            edge['source_tool']=op_to_tool.get(source)
            edge['target_tool']=op_to_tool.get(op['id'])
            edge['tool_output_pointer']='/data'+value.get('pointer','') if definite and edge['kind']!='collection_data_flow' else None
            if edge['kind']=='collection_data_flow':edge['tool_output_selector']='/data'+edge['response_selector']
            edge['target_parameters']=sorted({p['parameter'] for p in op_to_parameters.get(op['id'],[])
                if any(v.get('request_id',v.get('response_origin'))==source and (not definite or v.get('pointer')==value.get('pointer')) for _,v in walk(p['source']))})
            edges.append(edge)
    # A shared lexical binding can connect separate UI handlers. Such edges are
    # potential: initialization, competing writes and component instances matter.
    def project_state(value, fields):
        value=deepcopy(value)
        for field in fields:
            kind=value.get('kind')
            if kind=='object': value=value.get('fields',{}).get(field,{})
            elif kind=='array' and str(field).isdigit():
                items=value.get('items',[]);value=items[int(field)] if int(field)<len(items) else {}
            elif kind=='axios_response' and field=='data':value={'kind':'response','request_id':value['request_id'],'pointer':''}
            elif kind=='response':value={**value,'pointer':value.get('pointer','')+location_pointer([field])}
            else:return None
        return value
    for op in report['operations']:
        for position,value in walk(op['request']):
            if value.get('kind')!='input' or not value.get('state_id'):continue
            for write in report.get('state_writes',[]):
                prefix=write.get('state_path',[]);fields=value.get('state_path',[])
                if write['state_id']!=value['state_id'] or fields[:len(prefix)]!=prefix:continue
                projected=project_state(write.get('value') or {},fields[len(prefix):])
                if not projected or projected.get('kind')!='response' or projected.get('request_id') not in op_to_node:continue
                source=projected['request_id']
                edges.append({'from':op_to_node[source],'to':op_to_node[op['id']],'kind':'state_flow','certainty':'potential',
                              'state_id':value['state_id'],'response_pointer':projected['pointer'],'tool_output_pointer':'/data'+projected['pointer'],
                              'request_location':location_pointer(position),'write_evidence':write['evidence'],'guards':{'write':write.get('guards',[]),'read':op.get('guards',[])},
                              'source_interface':op_to_interface[source],'target_interface':op_to_interface[op['id']],
                              'source_tool':op_to_tool.get(source),'target_tool':op_to_tool.get(op['id']),
                              'target_parameters':sorted({p['parameter'] for p in op_to_parameters.get(op['id'],[]) if any(v.get('state_id')==value['state_id'] for _,v in walk(p['source']))})})
    def literal_key(value):
        if not value or value.get('kind')!='array': return None
        if any(v.get('kind')!='literal' for v in value['items']): return None
        return [v.get('value') for v in value['items']]
    for invalidation in report.get('cache_invalidations',[]):
        prefix=literal_key(invalidation.get('key'))
        if prefix is None:continue
        exact=invalidation.get('exact',{}).get('value') is True
        for query in report.get('query_registrations',[]):
            key=literal_key(query.get('key'))
            if exact:
                if key!=prefix:continue
            else:
                items=(query.get('key') or {}).get('items',[])
                if len(items)<len(prefix) or any(v.get('kind')!='literal' or v.get('value')!=wanted for v,wanted in zip(items,prefix)):continue
                if key is None:key={'prefix':prefix,'symbolic_key':query.get('key')}
            for source in invalidation['source_requests']:
                for target in query['operations']:
                    if source in op_to_node and target in op_to_node:
                        edges.append({'from':op_to_node[source],'to':op_to_node[target],'kind':'cache_invalidation','certainty':'potential_refresh',
                                      'query_key':key,'evidence':invalidation['evidence'],'source_interface':op_to_interface[source],'target_interface':op_to_interface[target]})
    contexts=defaultdict(list)
    for op in report['operations']:contexts[op.get('context')].append(op)
    for ops in contexts.values():
        for before,after in zip(ops,ops[1:]):
            if op_to_node[before['id']] != op_to_node[after['id']]:
                edges.append({'from':op_to_node[before['id']],'to':op_to_node[after['id']],'kind':'lexical_order','certainty':'not_a_required_dependency','guards':after.get('guards',[])})
    # An action-less <form> that an extracted AJAX call already serializes
    # ($("#f").serialize()) carries the same wire request as that call's tool;
    # counting it again as partial would understate real coverage. Only a
    # same-page tool binding the exact form selector counts as coverage.
    form_definitions={(f['evidence']['path'],f['evidence'].get('start')):f for f in report.get('dom_forms',[]) if f.get('evidence')}
    tool_forms=defaultdict(set)
    for name,tool in tools.items():
        form=tool['request'].get('form')
        if form and tool.get('evidence'):tool_forms[(tool['evidence'][0]['path'],form.get('selector'))].add(name)
    for item in grouped.values():
        if item['tools'] or item.get('source_kind')!='html_form':continue
        definition=form_definitions.get((item['evidence']['path'],item['evidence'].get('start')))
        if not definition or definition.get('action'):continue
        if set(item['blockers'])!={'Rendered/implicit form action needs a binding'}:continue
        covering=sorted(tool_forms.get((item['evidence']['path'],definition.get('selector')),()))
        if covering:item['covered_by']=covering
    for item in grouped.values():
        item['tools']=sorted(set(item['tools']));item['blockers']=sorted(set(item['blockers']))
        if item.get('covered_by'):item['blockers']=[]
        item['status']='callable' if item['tools'] else 'duplicate' if item.get('covered_by') else 'partial'
        interfaces.append(item)
    hints=defaultdict(set)
    for edge in edges:
        if edge.get('source_tool') and edge.get('target_tool') and edge.get('target_parameters'):
            locator=edge.get('tool_output_pointer') or edge.get('tool_output_selector') or 'unresolved response location'
            for name in edge['target_parameters']:
                hints[edge['target_tool']].add(f"Input source ({edge['certainty']}): {name} from {edge['source_tool']} at {locator}; apply any source transformations recorded in dependencies.json.")
    for name,tool in tools.items():
        if hints[name]:tool['description']+=' '+' '.join(sorted(hints[name])[:8])
    api={'prefix':'/'}
    if origin:api['origin']=origin
    form_token=form_token_binding(report['operations'])
    if form_token:api['csrf_form']=form_token
    catalog={'schema':SCHEMA,'api':api,'tools':sorted(tools.values(),key=lambda t:t['name'])};validate_catalog(catalog)
    graph={'schema':'fcompiler.interface-dependencies/1','nodes':list({n['id']:n for n in graph_nodes}.values()),
           'edges':list({digest(e):e for e in edges}.values()),'call_edges':report.get('call_edges',[]),
           'semantics':'Data edges are expression provenance. Lexical order is not a scheduling constraint. No workflow is synthesized or executed.'}
    inventory={'schema':'fcompiler.interfaces/1','interfaces':interfaces,'diagnostics':report['diagnostics'],'source_sha256':report.get('source_sha256',{}),'skipped_files':report.get('skipped_files',[]),
               'coverage':{'request_like_sites':len(report.get('request_sites',[])),'interfaces':len(interfaces),'callable_interfaces':sum(bool(x['tools']) for x in interfaces),'tools':len(catalog['tools']),'partial_interfaces':sum(not x['tools'] and not x.get('covered_by') for x in interfaces),'duplicate_interfaces':sum(bool(x.get('covered_by')) for x in interfaces)},
               'limits':'Best-effort static inventory, not a proof of all runtime endpoints. Dynamic dispatch, missing source and unsupported syntax remain explicit candidates/diagnostics.'}
    return inventory,graph,catalog


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',required=True)
    parser.add_argument('--out',required=True)
    parser.add_argument('--route-map',help='JSON named-route mapping (path strings or uri/methods declarations); no backend code is executed')
    parser.add_argument('--descriptor-base',help='Explicit HTTP dispatcher binding for SDK declarations: join path under this same-origin base, send body/params unchanged')
    parser.add_argument('--origin',help='Explicit application origin for matching absolute source URLs')
    args=parser.parse_args(argv)
    sources,skipped=collect_sources(args.source);report=analyze_sources(sources,inventory=True);report['skipped_files']=skipped
    routes=json.loads(Path(args.route_map).read_text()) if args.route_map else None
    if routes and 'routes' in routes:routes=routes['routes']
    inventory,graph,catalog=compile_interfaces(report,origin=args.origin,descriptor_base=args.descriptor_base,route_map=routes)
    root=Path(args.out)
    if root.exists() and any(root.iterdir()):raise ValueError('Output directory is not empty; preserve prior extraction')
    root.mkdir(parents=True,exist_ok=True)
    for name,data in [('interfaces.json',inventory),('dependencies.json',graph),('catalog.json',catalog),('analysis.json',report)]:
        (root/name).write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({**inventory['coverage'],'dependency_edges':len(graph['edges']),'model_calls':0,'out':str(root)}))
    return 0


if __name__=='__main__':raise SystemExit(main())
