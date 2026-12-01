"""Build an analysis-only compiler -> runtime contract from static source evidence.

The contract answers "which form path submits through which catalog tools, what
does the form validate, where do defaults/derived values come from, and what is
still unknown" without executing the application. It never claims native draft
binding, human takeover, settlement or live validation.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path

from .frontend import collect_sources

SCHEMA = 'fcompiler.runtime-contract/1'
SCHEMA_VERSION = 'compiler-runtime-proposal/v0.1'
CONTRACT_REVISION = 'proposal-1'
DELIVERY_LEVEL = 'analysis_only'


def analyze_forms(sources):
    """Run the source-only form analyzer and add source hashes."""
    if not sources:
        return {'schema': 'fcompiler.form-contracts/1', 'contracts': [], 'diagnostics': []}
    if not shutil.which('node'):
        raise ValueError('Runtime contract form analysis requires Node.js and npm ci --prefix analyzer')
    entry = Path(__file__).resolve().parent.parent / 'analyzer/src/form_contracts.mjs'
    result = subprocess.run(['node', str(entry)], input=json.dumps({'sources': sources}), text=True,
                            capture_output=True, timeout=120)
    if result.returncode:
        raise ValueError('Form analyzer failed: ' + result.stderr[-1500:])
    report = json.loads(result.stdout)
    report['source_sha256'] = {s['path']: hashlib.sha256(s['text'].encode()).hexdigest() for s in sources}
    return report


def _request_path(tool):
    request = tool.get('request') or {}
    value = request.get('path') or request.get('url')
    if not isinstance(value, str):
        return None
    if value.startswith(('http://', 'https://')):
        match = re.match(r'^[a-z]+://[^/]+(/.*)$', value)
        return match.group(1) if match else None
    return value.split('?', 1)[0]


def _evidence_paths(tool):
    return [item.get('path') for item in (tool.get('evidence') or []) if isinstance(item, dict)]


def _tool_query_pairs(tool):
    """Literal query parameters recorded on a catalog tool (e.g. method=AddXxx)."""
    query = (tool.get('request') or {}).get('query') or {}
    pairs = {}
    for key, spec in query.items():
        if isinstance(spec, dict) and isinstance(spec.get('literal'), str):
            pairs[key] = spec['literal']
    return pairs


def _path_matches(catalog_path, source_path):
    if not catalog_path or not source_path:
        return False
    if catalog_path == source_path:
        return True
    # Source code often uses the axios baseURL-relative path (`/spaces/create`),
    # while the catalog records the resolved path (`/api/spaces/create`).
    return catalog_path.endswith(source_path) or source_path.endswith(catalog_path)


def _find_tool(catalog, path, method, preferred_source=None, query=None):
    candidates = [tool for tool in catalog.get('tools') or []
                  if _path_matches(_request_path(tool), path) and
                  str((tool.get('request') or {}).get('method', '')).upper() == method]
    if not candidates:
        return None
    pool = candidates
    if query:
        # Servlet-dispatch projects share one path across operations
        # (/XxxServlet with method=AddXxx / method=XxxList). A tool whose
        # literal query names a different operation actively conflicts; a
        # matching literal wins; tools without literal query stay neutral.
        def matches(tool):
            pairs = _tool_query_pairs(tool)
            return [key for key in query if key in pairs and pairs[key] == query[key]]

        exact = [tool for tool in candidates if matches(tool)]
        bare = [tool for tool in candidates if not _tool_query_pairs(tool)]
        if not exact and not bare:
            return None  # every candidate records a different operation
        pool = exact or bare
    if preferred_source:
        preferred = [tool for tool in pool if preferred_source in _evidence_paths(tool)]
        if preferred:
            return preferred[0]
    return pool[0]


def _singular(word):
    if word.endswith('ies') and len(word) > 3:
        return word[:-3] + 'y'
    if word.endswith('ses') and len(word) > 3:
        return word[:-2]
    if word.endswith('s') and not word.endswith('ss'):
        return word[:-1]
    return word


def _capability_id(app_id, path, action=None):
    segments = [part for part in (path or '').strip('/').split('/') if part and part != 'api']
    if action is None:
        action = segments[-1] if segments else 'unknown'
        resource = segments[-2] if len(segments) >= 2 else 'resource'
    else:
        # Servlet dispatch: the query parameter carries the action
        # (/XxxServlet?method=AddXxx -> resource XxxServlet, action AddXxx).
        resource = segments[-1] if segments else 'resource'
    if action in ('create', 'update', 'delete', 'remove', 'add', 'store', 'save', 'info'):
        resource = _singular(resource)
    return f'{app_id}.{resource}.{action}'


def _page_type(component_path):
    path = component_path
    marker = 'apps/client/src/'
    if marker in path:
        path = path.split(marker, 1)[1]
    for suffix in ('.tsx', '.ts', '.jsx', '.js'):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
    return path


def _readback_argument(read_tool):
    schema = (read_tool or {}).get('inputSchema') or {}
    required = schema.get('required') or []
    properties = schema.get('properties') or {}
    for name in required:
        if name in properties:
            return name
    for name in properties:
        if 'id' in name.lower():
            return name
    return None


def _field_schema(field):
    schema = dict(field.get('schema') or {'type': 'string'})
    if field.get('normalization'):
        schema['x-normalization'] = list(field['normalization'])
    return schema


def _evidence(evidence_id, kind, path, symbols, evidence, source_sha256):
    item = {'id': evidence_id, 'kind': kind, 'path': path, 'symbols': symbols}
    if evidence:
        item['location'] = {'start': evidence.get('start'), 'end': evidence.get('end'), 'offset': evidence.get('offset')}
    if path in source_sha256:
        item['sha256'] = source_sha256[path]
    return item


def build_runtime_contract(sources, catalog, analysis=None, *, app_id, app_version=None,
                           source_revision=None, compiler_revision='unknown',
                           capability_id=None, only_component=None):
    forms = analyze_forms(sources)
    source_sha256 = dict(forms.get('source_sha256') or {})
    if isinstance(analysis, dict):
        source_sha256.update(analysis.get('source_sha256') or {})
    selected = [item for item in forms.get('contracts') or []
                if item.get('submit', {}).get('request') and
                (not only_component or only_component in item.get('component', {}).get('path', ''))]
    evidence = []
    evidence_ids = set()

    def add_evidence(evidence_id, kind, path, symbols, location=None):
        if evidence_id in evidence_ids:
            return evidence_id
        evidence_ids.add(evidence_id)
        evidence.append(_evidence(evidence_id, kind, path, symbols, location, source_sha256))
        return evidence_id

    capabilities = []
    catalog_notes = []
    selected_paths = set()
    for form in selected:
        component = form.get('component') or {}
        component_path = component.get('path') or ''
        selected_paths.add(component_path)
        submit = form.get('submit') or {}
        request = submit.get('request') or {}
        service_source = (request.get('evidence') or {}).get('path')
        create_tool = _find_tool(catalog, request.get('path'), request.get('method') or 'POST', service_source,
                                 query=request.get('query') or None)
        if create_tool is None:
            catalog_notes.append({'code': 'catalog_tool_not_matched', 'path': component_path,
                                  'request': (request.get('method') or 'POST') + ' ' + str(request.get('path')),
                                  **({'query': request.get('query')} if request.get('query') else {})})
            continue
        readback_choice = None
        read_tool = None
        for candidate in submit.get('readback_candidates') or []:
            found = _find_tool(catalog, candidate.get('path'), candidate.get('method') or 'POST',
                               (candidate.get('evidence') or {}).get('path'),
                               query=candidate.get('query') or None)
            if found is not None:
                readback_choice, read_tool = candidate, found
                break
        dispatch_action = (request.get('query') or {}).get('method')
        cap_id = capability_id or _capability_id(app_id, request.get('path'),
                                                 action=dispatch_action if isinstance(dispatch_action, str) else None)
        form_evidence = add_evidence('form', 'source', component_path,
                                     [component.get('name'), form.get('schema_var'), 'useForm', 'onSubmit'],
                                     component.get('evidence'))
        schema_evidence = add_evidence('form-schema', 'source', component_path,
                                       [form.get('schema_var')], form.get('schema_evidence'))
        submit_evidence = add_evidence('submit', 'source', component_path,
                                       [submit.get('handler'), submit.get('mutation_hook')], submit.get('evidence'))
        initial_evidence = add_evidence('initial-values', 'source', component_path,
                                        ['initialValues'], form.get('initial_evidence'))
        derivation_refs = []
        derivations = []
        for derivation in form.get('derivations') or []:
            function_ref = derivation.get('function_ref')
            function_evidence = derivation.get('function_evidence') or {}
            fn_id = add_evidence('derivation-function', 'source', function_evidence.get('path') or component_path,
                                 [function_ref], function_evidence)
            call_id = add_evidence('derivation-call', 'source', component_path,
                                   ['setFieldValue', derivation.get('field')], derivation.get('evidence'))
            derivation_refs.extend([fn_id, call_id])
            derivations.append({
                'output': derivation.get('field'),
                'inputs': derivation.get('inputs') or [],
                'function_ref': function_ref,
                'evidence_refs': [fn_id, call_id],
                'resolution': derivation.get('resolution') or 'unknown',
                'validation': 'not_run',
                'requires_output_validation': True,
                'human_override_handling': 'reconcile_current_native_state_before_recomputing',
            })
        create_ref = add_evidence('create-request', 'source', service_source,
                                  [submit.get('service_function')], request.get('evidence'))
        readback_ref = None
        if readback_choice and read_tool:
            readback_ref = add_evidence('readback-request', 'source',
                                        (readback_choice.get('evidence') or {}).get('path'),
                                        [readback_choice.get('service_function')], readback_choice.get('evidence'))
        fields = form.get('fields') or {}
        field_names = list(fields)
        required = [name for name in form.get('required') or [] if name in fields]
        initial_values = form.get('initial_values') or {}
        defaults = {}
        for name, value in initial_values.items():
            if name in fields:
                defaults[name] = {
                    'value': value,
                    'origin': 'ui_initial_value',
                    'task_acceptability': 'runtime_decision',
                    'evidence_refs': [initial_evidence],
                }
        normalization = {name: list(fields[name].get('normalization') or [])
                         for name in fields if fields[name].get('normalization')}
        derivation_fields = {item.get('output') for item in derivations}
        input_sources = {}
        for name in field_names:
            sources = ['user_query', 'current_draft']
            if name in derivation_fields:
                sources.append('native_derivation')
            elif name in defaults:
                sources.append('ui_default')
            input_sources[name] = sources
        patch_schema = {
            'type': 'object',
            'properties': {name: {'type': (fields[name].get('schema') or {}).get('type', 'string')} for name in fields},
            'required': required,
            'additionalProperties': False,
        }
        validated_schema = {
            'type': 'object',
            'properties': {name: _field_schema(fields[name]) for name in fields},
            'required': required,
            'additionalProperties': False,
        }
        controls = {item.get('field'): item for item in (form.get('controls') or []) if item.get('field')}

        def control_selector(name):
            # EasyUI inputs usually carry an id distinct from the field name
            # (#add_studentList for name="studentid"); fall back to #name.
            explicit = (controls.get(name) or {}).get('selector')
            return explicit or '#' + name

        input_bindings = []
        for name in field_names:
            control = controls.get(name) or {}
            control_evidence = None
            if control:
                control_evidence = add_evidence('form-control-' + name, 'source', component_path,
                                                [name, control.get('element') or ''], control.get('evidence'))
            selector = control_selector(name) if control else None
            input_bindings.append({
                'parameter_path': cap_id + '.' + name,
                'field_key': name,
                'selector': selector,
                'value_type': (fields[name].get('schema') or {}).get('type', 'string'),
                'read_source': 'form_state.' + name,
                'write_source': 'native_form_state',
                'required': name in required,
                'user_edit_policy': 'editable',
                'evidence_refs': [item for item in (control_evidence, form_evidence) if item],
                'resolution': 'static_candidate',
            })
        control_ids = [item.get('field') for item in (form.get('controls') or []) if item.get('field')]
        form_selector = None
        if control_ids:
            form_selector = 'form' + ''.join(':has(' + control_selector(str(value)) + ')' for value in control_ids)
        read_arg = _readback_argument(read_tool)
        read_path = (readback_choice or {}).get('path')
        pointer_candidates = ['/structuredContent/data/data/id', '/structuredContent/data/id']
        record_candidates = ['/structuredContent/data/data', '/structuredContent/data']
        human_surface = {
            'page_type': _page_type(component_path),
            'component': component_path,
            'submit_path': {
                'handler': submit.get('handler'),
                'mutation_hook': submit.get('mutation_hook'),
                'payload_fields': submit.get('payload_fields') or [],
            },
            'form_candidate': {
                'selector': form_selector,
                'method': (request.get('method') or 'POST').lower(),
                'action_path': _request_path(create_tool),
                'source_action_path': request.get('path'),
                'resolution': 'static_candidate',
                'validation': 'not_run',
                'live_discovery_required': True,
                'evidence_refs': [form_evidence],
            },
            'controls': [{'field': item.get('field'), 'selector': control_selector(str(item.get('field'))),
                          'element': item.get('element'), 'required_attribute': bool(item.get('required_attribute')),
                          'label_present': bool(item.get('label_present'))}
                         for item in (form.get('controls') or [])],
            'binding_status': 'source_located',
            'adapter_artifact': None,
            'validation': 'not_run',
            'evidence_refs': [form_evidence, schema_evidence, submit_evidence],
        }
        effects = {
            'http_create': {
                'tool_ref': create_tool.get('name'),
                'effect_class': 'commit_write',
                'origin': 'source',
                'evidence_refs': [create_ref, submit_evidence],
                'validation': 'not_run',
            },
            'read_by_id': {
                'tool_ref': read_tool.get('name') if read_tool else None,
                'effect_class': 'read',
                'origin': 'source',
                'evidence_refs': [readback_ref] if readback_ref else [],
                'validation': 'not_run',
            },
            'native_submit': {'resolution': 'unknown', 'resolver_ref': None},
        }
        unresolved = [
            'Native draft read/write binding and live form instance are not generated (analysis_only)',
            'Native submission, human takeover and handoff are not implemented',
            'MCP result pointers and readback are candidate paths, not live-verified',
            'Human submit correlation is not implemented',
            'Settlement, cancellation and idempotency are unknown',
        ]
        if read_tool is None:
            unresolved.append('No readback tool was matched for this create path')
        if read_arg is None:
            unresolved.append('Readback ID argument is unknown')
        unresolved.extend(form.get('unresolved') or [])
        capability = {
            'capability_id': cap_id,
            'catalog_refs': {
                'http_create': create_tool.get('name'),
                'read_by_id': read_tool.get('name') if read_tool else None,
            },
            'required_inputs_by_phase': {'prepare': [], 'edit': [], 'commit': required},
            'patch_schema': patch_schema,
            'patch_omission_semantics': 'not_applicable_for_create' if request.get('path', '').endswith('/create') else 'unknown',
            'normalization': normalization,
            'validated_draft_schema': validated_schema,
            'input_sources': input_sources,
            'defaults': defaults,
            'derivations': derivations,
            'human_surface': human_surface,
            'input_bindings': input_bindings,
            'live_discovery_required': [
                'current page URL and unique live form instance',
                'field selectors/availability in the rendered page',
                'native form model access for controlled inputs',
                'authenticated principal/scope',
                'official readback request and receipt DOM',
                'native submit and in-flight/settlement behavior',
            ],
            'context': {
                'needed_facts': ['current_authenticated_scope', 'current_form_instance'],
                'resolution': 'unknown',
                'resolver_ref': None,
            },
            'effects': effects,
            'readback': {
                'pointer_base': 'mcp_tools_call_result',
                'created_id_pointer': None,
                'created_id_pointer_candidates': pointer_candidates,
                'record_pointer_candidates': record_candidates,
                'query_tool_ref': read_tool.get('name') if read_tool else None,
                'query_id_argument': read_arg,
                'query_path': _request_path(read_tool) if read_tool else None,
                'source_query_path': read_path,
                'compare_fields': ['id'] + field_names,
                'resolution': 'unknown',
                'validation': 'not_run',
                'human_submit_correlation': {'resolution': 'unknown', 'resolver_ref': None},
            },
            'settlement': {'resolution': 'unknown', 'resolver_ref': None},
            'idempotency': {'resolution': 'unknown', 'supported': None},
            'cancellation': {'resolution': 'unknown', 'can_undo_applied_write': None},
            'unresolved': unresolved,
        }
        capabilities.append(capability)
    diagnostics = [item for item in (forms.get('diagnostics') or [])
                   if item.get('path') in selected_paths] + catalog_notes
    return {
        'schema': SCHEMA,
        'schema_version': SCHEMA_VERSION,
        'app_id': app_id,
        'app_version': app_version,
        'source_revision': source_revision or app_version or 'unknown',
        'compiler_revision': compiler_revision,
        'contract_revision': CONTRACT_REVISION,
        'delivery_level': DELIVERY_LEVEL,
        'capabilities': capabilities,
        'evidence': evidence,
        'limitations': [
            'Source-only analysis; no browser, runtime adapter or live acceptance was run.',
            'Native page state, human takeover, settlement and server-side constraints remain unresolved.',
            'HTTP/tool success is not treated as business completion or native GUI synchronization.',
        ],
        'analysis': {'form_contracts': len(forms.get('contracts') or []),
                     'selected_form_contracts': len(selected),
                     'diagnostics': diagnostics},
    }


def _default_compiler_revision():
    # Vendored compiler: identity must follow implementation bytes, not the
    # enclosing repository's commit (which also contains docs and examples).
    import hashlib
    root = Path(__file__).resolve().parent.parent
    digest = hashlib.sha256()
    files = list((root / 'fcompiler').glob('*.py'))
    files += list((root / 'fcompiler/runtime_js').glob('*.js'))
    files += list((root / 'analyzer/src').glob('*.mjs'))
    files += [root / 'analyzer/package-lock.json']
    for path in sorted(files, key=lambda p: p.relative_to(root).as_posix()):
        digest.update(path.relative_to(root).as_posix().encode() + b'\0')
        digest.update(path.read_bytes().replace(b'\r\n', b'\n') + b'\0')
    return 'sha256:' + digest.hexdigest()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--catalog', required=True)
    parser.add_argument('--analysis', help='existing analysis.json; used for source hashes when provided')
    parser.add_argument('--out', required=True)
    parser.add_argument('--app-id')
    parser.add_argument('--app-version')
    parser.add_argument('--source-revision')
    parser.add_argument('--compiler-revision')
    parser.add_argument('--capability-id')
    parser.add_argument('--only-component', help='only emit components whose path contains this substring')
    args = parser.parse_args(argv)
    sources, _skipped = collect_sources(args.source)
    catalog = json.loads(Path(args.catalog).read_text(encoding='utf-8'))
    analysis = json.loads(Path(args.analysis).read_text(encoding='utf-8')) if args.analysis else None
    contract = build_runtime_contract(
        sources, catalog, analysis,
        app_id=args.app_id or Path(args.source).resolve().name,
        app_version=args.app_version,
        source_revision=args.source_revision,
        compiler_revision=args.compiler_revision or _default_compiler_revision(),
        capability_id=args.capability_id,
        only_component=args.only_component,
    )
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(contract, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'delivery_level': contract['delivery_level'],
                      'capabilities': [item['capability_id'] for item in contract['capabilities']],
                      'out': str(out)}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
