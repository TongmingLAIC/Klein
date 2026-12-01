"""Expose several unmodified MCP servers to one actor, with source-labelled traces."""
from __future__ import annotations
import hashlib
import json


def surface_hash(tools):
    return hashlib.sha256(json.dumps(tools, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')).encode()).hexdigest()


class FederatedMCPClient:
    def __init__(self, clients, expected_hashes=None):
        self.clients = dict(clients)
        self.expected_hashes = expected_hashes or {}
        self.owners = {}
        self.events = []

    def _request(self, label, method, params=None):
        client = self.clients[label]
        before = len(client.events)
        try:
            return client.request(method, params)
        finally:
            self.events.extend({**event, 'server': label} for event in client.events[before:])

    def initialize(self):
        replies = {}
        for label, client in self.clients.items():
            before = len(client.events)
            try:
                replies[label] = client.initialize()
            finally:
                self.events.extend({**event, 'server': label} for event in client.events[before:])
        return replies

    def request(self, method, params=None):
        if method == 'tools/list':
            tools, owners = [], {}
            for label in self.clients:
                server_tools, cursor, seen = [], None, set()
                while True:
                    page = self._request(label, method, {'cursor': cursor} if cursor else {})
                    server_tools.extend(page['tools'])
                    cursor = page.get('nextCursor')
                    if not cursor:
                        break
                    if cursor in seen:
                        raise ValueError('MCP server repeated its pagination cursor')
                    seen.add(cursor)
                expected = self.expected_hashes.get(label)
                if expected and surface_hash(server_tools) != expected:
                    raise ValueError('Frozen MCP tool surface changed: ' + label)
                for tool in server_tools:
                    if tool['name'] in owners:
                        raise ValueError('MCP tool name collision: ' + tool['name'])
                    owners[tool['name']] = label
                tools.extend(server_tools)
            self.owners = owners
            return {'tools': tools}
        if method == 'tools/call':
            name = (params or {}).get('name')
            if name not in self.owners:
                raise RuntimeError('Unknown discovered MCP tool: ' + str(name))
            return self._request(self.owners[name], method, params)
        raise RuntimeError('Unsupported federated MCP method: ' + method)

    def close(self):
        errors = []
        for client in self.clients.values():
            try:
                client.close()
            except Exception as exc:
                errors.append(str(exc))
        if errors:
            raise RuntimeError('; '.join(errors))
