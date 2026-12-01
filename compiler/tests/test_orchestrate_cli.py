"""The public orchestrate interface: flags, key environment and workflow artifacts."""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]

CATALOG = {'tools': [
    {'name': 'post_search', 'description': 'Search records', 'inputSchema': {
        'type': 'object', 'properties': {'keyword': {'type': 'string'}}, 'required': ['keyword']}},
    {'name': 'get_item', 'description': 'Read one record', 'inputSchema': {
        'type': 'object', 'properties': {'id': {'type': 'number'}}, 'required': ['id']}},
]}

PLAN = {
    'task': 'find and verify',
    'params': {'type': 'object', 'properties': {}},
    'steps': [
        {'id': 'search', 'tool': 'post_search', 'arguments': {'keyword': 'demo'}},
        {'id': 'read', 'tool': 'get_item', 'arguments': {'id': '{{ steps.search.data.id }}'}},
    ],
    'final': {'inspect': '/records'},
}


class FakeModel:
    def __init__(self):
        self.requests = []
        model = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(length) or b'{}')
                model.requests.append({'path': self.path, 'authorization': self.headers.get('Authorization'), 'body': body})
                reply = {'id': 'x', 'object': 'chat.completion', 'choices': [{
                    'index': 0,
                    'message': {'role': 'assistant', 'content': None, 'tool_calls': [{
                        'id': 'call_1', 'type': 'function',
                        'function': {'name': 'create_workflow', 'arguments': json.dumps(PLAN)}}]},
                    'finish_reason': 'tool_calls'}], 'usage': {}}
                data = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return 'http://127.0.0.1:' + str(self.server.server_port) + '/v1'

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class OrchestrateCliTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.catalog = self.root / 'catalog.json'
        self.catalog.write_text(json.dumps(CATALOG))
        self.out = self.root / 'run'

    def tearDown(self):
        self.directory.cleanup()

    def run_cli(self, *args, env=None):
        return subprocess.run([sys.executable, '-m', 'fcompiler.orchestrate', *args],
                              cwd=str(ROOT), capture_output=True, text=True,
                              env={**os.environ, **(env or {})})

    def test_planning_uses_the_key_environment_and_writes_artifacts(self):
        model = FakeModel()
        try:
            result = self.run_cli('--catalog', str(self.catalog), '--task', 'find and verify',
                                  '--out', str(self.out), '--model-url', model.url,
                                  '--model', 'fake-model', '--api-key-env', 'TEST_KEY',
                                  '--max-repairs', '0', env={'TEST_KEY': 'test-secret'})
        finally:
            model.close()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('planned', result.stdout)
        self.assertEqual(model.requests[0]['authorization'], 'Bearer test-secret')
        workflow = json.loads((self.out / 'workflow.json').read_text())
        self.assertEqual(workflow['schema'], 'fcompiler.workflow/1')
        self.assertEqual(len(workflow['steps']), 2)
        planning = json.loads((self.out / 'planning.json').read_text())
        self.assertEqual(planning['source'], 'model')
        self.assertEqual(planning['attempts'][0]['problems'], [])

    def test_existing_workflow_needs_no_model_or_key(self):
        plan = self.root / 'plan.json'
        plan.write_text(json.dumps({'schema': 'fcompiler.workflow/1', **PLAN}))
        result = self.run_cli('--catalog', str(self.catalog), '--workflow', str(plan),
                              '--out', str(self.out), '--api-key-env', 'TEST_KEY')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('planned', result.stdout)
        self.assertTrue((self.out / 'workflow.json').exists())

    def test_missing_key_fails_with_a_clear_message(self):
        result = self.run_cli('--catalog', str(self.catalog), '--task', 'find and verify',
                              '--out', str(self.out), '--model-url', 'http://127.0.0.1:1/v1',
                              '--model', 'fake-model', '--api-key-env', 'TEST_KEY')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('TEST_KEY', result.stdout + result.stderr)

    def test_invalid_existing_workflow_is_rejected(self):
        plan = self.root / 'plan.json'
        plan.write_text(json.dumps({'schema': 'fcompiler.workflow/1', 'steps': [
            {'id': 'a', 'tool': 'invented_tool', 'arguments': {}}]}))
        result = self.run_cli('--catalog', str(self.catalog), '--workflow', str(plan), '--out', str(self.out))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('catalog tool', result.stdout + result.stderr)

    def test_actual_model_responses_include_failed_repair_attempts_once(self):
        from fcompiler.orchestrate import main
        from fcompiler.workflow_planner import WorkflowPlanningError
        connection = self.root/'connection.json';connection.write_text('{}')
        model = SimpleNamespace(records=[{'response': {'id': 'initial-plan'}}])
        planner = SimpleNamespace(attempts=[])
        def failed_repair(*args, **kwargs):
            model.records.extend({'response': {'id': 'repair-'+str(i)}} for i in range(3))
            planner.attempts = [{'model_calls': 1} for _ in range(3)]
            raise WorkflowPlanningError('No valid replacement step')
        planner.repair_step = failed_repair
        client = SimpleNamespace(events=[], initialize=lambda: None, close=lambda: None,
            request=lambda *a, **k: {'isError': True, 'content': [{'type': 'text', 'text': 'HTTP 400'}]})
        with patch('fcompiler.orchestrate._model_from_args', return_value=model), \
                patch('fcompiler.orchestrate.plan_workflow', return_value=({'workflow': PLAN, 'model_calls': 1}, planner)), \
                patch('fcompiler.orchestrate.MCPClient', return_value=client):
            result = main(['--catalog', str(self.catalog), '--task', 'find and verify',
                           '--connection', str(connection), '--execute', '--out', str(self.out)])
        self.assertEqual(result, 1)
        run = json.loads((self.out/'run.json').read_text())
        trace = json.loads((self.out/'transcript.json').read_text())
        self.assertEqual(run['model_calls'], 4)
        self.assertEqual(run['model_calls'], len(trace['model_records']))


if __name__ == '__main__':
    unittest.main()
