import unittest
from fcompiler.mcp_federation import FederatedMCPClient, surface_hash


class FakeServer:
    def __init__(self, pages):
        self.pages, self.events, self.closed = pages, [], False

    def initialize(self):
        return {'serverInfo': {'name': 'fixture'}}

    def request(self, method, params=None):
        if method == 'tools/list':
            result = self.pages[(params or {}).get('cursor')]
        else:
            result = {'isError': True, 'content': [{'type': 'text', 'text': 'upstream error'}]}
        self.events.append({'request': {'method': method, 'params': params},
                            'response': {'result': result}})
        return result

    def close(self):
        self.closed = True


class FederationTest(unittest.TestCase):
    def test_pages_schemas_dispatch_errors_and_provenance_are_preserved(self):
        one = {'name': 'create', 'inputSchema': {'type': 'object', 'properties': {'data': {'$ref': '#/$defs/D'}}},
               '$defs': {'D': {'type': 'object'}}}
        two = {'name': 'read', 'inputSchema': {'type': 'object'}}
        observer = {'name': 'inspect', 'inputSchema': {'type': 'object'}}
        native = FakeServer({None: {'tools': [one], 'nextCursor': 'next'}, 'next': {'tools': [two]}})
        inspection = FakeServer({None: {'tools': [observer]}})
        client = FederatedMCPClient([('native', native), ('inspection', inspection)],
                                    {'native': surface_hash([one, two])})
        client.initialize()
        self.assertEqual(client.request('tools/list')['tools'], [one, two, observer])
        arguments = {'name': 'create', 'arguments': {'data': {'nested': ['one']}}}
        self.assertTrue(client.request('tools/call', arguments)['isError'])
        self.assertEqual(native.events[-1]['request']['params'], arguments)
        self.assertEqual(client.events[-1]['server'], 'native')
        client.request('tools/call', {'name': 'inspect', 'arguments': {}})
        self.assertEqual(client.events[-1]['server'], 'inspection')
        client.close()
        self.assertTrue(native.closed and inspection.closed)

    def test_collisions_and_changed_tools_are_rejected_before_invocation(self):
        tool = {'name': 'same'}
        a = FakeServer({None: {'tools': [tool]}})
        b = FakeServer({None: {'tools': [tool]}})
        with self.assertRaisesRegex(ValueError, 'collision'):
            FederatedMCPClient([('a', a), ('b', b)]).request('tools/list')
        with self.assertRaisesRegex(ValueError, 'surface changed'):
            FederatedMCPClient([('a', a)], {'a': surface_hash([])}).request('tools/list')


if __name__ == '__main__':
    unittest.main()
