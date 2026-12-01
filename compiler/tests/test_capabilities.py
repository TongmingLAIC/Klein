from copy import deepcopy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

from fcompiler.capabilities import CapabilityRuntime, SCHEMA, validate_capability
from fcompiler.mcp_client import MCPClient
from fcompiler.mcp_server import MCPServer
from fcompiler.tool_model import decode_arguments
from tests.helpers import protected_app


def create_tool():
    return {
        'name': 'create_record', 'description': 'Create one named record.',
        'inputSchema': {'type': 'object', 'properties': {'name': {'type': 'string'}},
                        'required': ['name'], 'additionalProperties': False},
        'outputSchema': {'type': 'object', 'properties': {'id': {'type': 'integer'}, 'name': {'type': 'string'}},
                         'required': ['id', 'name'], 'additionalProperties': False},
        'request': {'method': 'POST', 'path': '/records', 'body': {'name': {'arg': 'name'}}},
        'response': {'fields': {'id': '/id', 'name': '/name'}},
        'evidence': [{'path': 'controller.py', 'start': 1, 'end': 5}],
    }


def list_tool():
    return {
        'name': 'list_records', 'description': 'Read persisted records.',
        'inputSchema': {'type': 'object', 'properties': {}, 'additionalProperties': False},
        'outputSchema': {'type': 'object', 'properties': {
            'items': {'type': 'array', 'items': {'type': 'object', 'properties': {
                'id': {'type': 'integer'}, 'name': {'type': 'string'}}, 'required': ['id', 'name']}}},
            'required': ['items'], 'additionalProperties': False},
        'request': {'method': 'GET', 'path': '/records'}, 'response': {'fields': {'items': ''}},
        'evidence': [{'path': 'controller.py', 'start': 1, 'end': 5}],
    }


def catalog(*tools):
    return {'schema': SCHEMA, 'api': {'prefix': '/', 'csrf': {
        'selector': 'meta[name="csrf-token"]', 'attribute': 'content',
        'header': 'X-CSRF-Token', 'all_methods': True}}, 'tools': list(tools)}


class CapabilityTest(unittest.TestCase):
    def test_tool_transport_normalization_never_guesses_missing_inner_json(self):
        self.assertEqual(decode_arguments('{"name":"North"}}')[0], {'name': 'North'})
        self.assertEqual(decode_arguments('{"arguments":"{\\"name\\":\\"North\\"}"}')[0], {'name': 'North'})
        self.assertEqual(decode_arguments('{"arguments":{"name":"North"}}', expected_keys={'arguments'})[0],
                         {'arguments': {'name': 'North'}})
        for raw in ('{"name":', '{"name":"North"}{"name":"South"}', '{"name":"North",}', '[]'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decode_arguments(raw)

    def test_bad_input_never_reaches_transport_and_real_output_is_checked(self):
        requests = []
        response = {'status': 200, 'data': {'id': 3, 'name': 'North'}}
        def transport(request, api):
            requests.append(request)
            return response
        runtime = CapabilityRuntime(catalog(create_tool()), transport)
        for args in ({}, {'name': 3}, {'name': 'North', 'unexpected': True}):
            result = runtime.call('create_record', args)
            self.assertTrue(result['isError'])
            self.assertFalse(json.loads(result['content'][0]['text'])['write_may_have_occurred'])
        self.assertEqual(requests, [])
        result = runtime.call('create_record', {'name': 'North'})
        self.assertEqual(result['structuredContent'], {'id': 3, 'name': 'North'})
        response['data']['id'] = 'wrong shape'
        result = runtime.call('create_record', {'name': 'North'})
        self.assertTrue(result['isError'])
        detail = json.loads(result['content'][0]['text'])
        self.assertEqual(detail['phase'], 'output')
        self.assertTrue(detail['write_may_have_occurred'])

    def test_http_200_application_errors_and_missing_response_fields_are_failures(self):
        tool = create_tool()
        tool['response']['checks'] = [{'pointer': '/status', 'equals': 'success'}]
        runtime = CapabilityRuntime(catalog(tool), lambda *_: {'status': 200, 'data': {
            'status': 'error', 'messages': 'Name already exists'}})
        result = runtime.call('create_record', {'name': 'North'})
        self.assertTrue(result['isError'])
        self.assertIn('Name already exists', result['content'][0]['text'])
        runtime = CapabilityRuntime(catalog(create_tool()), lambda *_: {'status': 200, 'data': {'name': 'North'}})
        self.assertTrue(runtime.call('create_record', {'name': 'North'})['isError'])

    def test_optional_output_is_omitted_without_hiding_missing_required_ids(self):
        tool = create_tool()
        tool['outputSchema']['required'] = ['id']
        response = {'status': 200, 'data': {'id': 9}}
        runtime = CapabilityRuntime(catalog(tool), lambda *_: response)
        result = runtime.call('create_record', {'name': 'North'})
        self.assertFalse(result['isError'])
        self.assertEqual(result['structuredContent'], {'id': 9})
        response['data'] = {'name': 'North'}
        self.assertTrue(runtime.call('create_record', {'name': 'North'})['isError'])

    def test_throttling_reports_delay_without_replaying_a_write(self):
        requests = []
        def transport(request, api):
            requests.append(request)
            return {'status': 429, 'data': {'retryAfter': 17, 'message': 'throttled'}, 'retry_after': '21'}
        runtime = CapabilityRuntime(catalog(create_tool()), transport)
        result = runtime.call('create_record', {'name': 'North'})
        detail = json.loads(result['content'][0]['text'])
        self.assertTrue(result['isError'])
        self.assertEqual(detail['http_status'], 429)
        self.assertEqual(detail['retry_after_s'], 21)
        self.assertTrue(detail['write_may_have_occurred'])
        self.assertEqual(len(requests), 1)
        runtime.transport = lambda *_: {'status': 429, 'data': {'retryAfter': 7}}
        self.assertEqual(json.loads(runtime.call('create_record', {'name': 'North'})['content'][0]['text'])['retry_after_s'], 7)

    def test_wait_control_respects_deadline_and_rejects_unbounded_or_invalid_delays(self):
        from unittest.mock import patch
        from fcompiler.compose import wait_for_retry
        with patch('fcompiler.compose.time.monotonic', side_effect=[100, 103]), patch('fcompiler.compose.time.sleep') as sleep:
            self.assertEqual(wait_for_retry(10, 3), {'requested_s': 10, 'waited_s': 3})
            sleep.assert_called_once_with(3)
        for value in (True, 0, 61, float('nan'), '5'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                wait_for_retry(value, 600)

    def test_path_arguments_are_encoded_and_optional_values_are_not_invented(self):
        tool = create_tool()
        tool['inputSchema']['properties']['parent'] = {'type': 'string'}
        tool['inputSchema']['properties']['note'] = {'type': 'string'}
        tool['inputSchema']['required'].append('parent')
        tool['request']['path'] = '/parents/{parent}/records'
        tool['request']['body']['note'] = {'arg': 'note'}
        seen = []
        def transport(request, api):
            seen.append(request)
            return {'status': 200, 'data': {'id': 2, 'name': 'North'}}
        runtime = CapabilityRuntime(catalog(tool), transport)
        self.assertFalse(runtime.call('create_record', {'name': 'North', 'parent': 'a/b'})['isError'])
        self.assertEqual(seen[0]['path'], '/parents/a%2Fb/records')
        self.assertNotIn('note', seen[0]['body'])
        self.assertTrue(runtime.call('create_record', {'name': 'North', 'parent': '..'})['isError'])
        self.assertEqual(len(seen), 1)

    def test_unknown_inputs_routes_and_unsupported_schema_are_not_silently_accepted(self):
        tool = create_tool()
        tool['request']['body']['bad'] = {'arg': 'not_declared'}
        with self.assertRaisesRegex(ValueError, 'Undeclared'):
            validate_capability(tool)
        tool = create_tool()
        tool['inputSchema']['oneOf'] = []
        with self.assertRaisesRegex(ValueError, 'unsupported keywords'):
            validate_capability(tool)
        tool = create_tool()
        tool['request']['path'] = 'https://another.example/records'
        with self.assertRaisesRegex(ValueError, 'same-origin'):
            validate_capability(tool)

    def test_mcp_initialization_and_tool_errors_use_different_protocol_paths(self):
        runtime = CapabilityRuntime(catalog(create_tool()), lambda *_: {'status': 200, 'data': {'id': 1, 'name': 'N'}})
        server = MCPServer(runtime)
        def request(method, params=None):
            return server.handle({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params or {}})
        self.assertIn('error', request('tools/list'))
        self.assertEqual(request('initialize', {'protocolVersion': '2025-06-18'})['result']['protocolVersion'], '2025-06-18')
        self.assertIsNone(server.handle({'jsonrpc': '2.0', 'method': 'notifications/initialized'}))
        self.assertEqual(request('tools/list')['result']['tools'][0]['inputSchema'], create_tool()['inputSchema'])
        self.assertEqual(request('tools/call', {'name': 'missing'})['error']['code'], -32602)
        self.assertTrue(request('tools/call', {'name': 'create_record', 'arguments': {}})['result']['isError'])
        incoming, outgoing = io.StringIO('not json\n'), io.StringIO()
        server.serve(incoming, outgoing)
        self.assertEqual(json.loads(outgoing.getvalue())['error']['code'], -32700)

    def test_stdio_mcp_server_calls_real_browser_http_and_reuses_returned_state(self):
        with protected_app() as (base, records, observations), tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'catalog.json').write_text(json.dumps(catalog(create_tool(), list_tool())))
            (root / 'connection.json').write_text(json.dumps({'base_url': base}))
            command = [sys.executable, '-m', 'fcompiler.mcp_server',
                       '--catalog', str(root / 'catalog.json'), '--connection', str(root / 'connection.json')]
            with (root / 'server.log').open('w') as log:
                client = MCPClient(command, stderr=log)
                try:
                    client.initialize()
                    self.assertEqual(len(client.request('tools/list')['tools']), 2)
                    rejected = client.request('tools/call', {'name': 'create_record', 'arguments': {'name': False}})
                    self.assertTrue(rejected['isError'])
                    created = client.request('tools/call', {'name': 'create_record', 'arguments': {'name': 'North'}})
                    self.assertFalse(created['isError'], created)
                    queried = client.request('tools/call', {'name': 'list_records', 'arguments': {}})
                    self.assertEqual(queried['structuredContent']['items'][0]['id'], created['structuredContent']['id'])
                    self.assertEqual(records, [{'id': 1, 'name': 'North', 'actor': 'admin'}])
                    self.assertEqual(observations, [('POST', True), ('GET', True)])
                finally:
                    client.close()

    def test_optional_page_inspection_reads_real_dom_and_limits_navigation(self):
        with protected_app() as (base, records, observations), tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'catalog.json').write_text(json.dumps(catalog(create_tool())))
            (root / 'connection.json').write_text(json.dumps({
                'base_url': base, 'allow_inspection': True, 'page_routes': ['/view/{id}']}))
            command = [sys.executable, '-m', 'fcompiler.mcp_server', '--catalog', str(root / 'catalog.json'),
                       '--connection', str(root / 'connection.json')]
            with (root / 'server.log').open('w') as log:
                client = MCPClient(command, stderr=log)
                try:
                    client.initialize()
                    names = [t['name'] for t in client.request('tools/list')['tools']]
                    self.assertEqual(names, ['create_record', 'inspect_application_page'])
                    client.request('tools/call', {'name': 'create_record', 'arguments': {'name': 'Visible result'}})
                    result = client.request('tools/call', {'name': 'inspect_application_page', 'arguments': {'path': '/view/1'}})
                    self.assertFalse(result['isError'], result)
                    self.assertIn('Visible result', result['structuredContent']['visible_text'])
                    self.assertEqual(result['structuredContent']['url'], base + '/view/1')
                    for path in ('https://another.example/', '//another.example/', '/unregistered'):
                        denied = client.request('tools/call', {'name': 'inspect_application_page', 'arguments': {'path': path}})
                        self.assertTrue(denied['isError'])
                    self.assertEqual(len(records), 1)
                    self.assertEqual(observations, [('POST', True)])
                finally:
                    client.close()


if __name__ == '__main__':
    unittest.main()
