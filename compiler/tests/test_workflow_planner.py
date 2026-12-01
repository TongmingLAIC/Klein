"""Model-driven workflow planning: validation, repairs and failure handling."""
import json
import unittest

from fcompiler.workflow_planner import WorkflowPlanner, WorkflowPlanningError


def catalog():
    return {'tools': [
        {'name': 'post_search', 'description': 'Search records', 'inputSchema': {
            'type': 'object', 'properties': {'keyword': {'type': 'string'}}, 'required': ['keyword']}},
        {'name': 'get_item', 'description': 'Read one record', 'inputSchema': {
            'type': 'object', 'properties': {'id': {'type': 'number'}}, 'required': ['id']}},
    ]}


def workflow_args(**overrides):
    value = {
        'task': 'find and verify',
        'params': {'type': 'object', 'properties': {}},
        'steps': [
            {'id': 'search', 'tool': 'post_search', 'arguments': {'keyword': 'demo'}},
            {'id': 'read', 'tool': 'get_item', 'arguments': {'id': '{{ steps.search.data.id }}'}},
        ],
        'final': {'inspect': '/records'},
    }
    value.update(overrides)
    return value


def reply(arguments, call_id='call_1'):
    return {'role': 'assistant', 'content': None, 'tool_calls': [
        {'id': call_id, 'type': 'function', 'function': {'name': 'create_workflow', 'arguments': json.dumps(arguments)}}]}


class StubModel:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def complete(self, messages, tools, **kwargs):
        self.calls.append({'messages': messages, 'tools': tools, 'tool_choice': kwargs.get('tool_choice')})
        return self.replies.pop(0)


class WorkflowPlannerTest(unittest.TestCase):
    def test_valid_plan_is_returned_after_one_attempt(self):
        model = StubModel([reply(workflow_args())])
        result = WorkflowPlanner(model, catalog()).plan('find and verify')
        self.assertEqual(len(result['workflow']['steps']), 2)
        self.assertEqual(len(result['attempts']), 1)
        self.assertEqual(result['attempts'][0]['problems'], [])
        self.assertEqual(result['model_calls'], 1)

    def test_invalid_plan_is_repaired_with_problem_feedback(self):
        bad = workflow_args(steps=[{'id': 'a', 'tool': 'invented_tool', 'arguments': {}}])
        model = StubModel([reply(bad), reply(workflow_args(), 'call_2')])
        result = WorkflowPlanner(model, catalog(), max_repairs=2).plan('find and verify')
        self.assertEqual(len(result['attempts']), 2)
        self.assertTrue(any('must name a catalog tool' in problem for problem in result['attempts'][0]['problems']))
        self.assertEqual(result['attempts'][1]['problems'], [])
        self.assertEqual(len(model.calls), 2)
        repair_messages = json.dumps(model.calls[1]['messages'], ensure_ascii=False)
        self.assertIn('Workflow validation failed', repair_messages)

    def test_exhausted_repairs_raise_planning_error(self):
        bad = reply(workflow_args(steps=[{'id': 'a', 'tool': 'invented_tool', 'arguments': {}}]))
        model = StubModel([bad, bad, bad])
        with self.assertRaises(WorkflowPlanningError):
            WorkflowPlanner(model, catalog(), max_repairs=1).plan('find and verify')

    def test_missing_tool_call_consumes_an_attempt(self):
        model = StubModel([{'role': 'assistant', 'content': 'no plan'},
                           reply(workflow_args(), 'call_2')])
        result = WorkflowPlanner(model, catalog(), max_repairs=1).plan('find and verify')
        self.assertEqual(len(result['attempts']), 2)
        self.assertTrue(any('expected exactly one create_workflow' in problem
                            for problem in result['attempts'][0]['problems']))

    def test_undeclared_parameter_is_repaired(self):
        bad = workflow_args(steps=[{'id': 'a', 'tool': 'post_search', 'arguments': {'keyword': '{{ params.missing }}'}}])
        model = StubModel([reply(bad), reply(workflow_args(), 'call_2')])
        result = WorkflowPlanner(model, catalog()).plan('find and verify')
        self.assertTrue(any('undeclared parameter' in problem for problem in result['attempts'][0]['problems']))

    def test_empty_task_is_rejected(self):
        with self.assertRaises(WorkflowPlanningError):
            WorkflowPlanner(StubModel([]), catalog()).plan('   ')

    def test_abbreviated_tool_names_are_resolved_to_unique_catalog_entries(self):
        hashed = {'tools': [
            {'name': 'post_search_1234567890_abcdef12', 'description': 'Search', 'inputSchema': {'type': 'object', 'properties': {}}},
            {'name': 'get_item_9876543210_1234abcd', 'description': 'Read', 'inputSchema': {'type': 'object', 'properties': {}}},
        ]}
        args = {'task': 'find', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'a', 'tool': 'post_search_1234567890_abcdef12', 'arguments': {}},
            {'id': 'b', 'tool': 'post_search', 'arguments': {}},
            {'id': 'c', 'tool': 'get_item_9876543210_1234abcd', 'arguments': {}},
        ]}
        model = StubModel([reply(args)])
        result = WorkflowPlanner(model, hashed).plan('find')
        tools = [step['tool'] for step in result['workflow']['steps']]
        self.assertEqual(tools[1], 'post_search_1234567890_abcdef12')
        self.assertEqual(result['attempts'][0]['normalized_tools'], {'post_search': 'post_search_1234567890_abcdef12'})

    def test_repair_step_replaces_one_failed_step_with_known_data(self):
        replacement = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'create', 'tool': 'post_search',
             'arguments': {'keyword': '{{ steps.search.data.items[0].name }}'}},
        ]}
        model = StubModel([reply(replacement)])
        planner = WorkflowPlanner(model, catalog())
        result = planner.repair_step('find and verify', workflow_args(), {'id': 'create', 'tool': 'post_search'},
                                     'HTTP 400 missing field',
                                     [{'id': 'search', 'tool': 'post_search', 'isError': False,
                                       'data': {'items': [{'name': 'demo'}]}}],
                                     known_steps={'search'})
        self.assertEqual(result['step']['id'], 'create')
        self.assertEqual(result['step']['arguments']['keyword'], '{{ steps.search.data.items[0].name }}')
        prompt = json.dumps(model.calls[0]['messages'], ensure_ascii=False)
        self.assertIn('failed_step', prompt)
        self.assertIn('HTTP 400 missing field', prompt)

    def test_repair_step_must_keep_the_failed_step_id(self):
        bad = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'other', 'tool': 'post_search', 'arguments': {'keyword': 'x'}}]}
        good = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'create', 'tool': 'post_search', 'arguments': {'keyword': 'x'}}]}
        model = StubModel([reply(bad), reply(good, 'call_2')])
        result = WorkflowPlanner(model, catalog()).repair_step(
            'find and verify', workflow_args(), {'id': 'create', 'tool': 'post_search'}, 'boom', [],
            known_steps=set())
        self.assertTrue(any('keep id' in problem for problem in result['attempts'][0]['problems']))
        self.assertEqual(result['step']['id'], 'create')

    def test_repair_step_rejects_missing_result_paths(self):
        bad = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'create', 'tool': 'post_search',
             'arguments': {'keyword': '{{ steps.search.data.results[0].name }}'}}]}
        good = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}}, 'steps': [
            {'id': 'create', 'tool': 'post_search',
             'arguments': {'keyword': '{{ steps.search.data.items[0].name }}'}}]}
        model = StubModel([reply(bad), reply(good, 'call_2')])
        result = WorkflowPlanner(model, catalog()).repair_step(
            'find and verify', workflow_args(), {'id': 'create', 'tool': 'post_search'}, 'boom',
            [{'id': 'search', 'tool': 'post_search', 'isError': False, 'data': {'items': [{'name': 'demo'}]}}],
            known_steps={'search'})
        self.assertTrue(any('missing result path' in problem for problem in result['attempts'][0]['problems']))

    def test_unsolicited_params_are_rejected_until_inlined(self):
        with_params = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {'date': {}}},
                       'steps': [{'id': 'search', 'tool': 'post_search',
                                  'arguments': {'keyword': '{{ params.date }}'}}]}
        model = StubModel([reply(with_params)])
        with self.assertRaises(WorkflowPlanningError) as caught:
            WorkflowPlanner(model, catalog(), max_repairs=0).plan('find and verify')
        self.assertIn('declares params', str(caught.exception))

    def test_unknown_argument_keys_are_rejected(self):
        bad = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}},
               'steps': [{'id': 'a', 'tool': 'post_search', 'arguments': {'not_in_schema': 1}}]}
        model = StubModel([reply(bad)])
        with self.assertRaises(WorkflowPlanningError) as caught:
            WorkflowPlanner(model, catalog(), max_repairs=0).plan('find and verify')
        self.assertIn('not in the tool schema', str(caught.exception))

    def test_string_step_arguments_are_reported_not_crashing(self):
        bad = workflow_args(steps=[
            {'id': 'search', 'tool': 'post_search', 'arguments': json.dumps({'keyword': 'demo'})}])
        model = StubModel([reply(bad), reply(workflow_args(), 'call_2')])
        result = WorkflowPlanner(model, catalog()).plan('find and verify')
        self.assertTrue(any('arguments must be an object' in problem
                            for problem in result['attempts'][0]['problems']))
        self.assertEqual(result['attempts'][1]['problems'], [])

    def test_transport_envelope_repair_is_not_a_validation_failure(self):
        wrapped = {'arguments': workflow_args()}
        model = StubModel([{'role': 'assistant', 'content': None, 'tool_calls': [
            {'id': 'call_1', 'type': 'function', 'function': {'name': 'create_workflow',
             'arguments': json.dumps(wrapped)}}]}])
        result = WorkflowPlanner(model, catalog()).plan('find and verify')
        self.assertEqual(len(result['workflow']['steps']), 2)
        self.assertTrue(result['attempts'][0]['transport_repairs'])
        self.assertEqual(result['attempts'][0]['problems'], [])

    def test_catalog_cards_are_sent_to_the_model(self):
        model = StubModel([reply(workflow_args())])
        WorkflowPlanner(model, catalog()).plan('find and verify')
        user = model.calls[0]['messages'][1]['content']
        self.assertIn('post_search', user)
        self.assertIn('get_item', user)
        self.assertEqual(model.calls[0]['tools'][0]['function']['name'], 'create_workflow')

    def test_plan_and_repair_attempts_have_independent_counts_and_snapshots(self):
        replacement = {'task': 'find and verify', 'params': {'type': 'object', 'properties': {}},
                       'steps': [{'id': 'read', 'tool': 'get_item', 'arguments': {'id': 7}}]}
        model = StubModel([reply(workflow_args()), reply(replacement), reply(replacement)])
        planner = WorkflowPlanner(model, catalog())
        initial = planner.plan('find and verify')
        first = planner.repair_step('find and verify', initial['workflow'],
            {'id': 'read', 'tool': 'get_item'}, 'missing input', [], known_steps=set())
        second = planner.repair_step('find and verify', initial['workflow'],
            {'id': 'read', 'tool': 'get_item'}, 'missing input', [], known_steps=set())
        self.assertEqual([len(r['attempts']) for r in [initial, first, second]], [1, 1, 1])
        self.assertEqual(sum(r['model_calls'] for r in [initial, first, second]), len(model.calls))


if __name__ == '__main__':
    unittest.main()
