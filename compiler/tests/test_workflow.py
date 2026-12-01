"""Declarative workflow validation, template binding and deterministic execution."""
import json
import unittest

from fcompiler.workflow import (WorkflowBindingError, WorkflowError, WorkflowExecutor,
                                parse_tool_result, render, require_workflow,
                                resolve_path, validate_workflow)


def catalog(*names):
    return {'tools': [{'name': name, 'description': name, 'inputSchema': {'type': 'object', 'properties': {}}}
                      for name in names]}


def workflow(steps, final=None, params=None):
    value = {'schema': 'fcompiler.workflow/1', 'task': 'demo', 'params': params or {'type': 'object', 'properties': {}},
             'steps': steps}
    if final is not None:
        value['final'] = final
    return value


class StubClient:
    def __init__(self, results):
        self.results = list(results)
        self.calls = []

    def request(self, method, params=None):
        self.calls.append((method, params))
        if method != 'tools/call':
            raise AssertionError('unexpected method: ' + method)
        item = self.results.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


def tool_result(payload):
    return {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'isError': False}


class WorkflowValidationTest(unittest.TestCase):
    def test_valid_plan_with_step_binding_and_final_page(self):
        plan = workflow([
            {'id': 'search', 'tool': 'post_search', 'arguments': {'keyword': '{{ params.name }}'}},
            {'id': 'read', 'tool': 'get_item', 'arguments': {'id': '{{ steps.search.data.id }}'}},
        ], final={'inspect': '/calendar'}, params={'type': 'object', 'properties': {'name': {}}, 'required': ['name']})
        self.assertEqual(validate_workflow(plan, catalog('post_search', 'get_item')), [])

    def test_unknown_tool_and_bad_bindings_are_reported(self):
        plan = workflow([
            {'id': 'a', 'tool': 'missing_tool', 'arguments': {'value': '{{ params.nope }}'}},
            {'id': 'b', 'tool': 'get_item', 'arguments': {'id': '{{ steps.later.data.id }}'}},
            {'id': 'a', 'tool': 'get_item', 'arguments': {}},
        ], final={'inspect': 'calendar'})
        problems = ' '.join(validate_workflow(plan, catalog('get_item')))
        self.assertIn('must name a catalog tool', problems)
        self.assertIn('undeclared parameter', problems)
        self.assertIn('not defined earlier', problems)
        self.assertIn('duplicate step id', problems)
        self.assertIn('final.inspect', problems)

    def test_known_steps_can_be_referenced_but_not_reused(self):
        plan = workflow([
            {'id': 'fix', 'tool': 'post_fix', 'arguments': {'id': '{{ steps.search.data.id }}'}},
        ])
        self.assertEqual(validate_workflow(plan, catalog('post_fix'), known_steps={'search'}), [])
        reuse = workflow([{'id': 'search', 'tool': 'search', 'arguments': {}}])
        problems = ' '.join(validate_workflow(reuse, catalog('search'), known_steps={'search'}))
        self.assertIn('already executed', problems)

    def test_step_count_limit_is_enforced(self):
        plan = workflow([{'id': 's' + str(i), 'tool': 'get_item', 'arguments': {}} for i in range(5)])
        problems = validate_workflow(plan, catalog('get_item'), max_steps=3)
        self.assertTrue(any('at most 3 steps' in problem for problem in problems))

    def test_require_workflow_raises_with_all_problems(self):
        with self.assertRaises(WorkflowError):
            require_workflow(workflow([{'id': 'a', 'tool': 'nope', 'arguments': {}}]), catalog())


class WorkflowBindingTest(unittest.TestCase):
    def test_whole_template_keeps_the_referenced_type(self):
        context = {'params': {'limit': 5}, 'steps': {'find': {'data': {'items': [{'id': 7}]}}}}
        self.assertEqual(render('{{ params.limit }}', context), 5)
        self.assertEqual(render({'id': '{{ steps.find.data.items[0].id }}'}, context), {'id': 7})

    def test_embedded_templates_are_interpolated(self):
        context = {'params': {'name': 'demo'}, 'steps': {}}
        self.assertEqual(render('/api/{{ params.name }}/x', context), '/api/demo/x')

    def test_data_envelope_is_tolerated_in_both_spellings(self):
        context = {'params': {}, 'steps': {'find': {'data': {'data': [{'id': 7}]}}}}
        self.assertEqual(resolve_path(context, 'steps.find.data.0.id'), 7)
        self.assertEqual(resolve_path(context, 'steps.find.data.data.0.id'), 7)
        self.assertEqual(render('{{ steps.find.data.0.id }}', context), 7)

    def test_unresolved_binding_raises(self):
        with self.assertRaises(WorkflowBindingError):
            resolve_path({'params': {}}, 'steps.missing.data.id')

    def test_tool_result_parsing(self):
        parsed = parse_tool_result(tool_result({'id': 3, 'name': 'x'}))
        self.assertFalse(parsed['isError'])
        self.assertEqual(parsed['data'], {'id': 3, 'name': 'x'})
        error = parse_tool_result({'content': [{'type': 'text', 'text': 'HTTP 400'}], 'isError': True})
        self.assertTrue(error['isError'])
        self.assertEqual(error['text'], 'HTTP 400')

    def test_plain_text_result_stays_text(self):
        parsed = parse_tool_result({'content': [{'type': 'text', 'text': 'not json'}], 'isError': False})
        self.assertEqual(parsed['data'], 'not json')


class WorkflowExecutorTest(unittest.TestCase):
    def test_executor_binds_runtime_ids_and_inspects_final_page(self):
        plan = workflow([
            {'id': 'search', 'tool': 'post_search', 'arguments': {'keyword': 'demo'}},
            {'id': 'read', 'tool': 'get_item', 'arguments': {'id': '{{ steps.search.data.id }}'}},
        ], final={'inspect': '/calendar'})
        client = StubClient([
            tool_result({'id': 42}),
            tool_result({'id': 42, 'verified': True}),
            tool_result({'url': '/calendar', 'text': 'Calendar'}),
        ])
        execution = WorkflowExecutor(client, catalog('post_search', 'get_item'), plan).run()
        self.assertEqual(execution['status'], 'finished')
        self.assertEqual(execution['tool_calls'], 3)
        self.assertEqual(client.calls[1][1]['arguments'], {'id': 42})
        self.assertEqual(client.calls[2][1]['name'], 'inspect_application_page')
        self.assertEqual(execution['steps'][-1]['id'], 'final_inspect')

    def test_executor_stops_on_tool_error_by_default(self):
        plan = workflow([
            {'id': 'write', 'tool': 'post_write', 'arguments': {}},
            {'id': 'read', 'tool': 'get_item', 'arguments': {}},
        ])
        client = StubClient([{'content': [{'type': 'text', 'text': 'HTTP 400 bad'}], 'isError': True}])
        execution = WorkflowExecutor(client, catalog('post_write', 'get_item'), plan).run()
        self.assertEqual(execution['status'], 'failed')
        self.assertEqual(len(execution['steps']), 1)
        self.assertEqual(len(client.calls), 1)

    def test_on_error_continue_allows_later_steps(self):
        plan = workflow([
            {'id': 'optional', 'tool': 'post_write', 'arguments': {}, 'on_error': 'continue'},
            {'id': 'read', 'tool': 'get_item', 'arguments': {}},
        ])
        client = StubClient([
            {'content': [{'type': 'text', 'text': 'HTTP 500'}], 'isError': True},
            tool_result({'ok': True}),
        ])
        execution = WorkflowExecutor(client, catalog('post_write', 'get_item'), plan).run()
        self.assertEqual(execution['status'], 'finished')
        self.assertTrue(execution['steps'][0]['isError'])
        self.assertFalse(execution['steps'][1]['isError'])

    def test_run_steps_returns_failure_and_keeps_context_for_repair(self):
        plan = workflow([
            {'id': 'search', 'tool': 'post_search', 'arguments': {}},
            {'id': 'write', 'tool': 'post_write', 'arguments': {}},
        ], final={'inspect': '/calendar'})
        client = StubClient([
            tool_result({'id': 9}),
            {'content': [{'type': 'text', 'text': 'HTTP 400'}], 'isError': True},
            tool_result({'fixed': True}),
        ])
        executor = WorkflowExecutor(client, catalog('post_search', 'post_write'), plan)
        outcome = executor.run_steps(plan['steps'])
        self.assertEqual(outcome['status'], 'failed')
        self.assertEqual(outcome['failed_step']['id'], 'write')
        self.assertEqual(executor.context['steps']['search']['data'], {'id': 9})
        repaired = workflow([
            {'id': 'rewrite', 'tool': 'post_rewrite', 'arguments': {'id': '{{ steps.search.data.id }}'}},
        ])
        self.assertEqual(executor.run_steps(repaired['steps'])['status'], 'finished')
        self.assertEqual(client.calls[-1][1]['arguments'], {'id': 9})

    def test_executor_fills_declared_parameter_defaults(self):
        plan = workflow([
            {'id': 'read', 'tool': 'get_item', 'arguments': {'id': '{{ params.item_id }}'}},
        ], params={'type': 'object', 'properties': {'item_id': {'type': 'number', 'default': 7}}})
        client = StubClient([tool_result({'id': 7})])
        execution = WorkflowExecutor(client, catalog('get_item'), plan).run()
        self.assertEqual(execution['status'], 'finished')
        self.assertEqual(client.calls[0][1]['arguments'], {'id': 7})

    def test_mcp_transport_error_is_recorded(self):
        plan = workflow([{'id': 'a', 'tool': 'post_write', 'arguments': {}}])
        execution = WorkflowExecutor(StubClient([RuntimeError('server exited')]),
                                     catalog('post_write'), plan).run()
        self.assertEqual(execution['status'], 'failed')
        self.assertIn('MCP call failed', execution['error'])


if __name__ == '__main__':
    unittest.main()
