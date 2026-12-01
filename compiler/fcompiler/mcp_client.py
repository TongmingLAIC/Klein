"""Small synchronous stdio MCP client, used by the compositional task actor."""
from __future__ import annotations
import json
import queue
import threading
import subprocess
import time

from .mcp_server import PROTOCOL_VERSION


class MCPClient:
    def __init__(self, command, *, timeout=60, stderr=None, env=None):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=stderr, env=env, bufsize=0)
        self.timeout, self.next_id, self.events = timeout, 0, []
        self.buffer = b''
        # Windows select() supports sockets only, not subprocess pipes.
        self.chunks = queue.Queue()
        def read_stdout():
            while True:
                chunk = self.process.stdout.read(65536)
                self.chunks.put(chunk)
                if not chunk:
                    break
        self.reader = threading.Thread(target=read_stdout, daemon=True)
        self.reader.start()

    def _send(self, message):
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + '\n').encode())
        self.process.stdin.flush()

    def request(self, method, params=None):
        self.next_id += 1
        identity = self.next_id
        message = {'jsonrpc': '2.0', 'id': identity, 'method': method, 'params': params or {}}
        self._send(message)
        deadline = time.monotonic() + self.timeout
        while True:
            if b'\n' not in self.buffer:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('MCP request timed out: ' + method)
                try:
                    chunk = self.chunks.get(timeout=remaining)
                except queue.Empty:
                    raise TimeoutError('MCP request timed out: ' + method) from None
                if not chunk:
                    raise RuntimeError('MCP server exited: ' + str(self.process.poll()))
                self.buffer += chunk
                if len(self.buffer) > 8 * 1024 * 1024:
                    raise RuntimeError('MCP message exceeds size bound')
                continue
            line, self.buffer = self.buffer.split(b'\n', 1)
            response = json.loads(line)
            if response.get('id') != identity:
                continue
            self.events.append({'request': message, 'response': response})
            if 'error' in response:
                raise RuntimeError('MCP error: ' + json.dumps(response['error']))
            return response['result']

    def initialize(self):
        result = self.request('initialize', {'protocolVersion': PROTOCOL_VERSION, 'capabilities': {},
                                            'clientInfo': {'name': 'fcompiler-composer', 'version': '0.1.0'}})
        if result['protocolVersion'] != PROTOCOL_VERSION:
            raise RuntimeError('Unsupported MCP protocol version')
        self._send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        return result

    def close(self):
        if self.process.stdin:
            self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)
        if self.process.stdout:
            self.reader.join(timeout=3)
            self.process.stdout.close()
