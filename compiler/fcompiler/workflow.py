"""Declarative workflows over a handler catalog, with a deterministic executor.

A workflow is compiled from the same catalog the MCP server exposes: every step
calls one handler (one HTTP request). The plan contains slots (``params``) and
references to earlier step results so identifiers observed at runtime are bound
without asking the model to guess them.  Nothing here calls a model or a browser;
the caller supplies an MCP-like client for execution.
"""
from __future__ import annotations

import copy
import json
import re
import time

WORKFLOW_SCHEMA = 'fcompiler.workflow/1'
DEFAULT_MAX_STEPS = 40
DEFAULT_MAX_TOOL_CALLS = 60

_TEMPLATE = re.compile(r'\{\{\s*([^{}]+?)\s*\}\}')
_PATH_TOKEN = re.compile(r'([^.\[\]]+)|\[(\d+)\]')
_STEP_ID = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,40}$')


class WorkflowError(ValueError):
    """A workflow plan is invalid or cannot be executed."""


class WorkflowBindingError(WorkflowError):
    """A template reference in the plan does not resolve against the run context."""


def _catalog_tools(catalog):
    tools = (catalog or {}).get('tools')
    if not isinstance(tools, list):
        raise WorkflowError('Catalog has no tools list')
    return {tool.get('name'): tool for tool in tools if isinstance(tool, dict) and isinstance(tool.get('name'), str)}


def _expressions(text):
    return [match.group(1).strip() for match in _TEMPLATE.finditer(text)]


def _iter_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_strings(item)


def resolve_path(context, expression):
    """Resolve a dot/index path such as ``steps.find.data.id`` against a context."""
    if not isinstance(expression, str) or not expression.strip():
        raise WorkflowBindingError('Empty workflow binding')
    tokens = []
    for match in _PATH_TOKEN.finditer(expression.strip()):
        tokens.append(int(match.group(2)) if match.group(2) is not None else match.group(1))
    if not tokens:
        raise WorkflowBindingError('Invalid workflow binding: ' + expression)
    current = context
    for token in tokens:
        # MCP tool results are wrapped in an envelope whose payload sits under
        # "data". Accept both `steps.x.data.0.id` and `steps.x.data.data.0.id` by
        # transparently skipping a lone data envelope when the next token is not
        # itself "data".
        while isinstance(current, dict) and set(current) == {'data'} and token != 'data':
            current = current['data']
        if isinstance(current, list) and isinstance(token, str) and token.isdigit():
            token = int(token)
        if isinstance(token, int):
            if not isinstance(current, list) or token >= len(current):
                raise WorkflowBindingError('Unresolved workflow binding: ' + expression)
            current = current[token]
        elif isinstance(current, dict) and token in current:
            current = current[token]
        else:
            raise WorkflowBindingError('Unresolved workflow binding: ' + expression)
    return current


def render(value, context):
    """Resolve templates inside a step argument structure.

    A string that is exactly one template keeps the referenced value's type
    (numbers, lists and objects can be bound directly); a template embedded in
    a longer string is interpolated as text.
    """
    if isinstance(value, str):
        whole = _TEMPLATE.fullmatch(value.strip())
        if whole:
            return resolve_path(context, whole.group(1))
        def replace(match):
            return str(resolve_path(context, match.group(1)))
        return _TEMPLATE.sub(replace, value)
    if isinstance(value, list):
        return [render(item, context) for item in value]
    if isinstance(value, dict):
        return {key: render(item, context) for key, item in value.items()}
    return value


def validate_workflow(workflow, catalog, *, max_steps=DEFAULT_MAX_STEPS, known_steps=None):
    """Return a list of client-facing problems; an empty list means the plan is executable.

    ``known_steps`` contains step ids that already ran in an earlier plan (used by
    execution repair): templates may reference them but new steps must not reuse
    those ids.
    """
    problems = []
    tools = _catalog_tools(catalog)
    known_steps = set(known_steps or ())
    if not isinstance(workflow, dict):
        return ['workflow must be a JSON object']
    if workflow.get('schema') not in (None, WORKFLOW_SCHEMA):
        problems.append('schema must be ' + WORKFLOW_SCHEMA)
    params = workflow.get('params', {})
    if not isinstance(params, dict):
        problems.append('params must be an object')
        params = {}
    properties = params.get('properties', {})
    if not isinstance(properties, dict):
        problems.append('params.properties must be an object')
        properties = {}
    steps = workflow.get('steps')
    if not isinstance(steps, list) or not steps:
        return problems + ['steps must be a non-empty array']
    if len(steps) > max_steps:
        problems.append('workflow must contain at most ' + str(max_steps) + ' steps')
    seen = set()
    for index, step in enumerate(steps):
        label = 'steps[' + str(index) + ']'
        if not isinstance(step, dict):
            problems.append(label + ' must be an object')
            continue
        step_id = step.get('id')
        if not isinstance(step_id, str) or not _STEP_ID.match(step_id):
            problems.append(label + '.id must be a short identifier')
        elif step_id in seen:
            problems.append('duplicate step id: ' + step_id)
        elif step_id in known_steps:
            problems.append('step id already executed; use a new id: ' + step_id)
        tool = step.get('tool')
        if not isinstance(tool, str) or tool not in tools:
            problems.append(label + '.tool must name a catalog tool' + (': ' + str(tool) if tool else ''))
        arguments = step.get('arguments')
        if not isinstance(arguments, dict):
            problems.append(label + '.arguments must be an object')
        on_error = step.get('on_error')
        if on_error not in (None, 'stop', 'continue'):
            problems.append(label + '.on_error must be stop or continue')
        annotation = step.get('element_id')
        if annotation is not None and not isinstance(annotation, str):
            problems.append(label + '.element_id must be a string when present')
        page_annotation = step.get('page')
        if page_annotation is not None and not isinstance(page_annotation, str):
            problems.append(label + '.page must be a string when present')
        if isinstance(arguments, dict):
            for text in _iter_strings(arguments):
                for expression in _expressions(text):
                    root = expression.split('.', 1)[0].strip()
                    if root == 'params':
                        name = expression.split('.', 1)[1].split('.', 1)[0] if '.' in expression else ''
                        if name not in properties:
                            problems.append(label + ' references undeclared parameter: ' + expression)
                    elif root == 'steps':
                        target = expression.split('.', 1)[1].split('.', 1)[0] if '.' in expression else ''
                        if target not in seen and target not in known_steps:
                            problems.append(label + ' references a step that is not defined earlier: ' + expression)
                    else:
                        problems.append(label + ' has an unsupported binding root: ' + expression)
        if isinstance(step_id, str):
            seen.add(step_id)
    final = workflow.get('final')
    if final is not None:
        if not isinstance(final, dict):
            problems.append('final must be an object')
        else:
            inspect = final.get('inspect')
            if not isinstance(inspect, str) or not inspect.startswith('/'):
                problems.append('final.inspect must be an application path')
    return problems


def require_workflow(workflow, catalog, *, max_steps=DEFAULT_MAX_STEPS, known_steps=None):
    problems = validate_workflow(workflow, catalog, max_steps=max_steps, known_steps=known_steps)
    if problems:
        raise WorkflowError('; '.join(problems))
    return workflow


def normalize_workflow(workflow, task):
    """Fill defaults and keep a stable schema so plans are comparable artifacts."""
    plan = copy.deepcopy(workflow)
    plan.setdefault('schema', WORKFLOW_SCHEMA)
    plan.setdefault('task', task)
    plan.setdefault('params', {'type': 'object', 'properties': {}, 'required': []})
    plan.setdefault('steps', [])
    return plan


def parse_tool_result(result):
    """Normalize an MCP tool result into a value that templates can reference."""
    if not isinstance(result, dict):
        return {'isError': False, 'data': result, 'text': json.dumps(result, ensure_ascii=False, default=str)}
    if result.get('isError'):
        content = result.get('content') or []
        text = '\n'.join(item.get('text', '') for item in content if isinstance(item, dict) and item.get('type') == 'text')
        return {'isError': True, 'data': None, 'text': text or str(result.get('message', 'tool error'))}
    content = result.get('content') or []
    text = '\n'.join(item.get('text', '') for item in content if isinstance(item, dict) and item.get('type') == 'text')
    data = None
    if 'structuredContent' in result:
        data = result.get('structuredContent')
    elif text:
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            data = text
    return {'isError': False, 'data': data, 'text': text}


class WorkflowExecutor:
    """Run validated workflow steps through an MCP-like client.

    ``client`` only needs ``request(method, params)``; the orchestrate CLI supplies
    an MCPClient pointed at the browser-backed server, tests supply a stub.

    The executor keeps its run context across ``run_steps`` calls so an execution
    repair can continue from a failed step using earlier observed values.
    """

    def __init__(self, client, catalog, workflow, params=None, *, max_tool_calls=DEFAULT_MAX_TOOL_CALLS,
                 max_steps=DEFAULT_MAX_STEPS, known_steps=None):
        self.client = client
        self.catalog = catalog
        self.workflow = require_workflow(workflow, catalog, max_steps=max_steps, known_steps=known_steps)
        supplied = params or {}
        defaults = {}
        for name, schema in ((workflow.get('params') or {}).get('properties') or {}).items():
            if isinstance(schema, dict) and 'default' in schema:
                defaults[name] = schema['default']
        self.params = {**defaults, **supplied}
        self.max_tool_calls = max_tool_calls
        self.records = []
        self.continued_errors = []
        self.calls = 0
        self.context = {'params': self.params, 'steps': {}}
        self.started = time.monotonic()

    def _call(self, tool, arguments):
        try:
            result = self.client.request('tools/call', {'name': tool, 'arguments': arguments})
        except (RuntimeError, TimeoutError, ValueError) as exc:
            return {'isError': True, 'data': None, 'text': 'MCP call failed: ' + str(exc)}
        return parse_tool_result(result)

    def run_steps(self, steps):
        """Execute steps in order; return failed-step information instead of raising."""
        for index, step in enumerate(steps):
            if self.calls >= self.max_tool_calls:
                return {'status': 'failed', 'failed_step': step, 'failed_index': index,
                        'error': 'tool call budget exhausted'}
            try:
                arguments = render(step.get('arguments', {}), self.context)
            except WorkflowBindingError as exc:
                self.calls += 1
                record = {'id': step['id'], 'tool': step['tool'], 'arguments': {}, 'isError': True, 'error': str(exc)}
                self.records.append(record)
                return {'status': 'failed', 'failed_step': step, 'failed_index': index, 'error': str(exc)}
            self.calls += 1
            parsed = self._call(step['tool'], arguments)
            self.context['steps'][step['id']] = parsed
            record = {'id': step['id'], 'tool': step['tool'], 'arguments': arguments,
                      'isError': bool(parsed.get('isError')), 'data': parsed.get('data'),
                      'text': parsed.get('text')}
            self.records.append(record)
            if parsed.get('isError'):
                if step.get('on_error') == 'continue':
                    self.continued_errors.append({'id': step['id'], 'tool': step['tool'],
                                                  'error': parsed.get('text') or 'tool error'})
                    continue
                return {'status': 'failed', 'failed_step': step, 'failed_index': index,
                        'error': parsed.get('text') or 'tool error', 'record': record}
        return {'status': 'finished'}

    def inspect(self, final=None):
        final = final if final is not None else (self.workflow.get('final') or {})
        path = (final or {}).get('inspect')
        if not isinstance(path, str):
            return {'status': 'finished'}
        if self.calls >= self.max_tool_calls:
            return {'status': 'failed', 'error': 'tool call budget exhausted before final inspection',
                    'failed_step': {'id': 'final_inspect', 'tool': 'inspect_application_page'}}
        self.calls += 1
        state = self._call('inspect_application_page', {'path': path})
        self.records.append({'id': 'final_inspect', 'tool': 'inspect_application_page',
                             'arguments': {'path': path}, 'isError': bool(state.get('isError')),
                             'data': state.get('data'), 'text': state.get('text')})
        if state.get('isError'):
            return {'status': 'failed', 'error': state.get('text') or 'final inspection failed',
                    'failed_step': {'id': 'final_inspect', 'tool': 'inspect_application_page'}}
        return {'status': 'finished'}

    def execution(self, result, *, repairs=None, workflow=None):
        status = result.get('status', 'failed')
        return {
            'schema': WORKFLOW_SCHEMA,
            'task': (workflow or self.workflow).get('task'),
            'status': status,
            'error': result.get('error', ''),
            'params': self.params,
            'steps': self.records,
            'errors': self.continued_errors,
            'partial': bool(self.continued_errors),
            'repairs': repairs or [],
            'tool_calls': self.calls,
            'final_page': ((workflow or self.workflow).get('final') or {}).get('inspect'),
            'elapsed_s': round(time.monotonic() - self.started, 3),
        }

    def run(self):
        """Execute the whole plan and leave the declared final page open."""
        outcome = self.run_steps(self.workflow['steps'])
        if outcome['status'] == 'finished':
            outcome = self.inspect()
        return self.execution(outcome)
