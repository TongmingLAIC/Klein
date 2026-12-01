"""MCP 2025-06-18 stdio server for a frozen capability catalog.

Protocol reference: https://modelcontextprotocol.io/specification/2025-06-18
Only initialize, ping, tools/list and tools/call are advertised/implemented.
"""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import sys

from .capabilities import CapabilityRuntime, validate_value
from .capability_browser import BrowserSession

PROTOCOL_VERSION = '2025-06-18'
INSPECT_TOOL = {
    'name': 'inspect_application_page',
    'description': 'Read-only browser navigation to an actual application page. Use observed links and source-registered paths to inspect visible results; leave a relevant page open when finished. Not an API/DB mutation tool.',
    'inputSchema': {'type': 'object', 'properties': {'path': {'type': 'string', 'description': 'Application page path, e.g. / or a path observed in returned links.'}}, 'additionalProperties': False},
    'annotations': {'readOnlyHint': True},
}


class MCPServer:
    def __init__(self, runtime, page_inspector=None):
        self.runtime = runtime
        self.page_inspector = page_inspector
        if page_inspector and INSPECT_TOOL['name'] in runtime.tools:
            raise ValueError('Catalog conflicts with the browser inspection tool')
        self.initialized = False
        self.negotiated = False

    def handle(self, message):
        identity = message.get('id') if isinstance(message, dict) else None
        def error(code, detail):
            return {'jsonrpc': '2.0', 'id': identity, 'error': {'code': code, 'message': detail}}
        if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or not isinstance(message.get('method'), str):
            return error(-32600, 'Invalid JSON-RPC request')
        method = message['method']
        if 'id' not in message:
            if method == 'notifications/initialized' and self.negotiated:
                self.initialized = True
            return None
        if isinstance(identity, bool) or not isinstance(identity, (int, str)):
            return error(-32600, 'Request ID must be a string or integer')
        params = message.get('params', {})
        if not isinstance(params, dict):
            return error(-32602, 'params must be an object')
        if method == 'initialize':
            if self.negotiated:
                return error(-32600, 'Session already initialized')
            if not isinstance(params.get('protocolVersion'), str):
                return error(-32602, 'protocolVersion required')
            self.negotiated = True
            result = {'protocolVersion': PROTOCOL_VERSION, 'capabilities': {'tools': {'listChanged': False}},
                      'serverInfo': {'name': 'fcompiler-capabilities', 'version': '0.1.0'}}
        elif method == 'ping':
            result = {}
        elif not self.initialized:
            return error(-32000, 'Initialize the MCP session first')
        elif method == 'tools/list':
            if params.get('cursor'):
                return error(-32602, 'Unknown cursor')
            result = {'tools': self.runtime.list_tools() + ([INSPECT_TOOL] if self.page_inspector else [])}
        elif method == 'tools/call':
            name = params.get('name')
            if name == INSPECT_TOOL['name'] and self.page_inspector:
                try:
                    arguments = params.get('arguments', {})
                    validate_value(arguments, INSPECT_TOOL['inputSchema'])
                    state = self.page_inspector(arguments.get('path', '/'))
                    result = {'content': [{'type': 'text', 'text': json.dumps(state, ensure_ascii=False)}],
                              'structuredContent': state, 'isError': False}
                except (ValueError, RuntimeError) as exc:
                    result = {'content': [{'type': 'text', 'text': str(exc)}], 'isError': True}
                return {'jsonrpc': '2.0', 'id': identity, 'result': result}
            if not isinstance(name, str) or name not in self.runtime.tools:
                return error(-32602, 'Unknown tool')
            result = self.runtime.call(name, params.get('arguments', {}))
        else:
            return error(-32601, 'Method not found')
        return {'jsonrpc': '2.0', 'id': identity, 'result': result}

    def serve(self, incoming, outgoing):
        for line in incoming:
            if not line.strip():
                continue
            try:
                request = json.loads(line)
                response = self.handle(request)
            except json.JSONDecodeError:
                response = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
            except Exception as exc:
                print('MCP request error: ' + type(exc).__name__, file=sys.stderr)
                response = {'jsonrpc': '2.0', 'id': request.get('id') if isinstance(request, dict) else None,
                            'error': {'code': -32603, 'message': 'Internal error'}}
            if response is not None:
                outgoing.write(json.dumps(response, ensure_ascii=False) + '\n')
                outgoing.flush()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--catalog', required=True)
    parser.add_argument('--connection', required=True, help='Browser/base URL/login configuration; credentials via environment')
    args = parser.parse_args(argv)
    catalog = json.loads(Path(args.catalog).read_text())
    connection = json.loads(Path(args.connection).read_text())
    with BrowserSession(connection) as transport:
        inspector = transport.inspect_page if connection.get('allow_inspection') else None
        MCPServer(CapabilityRuntime(catalog, transport), inspector).serve(sys.stdin, sys.stdout)


if __name__ == '__main__':
    main()
