"""Small, source-bound HTTP capabilities with independently typed inputs/outputs.

Each capability performs one application operation. Task planning and ID passing
belong to the caller, rather than to generated loops or a task-specific script.
"""
from __future__ import annotations

from copy import deepcopy
import json
import math
import re
from urllib.parse import quote, urlsplit

SCHEMA = 'fcompiler.capabilities/1'
METHODS = {'GET', 'POST', 'PUT', 'PATCH', 'DELETE'}
TYPES = {'object', 'array', 'string', 'integer', 'number', 'boolean', 'null'}
KEYWORDS = {'type', 'properties', 'required', 'additionalProperties', 'items',
            'description', 'enum', 'default', 'minimum', 'maximum', 'minLength',
            'maxLength', 'minItems', 'maxItems'}
MISSING = object()


class MissingResponseField(ValueError):
    pass


def check_schema(schema, path='schema', depth=0):
    if depth > 10 or not isinstance(schema, dict):
        raise ValueError(f'{path}: bounded JSON Schema object required')
    if schema == {}:
        return  # Standard JSON Schema: any JSON value, used for unproven frontend output types.
    if set(schema) - KEYWORDS:
        raise ValueError(f'{path}: unsupported keywords {sorted(set(schema) - KEYWORDS)}')
    kinds = schema.get('type')
    kinds = kinds if isinstance(kinds, list) else [kinds]
    if not kinds or any(k not in TYPES for k in kinds):
        raise ValueError(f'{path}: explicit supported type required')
    props = schema.get('properties', {})
    if not isinstance(props, dict) or set(props) & {'__proto__', 'prototype', 'constructor'}:
        raise ValueError(f'{path}: invalid properties')
    required = schema.get('required', [])
    if not isinstance(required, list) or any(k not in props for k in required):
        raise ValueError(f'{path}: required keys must be declared')
    if 'additionalProperties' in schema and not isinstance(schema['additionalProperties'], (bool, dict)):
        raise ValueError(f'{path}: additionalProperties must be boolean or a schema')
    if isinstance(schema.get('additionalProperties'), dict):
        check_schema(schema['additionalProperties'], path + '.*', depth + 1)
    for name, child in props.items():
        check_schema(child, path + '.' + name, depth + 1)
    if 'array' in kinds:
        check_schema(schema.get('items'), path + '[]', depth + 1)
    if 'default' in schema:
        validate_value(schema['default'], schema, path + '.default')


def validate_value(value, schema, path='arguments', depth=0):
    if depth > 20:
        raise ValueError(f'{path}: nesting limit')
    actual = ('null' if value is None else 'boolean' if isinstance(value, bool)
              else 'integer' if isinstance(value, int)
              else 'number' if isinstance(value, float)
              else 'string' if isinstance(value, str)
              else 'array' if isinstance(value, list)
              else 'object' if isinstance(value, dict) else 'unknown')
    if schema == {}:
        if actual == 'unknown':
            raise ValueError(f'{path}: JSON value required')
        if actual in ('integer', 'number') and not math.isfinite(value):
            raise ValueError(f'{path}: finite JSON number required')
        if actual == 'array':
            for index, item in enumerate(value):
                validate_value(item, {}, f'{path}[{index}]', depth + 1)
        if actual == 'object':
            for key, item in value.items():
                if not isinstance(key, str):
                    raise ValueError(f'{path}: JSON object keys must be strings')
                validate_value(item, {}, path + '.' + key, depth + 1)
        return
    allowed = schema['type'] if isinstance(schema['type'], list) else [schema['type']]
    if actual not in allowed and not (actual == 'integer' and 'number' in allowed):
        raise ValueError(f'{path}: expected {allowed}, received {actual}')
    if 'enum' in schema and value not in schema['enum']:
        raise ValueError(f'{path}: value is not in the declared enum')
    if actual in ('integer', 'number'):
        if not math.isfinite(value) or 'minimum' in schema and value < schema['minimum'] or 'maximum' in schema and value > schema['maximum']:
            raise ValueError(f'{path}: number outside declared bounds')
    if actual in ('string', 'array'):
        low, high = ('minLength', 'maxLength') if actual == 'string' else ('minItems', 'maxItems')
        if len(value) < schema.get(low, 0) or len(value) > schema.get(high, 100000 if actual == 'string' else 10000):
            raise ValueError(f'{path}: size outside declared bounds')
    if actual == 'array':
        for index, item in enumerate(value):
            validate_value(item, schema['items'], f'{path}[{index}]', depth + 1)
    if actual == 'object':
        props = schema.get('properties', {})
        missing = set(schema.get('required', [])) - set(value)
        if missing:
            raise ValueError(f'{path}: missing {sorted(missing)}')
        if schema.get('additionalProperties') is False and set(value) - set(props):
            raise ValueError(f'{path}: unknown fields {sorted(set(value) - set(props))}')
        for key, item in value.items():
            if key in props:
                validate_value(item, props[key], path + '.' + key, depth + 1)
            elif isinstance(schema.get('additionalProperties'), dict):
                validate_value(item, schema['additionalProperties'], path + '.' + key, depth + 1)


def pointer(value, path):
    if not isinstance(path, str) or path and not path.startswith('/'):
        raise ValueError('JSON pointer must be empty or begin with /')
    for raw in path.split('/')[1:]:
        key = raw.replace('~1', '/').replace('~0', '~')
        if isinstance(value, dict) and key in value:
            value = value[key]
        elif isinstance(value, list) and key.isdigit() and int(key) < len(value):
            value = value[int(key)]
        else:
            raise MissingResponseField('Response is missing JSON pointer ' + path)
    return value


class DOMBinding:
    def __init__(self, recipe):
        self.recipe = deepcopy(recipe)


def validate_dom_recipe(recipe):
    if isinstance(recipe,dict) and 'script_text' in recipe:
        if set(recipe)-{'script_text'}:raise ValueError('Invalid server-rendered binding')
        anchors=recipe['script_text']
        if not isinstance(anchors,dict) or set(anchors)!={'prefix','suffix'} or any(not isinstance(v,str) or not v or len(v)>10000 for v in anchors.values()):raise ValueError('Server-rendered value requires bounded script anchors')
        return
    if isinstance(recipe,dict) and 'script_json' in recipe:
        if set(recipe)-{'script_json','path','falsy_absent'}:raise ValueError('Invalid injected JSON binding')
        anchors=recipe['script_json']
        if not isinstance(anchors,dict) or set(anchors)!={'prefix','suffix'} or any(not isinstance(v,str) or not v or len(v)>10000 for v in anchors.values()):raise ValueError('Injected JSON requires bounded script anchors')
        path=recipe.get('path')
        if not isinstance(path,list) or not 1<=len(path)<=16 or any(not isinstance(k,str) or not k or k in ('__proto__','prototype','constructor') for k in path):raise ValueError('Invalid injected JSON property path')
        if 'falsy_absent' in recipe and not isinstance(recipe['falsy_absent'],bool):raise ValueError('Invalid injected JSON fallback')
        return
    if not isinstance(recipe, dict) or set(recipe) - {'selector','attribute','property','data_key','jquery_global'}:
        raise ValueError('Invalid DOM binding recipe')
    if not isinstance(recipe.get('selector'), str) or not 1 <= len(recipe['selector']) <= 500:
        raise ValueError('DOM binding requires a fixed selector')
    if bool(recipe.get('attribute')) == bool(recipe.get('property')):
        raise ValueError('DOM binding requires exactly one attribute or property')
    if recipe.get('property') and recipe['property'] != 'value':
        raise ValueError('Unsupported DOM property')
    if recipe.get('attribute') and not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_:.-]*', recipe['attribute']):
        raise ValueError('Invalid DOM attribute')
    if recipe.get('jquery_global') is not None and recipe['jquery_global'] not in ('$','jQuery'):raise ValueError('Invalid jQuery global binding')
    if recipe.get('data_key') is not None and (not isinstance(recipe['data_key'], str) or not recipe.get('attribute','').startswith('data-')):
        raise ValueError('Invalid jQuery data binding')


def _mapping(value, inputs, schema):
    if isinstance(value, dict) and set(value) == {'dom'}:
        return DOMBinding(value['dom'])
    if isinstance(value, dict) and set(value) == {'arg'}:
        name = value['arg']
        return inputs.get(name, schema['properties'][name].get('default', MISSING))
    if isinstance(value, dict) and set(value) == {'literal'}:
        return deepcopy(value['literal'])
    if isinstance(value, dict):
        items = {k: _mapping(v, inputs, schema) for k, v in value.items()}
        return {k: v for k, v in items.items() if v is not MISSING}
    if isinstance(value, list):
        items = [_mapping(v, inputs, schema) for v in value]
        if any(v is MISSING for v in items):
            raise ValueError('An optional argument cannot leave a hole in an array')
        return items
    return value


def validate_capability(tool):
    if not isinstance(tool, dict) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,63}', str(tool.get('name', ''))):
        raise ValueError('Capability needs a valid name')
    allowed = {'name', 'description', 'inputSchema', 'outputSchema', 'request', 'response', 'evidence'}
    if set(tool) - allowed:
        raise ValueError('Unsupported capability keys: ' + str(sorted(set(tool) - allowed)))
    if not isinstance(tool.get('description'), str) or not tool['description'].strip():
        raise ValueError('Capability description required')
    for key in ('inputSchema', 'outputSchema'):
        check_schema(tool.get(key), key)
        if tool[key].get('type') != 'object':
            raise ValueError(key + ' must describe an object')
    request = tool.get('request') or {}
    if set(request) - {'method', 'path', 'query', 'body', 'headers', 'encoding', 'query_encoding', 'path_binding', 'form', 'csrf', 'cache_bust', 'timeout_ms'} or request.get('method') not in METHODS:
        raise ValueError('Exactly one supported HTTP operation is required')
    if request.get('encoding', 'json') not in ('json', 'form', 'jquery_form'):
        raise ValueError('Unsupported request encoding')
    if 'headers' in request and (not isinstance(request['headers'], dict) or set(request['headers']) in ({'arg'}, {'literal'})):
        raise ValueError('Header names must be fixed in the catalog')
    if request.get('query_encoding', 'legacy') not in ('legacy', 'scalar', 'jquery'):
        raise ValueError('Unsupported query encoding')
    for name in (request.get('headers') or {}):
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9-]+', name) or name.lower() in ('authorization', 'proxy-authorization', 'cookie', 'host', 'content-length', 'x-api-key'):
            raise ValueError('Credential or transport headers must be managed by the runtime')
    if 'cache_bust' in request and not isinstance(request['cache_bust'], bool):raise ValueError('cache_bust must be boolean')
    if 'timeout_ms' in request and (isinstance(request['timeout_ms'], bool) or not isinstance(request['timeout_ms'], (int,float)) or not 0 < request['timeout_ms'] <= 30000):raise ValueError('Unsupported request timeout')
    inputs = tool['inputSchema'].get('properties', {})
    used = set()
    if ('path' in request) == ('path_binding' in request):raise ValueError('Exactly one static path or DOM URL binding is required')
    path = request.get('path')
    if path is not None:
        if not isinstance(path, str) or not path.startswith('/') or path.startswith('//') or any(c in path for c in ('?', '#', '\\')):
            raise ValueError('Request path must be a same-origin path template, without query/fragment')
        if any(part in ('.', '..') for part in path.split('/')):raise ValueError('Request path cannot traverse directories')
        used.update(re.findall(r'\{([A-Za-z_]\w*)\}', path))
    else:
        binding=request['path_binding']
        if not isinstance(binding,dict) or set(binding)!={'parts'} or not isinstance(binding['parts'],list) or not 1 <= len(binding['parts']) <= 64:raise ValueError('Invalid DOM URL binding')
        def check_parts(parts,depth=0):
            if depth>4 or not isinstance(parts,list) or not 1<=len(parts)<=64:raise ValueError('URL binding exceeds structural limit')
            for part in parts:check_part(part,depth)
        def check_part(part,depth):
            if not isinstance(part,dict) or len(part)!=1:raise ValueError('Invalid URL binding part')
            if 'literal' in part:
                if not isinstance(part['literal'],str):raise ValueError('URL literals must be strings')
            elif 'arg' in part:
                if not isinstance(part['arg'],str):raise ValueError('URL input must be named')
                used.add(part['arg'])
            elif 'dom' in part:validate_dom_recipe(part['dom'])
            elif 'conditional' in part:
                choice=part['conditional']
                if not isinstance(choice,dict) or set(choice)!={'test','consequent','alternate'}:raise ValueError('Invalid URL choice')
                validate_dom_recipe(choice['test'])
                check_parts(choice['consequent'],depth+1);check_parts(choice['alternate'],depth+1)
            else:raise ValueError('Unsupported URL binding part')
        check_parts(binding['parts'])
    if 'csrf' in request:
        csrf=request['csrf']
        if not isinstance(csrf,dict) or not isinstance(csrf.get('header'),str) or not re.fullmatch(r'[A-Za-z0-9-]+',csrf['header']) or not re.search(r'csrf|xsrf',csrf['header'],re.I):raise ValueError('Invalid CSRF header binding')
        if set(csrf)-{'selector','attribute','property','header','all_methods','script_text'}:raise ValueError('Invalid CSRF recipe')
        validate_dom_recipe({k:v for k,v in csrf.items() if k not in ('header','all_methods')})
    if 'form' in request:
        form=request['form']
        if not isinstance(form,dict) or set(form)-{'selector','overrides','require_visible','expected_action','expected_method','expected_method_override'}:raise ValueError('Invalid form binding')
        if not isinstance(form.get('selector'),str) or not 1 <= len(form['selector']) <= 500:raise ValueError('Form selector required')
        if form.get('expected_method_override') is not None and form['expected_method_override'] not in (*METHODS,'absent'):raise ValueError('Invalid form method override')
        if 'body' in request:raise ValueError('Form and explicit body cannot both be supplied')
        if form.get('expected_method') is not None and form['expected_method'] not in METHODS:raise ValueError('Invalid form method')
    def check_mapping(value):
        if isinstance(value, dict):
            if set(value) == {'dom'}:
                validate_dom_recipe(value['dom'])
            elif set(value) == {'arg'}:
                if not isinstance(value['arg'], str):
                    raise ValueError('arg must name an input property')
                used.add(value['arg'])
            elif set(value) != {'literal'}:
                for child in value.values():
                    check_mapping(child)
        elif isinstance(value, list):
            for child in value:
                check_mapping(child)
    for name in ('query', 'body', 'headers'):
        if name in request:
            check_mapping(request[name])
    if 'form' in request:check_mapping(request['form'].get('overrides',{}))
    if used - set(inputs):
        raise ValueError('Undeclared input references: ' + str(sorted(used - set(inputs))))
    if set(inputs) - used:
        raise ValueError('Declared inputs are not consumed: ' + str(sorted(set(inputs) - used)))
    response = tool.get('response') or {}
    if set(response) - {'fields', 'checks', 'mode'} or not isinstance(response.get('fields'), dict):
        raise ValueError('response.fields must map output properties to JSON pointers')
    if response.get('mode', 'json') not in ('json', 'text', 'auto'):
        raise ValueError('Unsupported response mode')
    for path in response['fields'].values():
        if not isinstance(path, str) or path and not path.startswith('/'):
            raise ValueError('Output fields must use JSON pointers')
    if set(response['fields']) != set(tool['outputSchema'].get('properties', {})):
        raise ValueError('Output mapping and output schema properties must agree')
    for check in response.get('checks', []):
        if not isinstance(check, dict) or set(check) != {'pointer', 'equals'}:
            raise ValueError('Response checks require pointer and equals')
        if not isinstance(check['pointer'], str) or not check['pointer'].startswith('/'):
            raise ValueError('Invalid response check pointer')
    if not isinstance(tool.get('evidence'), list) or not tool['evidence']:
        raise ValueError('Source evidence is required')
    return tool


def validate_catalog(catalog):
    if catalog.get('schema') != SCHEMA or not isinstance(catalog.get('tools'), list):
        raise ValueError('Expected a capability catalog')
    names = set()
    for tool in catalog['tools']:
        validate_capability(tool)
        if tool['name'] in names:
            raise ValueError('Duplicate tool name')
        names.add(tool['name'])
    api = catalog.get('api') or {}
    if api.get('origin'):
        parsed = urlsplit(api['origin'])
        if parsed.scheme not in ('http', 'https') or not parsed.netloc or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
            raise ValueError('Catalog origin must be a bare HTTP(S) origin')
    if api.get('csrf_form') is not None:
        csrf_form = api['csrf_form']
        if not isinstance(csrf_form, dict) or not isinstance(csrf_form.get('field'), str) \
                or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]{0,63}', csrf_form['field']):
            raise ValueError('Invalid catalog form CSRF field')
        validate_dom_recipe({key: value for key, value in csrf_form.items() if key != 'field'})
    prefix = api.get('prefix')
    if not isinstance(prefix, str) or not prefix.startswith('/') or prefix.startswith('//') or not prefix.endswith('/'):
        raise ValueError('Catalog requires a same-origin API prefix')
    if any('path' in t['request'] and not t['request']['path'].startswith(prefix) for t in catalog['tools']):
        raise ValueError('Capability lies outside catalog API prefix')


def failure_category(phase, message, http_status=None):
    """Classify one failed tool call so callers can stop repeating hopeless calls.

    ``retryable`` means the *same* request may succeed later without changing the
    arguments (rate limits, transient server errors); every other category needs a
    different tool, different arguments, or a prerequisite write first.
    """
    if http_status is not None:
        if http_status == 429:return 'rate_limited', True, 'Wait for the reported delay before any retry.'
        if http_status in (401, 403):return 'forbidden', False, 'Do not retry; choose another tool or report a blocker.'
        if http_status == 404:return 'not_found', False, 'Locate or create the prerequisite first; the same call may then succeed.'
        if http_status == 405:return 'method_mismatch', False, 'The source method differs from the runtime; do not repeat this call.'
        if http_status in (400, 409, 422):return 'invalid_request', False, 'Change the arguments; an identical call will fail again.'
        if 500 <= http_status < 600:return 'server_error', True, 'A transient server error; one retry may succeed.'
        return 'http_' + str(http_status), False, 'Do not repeat an identical call.'
    if phase == 'input':return 'invalid_arguments', False, 'Change the arguments; an identical call will be rejected again.'
    if phase == 'output':return 'output_contract', False, 'A write may have succeeded; read state back instead of repeating the write.'
    if phase == 'response':return 'application_rejected', False, 'The application rejected the operation; change the approach.'
    if 'csrf' in (message or '').lower():return 'auth_token', False, 'The page token is unavailable; inspect the page or choose another tool.'
    return 'error', False, 'Do not repeat an identical call.'


def classify_result(result):
    """Extract category/retryable metadata from a tool result payload, if present."""
    try:
        content = result.get('content') or []
        payload = json.loads(content[0].get('text', '{}')) if content else {}
    except (ValueError, TypeError, KeyError, IndexError):
        return None
    if not isinstance(payload, dict):
        return None
    return payload


class CapabilityRuntime:
    def __init__(self, catalog, transport):
        validate_catalog(catalog)
        self.catalog, self.transport = catalog, transport
        self.tools = {t['name']: t for t in catalog['tools']}

    def list_tools(self):
        return [{**{k: t[k] for k in ('name', 'description', 'inputSchema', 'outputSchema')},
                 'annotations': {'readOnlyHint': t['request']['method'] == 'GET'}}
                for t in self.tools.values()]

    def call(self, name, arguments):
        tool = self.tools[name]
        phase = 'input'
        request_sent = False
        transport_details = {}
        try:
            validate_value(arguments, tool['inputSchema'])
            request = deepcopy(tool['request'])
            def substitute(match):
                key = match[1]
                value = arguments.get(key, tool['inputSchema']['properties'][key].get('default', MISSING))
                if value is MISSING or value is None or isinstance(value, (dict, list, bool)) or str(value) in ('', '.', '..'):
                    raise ValueError('Path parameter requires a nonempty scalar: ' + key)
                return quote(str(value), safe='')
            if 'path' in request:request['path'] = re.sub(r'\{([A-Za-z_]\w*)\}', substitute, request['path'])
            if 'path_binding' in request:
                def bind_parts(parts):
                    result=[]
                    for part in parts:
                        if 'arg' in part:
                            name=part['arg'];value=arguments.get(name,tool['inputSchema']['properties'][name].get('default',MISSING))
                            if value is MISSING or value is None or isinstance(value,(dict,list,bool)) or str(value) in ('.','..'):raise ValueError('URL binding input requires a scalar')
                            result.append({'literal':quote(str(value),safe='')})
                        elif 'conditional' in part:
                            choice=part['conditional'];result.append({'conditional':{**choice,'consequent':bind_parts(choice['consequent']),'alternate':bind_parts(choice['alternate'])}})
                        else:result.append(part)
                    return result
                request['path_binding']['parts']=bind_parts(request['path_binding']['parts'])
            if 'form' in request:
                overrides=_mapping(request['form'].get('overrides',{}),arguments,tool['inputSchema'])
                request['form']['overrides']={} if overrides is MISSING else overrides
            for key in ('query', 'body', 'headers'):
                if key in request:
                    mapped = _mapping(request[key], arguments, tool['inputSchema'])
                    if mapped is MISSING:
                        request.pop(key)
                    else:
                        request[key] = mapped
            for value in request.get('headers', {}).values():
                if not isinstance(value, DOMBinding) and (not isinstance(value, str) or '\r' in value or '\n' in value):
                    raise ValueError('Header values must be strings without line breaks')
            if request.get('query_encoding') == 'scalar':
                query = request.get('query', {})
                if not isinstance(query, dict) or any(isinstance(v, (dict, list)) for v in query.values()):
                    raise ValueError('Query values must be pre-serialized scalars')
            if request.get('encoding') == 'form':
                body = request.get('body', {})
                if not isinstance(body, dict) or any(isinstance(v, (dict, list)) for v in body.values()):
                    raise ValueError('Form encoding currently supports flat scalar fields only')
            bindings=[]
            def lift(value,path):
                if isinstance(value,DOMBinding):bindings.append({'path':path,'recipe':value.recipe});return None
                if isinstance(value,dict):return {k:lift(v,path+[k]) for k,v in value.items()}
                if isinstance(value,list):return [lift(v,path+[i]) for i,v in enumerate(value)]
                return value
            for part in ('body','query','headers'):
                if part in request:request[part]=lift(request[part],[part])
            if bindings:request['dom_bindings']=bindings
            if tool['response'].get('mode'):
                request['response_mode'] = tool['response']['mode']
            phase = 'request'
            request_sent = True
            response = self.transport(request, self.catalog['api'])
            status = response['status']
            if not 200 <= status < 300:
                transport_details['http_status'] = status
                if status == 429:
                    data = response.get('data')
                    delay = response.get('retry_after')
                    if delay is None and isinstance(data, dict):
                        delay = data.get('retryAfter')
                    try:
                        seconds = float(delay)
                        if math.isfinite(seconds) and 0 <= seconds <= 3600:
                            transport_details['retry_after_s'] = seconds
                    except (TypeError, ValueError):
                        pass
                raise ValueError('HTTP ' + str(status) + ': ' + json.dumps(response.get('data'), ensure_ascii=False)[:1200])
            phase = 'response'
            data = response['data']
            for check in tool['response'].get('checks', []):
                if pointer(data, check['pointer']) != check['equals']:
                    raise ValueError('Application rejected the operation: ' + json.dumps(data, ensure_ascii=False)[:1200])
            output = {}
            required = set(tool['outputSchema'].get('required', []))
            for key, p in tool['response']['fields'].items():
                try:
                    output[key] = pointer(data, p)
                except MissingResponseField:
                    if key in required:
                        raise
            phase = 'output'
            validate_value(output, tool['outputSchema'], 'result')
            return {'content': [{'type': 'text', 'text': json.dumps(output, ensure_ascii=False)}],
                    'structuredContent': output, 'isError': False}
        except (ValueError, TypeError, KeyError, RuntimeError) as exc:
            message = str(exc)
            category, retryable, suggested = failure_category(phase, message, transport_details.get('http_status'))
            error = {'phase': phase, 'message': message, 'category': category,
                     'retryable': retryable, 'suggested_action': suggested,
                     'write_may_have_occurred': request_sent and tool['request']['method'] != 'GET',
                     **transport_details}
            return {'content': [{'type': 'text', 'text': json.dumps(error, ensure_ascii=False)}],
                    'isError': True}
