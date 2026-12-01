"""A minimal WebSocket client, enough to speak CDP.

Why not a library: the probe stage needs exactly one thing from the browser —
"run this JavaScript in the page and give me the value back" — plus navigation.
That is four CDP methods. Pulling in `websockets` (or puppeteer, which in this
environment hangs on handshake) to get them costs more than the protocol does:
RFC 6455 client framing is a length header, a mask, and four bytes of key.

Only what CDP uses is implemented: text frames, fragmentation, ping/pong, close.
No extensions, no permessage-deflate, no subprotocols.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import time
import urllib.parse
import urllib.request

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


class WebSocketError(RuntimeError):
    pass


class WebSocket:
    """A blocking client socket that yields complete text messages."""

    def __init__(self, url: str, *, timeout: float = 20.0) -> None:
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("ws", "wss"):
            raise WebSocketError(f"不是 WebSocket URL: {url}")
        host = parts.hostname or "127.0.0.1"
        port = parts.port or (443 if parts.scheme == "wss" else 80)
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query

        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self._buffer = b""
        if parts.scheme == "wss":
            import ssl

            context = ssl.create_default_context()
            self.sock = context.wrap_socket(self.sock, server_hostname=host)
        self._handshake(host, port, path)

    # -- handshake ------------------------------------------------------
    def _handshake(self, host: str, port: int, path: str) -> None:
        key = base64.b64encode(os.urandom(16)).decode()
        request = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(request.encode())
        header = self._read_until(b"\r\n\r\n")
        status_line = header.split(b"\r\n", 1)[0].decode(errors="replace")
        if "101" not in status_line:
            raise WebSocketError(f"握手失败: {status_line}")
        expected = base64.b64encode(
            hashlib.sha1((key + GUID).encode()).digest()
        ).decode()
        if "sec-websocket-accept:" in header.decode(errors="replace").lower():
            if expected.lower() not in header.decode(errors="replace").lower():
                raise WebSocketError("Sec-WebSocket-Accept 不匹配")

    def _read_until(self, marker: bytes) -> bytes:
        while marker not in self._buffer:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise WebSocketError("连接在握手期间关闭")
            self._buffer += chunk
        head, _, rest = self._buffer.partition(marker)
        self._buffer = rest
        return head + marker

    # -- framing --------------------------------------------------------
    def send_text(self, text: str) -> None:
        self._send_frame(OP_TEXT, text.encode("utf-8"))

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        header = bytearray()
        header.append(0x80 | opcode)          # FIN + opcode
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)      # client frames must be masked
        elif length < (1 << 16):
            header.append(0x80 | 126)
            header += struct.pack(">H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", length)
        mask = os.urandom(4)
        header += mask
        masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def _recv_exact(self, count: int) -> bytes:
        while len(self._buffer) < count:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise WebSocketError("连接已关闭")
            self._buffer += chunk
        out, self._buffer = self._buffer[:count], self._buffer[count:]
        return out

    def _read_frame(self) -> tuple[int, bool, bytes]:
        first, second = self._recv_exact(2)
        fin = bool(first & 0x80)
        opcode = first & 0x0F
        masked = bool(second & 0x80)
        length = second & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._recv_exact(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._recv_exact(8))[0]
        mask = self._recv_exact(4) if masked else b""
        payload = self._recv_exact(length)
        if masked:
            payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
        return opcode, fin, payload

    def recv_text(self, *, timeout: float | None = None) -> str | None:
        """Next text message, or None when the peer closed.

        Control frames are handled here so callers never see them — CDP sends
        pings on idle connections and a client that ignores them gets dropped.
        """
        if timeout is not None:
            self.sock.settimeout(timeout)
        chunks: list[bytes] = []
        while True:
            opcode, fin, payload = self._read_frame()
            if opcode == OP_PING:
                self._send_frame(OP_PONG, payload)
                continue
            if opcode == OP_PONG:
                continue
            if opcode == OP_CLOSE:
                try:
                    self._send_frame(OP_CLOSE, payload[:2])
                except OSError:
                    pass
                return None
            if opcode in (OP_TEXT, OP_BINARY, OP_CONT):
                chunks.append(payload)
                if fin:
                    return b"".join(chunks).decode("utf-8", errors="replace")
                continue
            raise WebSocketError(f"未知 opcode {opcode}")

    def close(self) -> None:
        try:
            self._send_frame(OP_CLOSE, b"")
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class CDP:
    """Command/response over one page target. Events are skipped."""

    def __init__(self, ws_url: str, *, timeout: float = 30.0) -> None:
        self.ws = WebSocket(ws_url, timeout=timeout)
        self._next_id = 0
        self._timeout = timeout

    def call(self, method: str, params: dict | None = None, *,
             timeout: float | None = None) -> dict:
        self._next_id += 1
        message_id = self._next_id
        payload = {"id": message_id, "method": method}
        if params:
            payload["params"] = params
        self.ws.send_text(json.dumps(payload))

        deadline = time.time() + (timeout or self._timeout)
        while time.time() < deadline:
            raw = self.ws.recv_text(timeout=max(0.5, deadline - time.time()))
            if raw is None:
                raise WebSocketError(f"等待 {method} 响应时连接关闭")
            try:
                message = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if message.get("id") != message_id:
                continue          # an event, or a stale response
            if "error" in message:
                raise WebSocketError(f"{method} 失败: {message['error']}")
            return message.get("result") or {}
        raise WebSocketError(f"{method} 超时（{timeout or self._timeout}s）")

    def evaluate(self, expression: str, *, await_promise: bool = False,
                 timeout: float | None = None):
        result = self.call("Runtime.evaluate", {
            "expression": expression,
            "awaitPromise": await_promise,
            "returnByValue": True,
        }, timeout=timeout)
        if result.get("exceptionDetails"):
            details = result["exceptionDetails"]
            text = details.get("text") or ""
            exception = details.get("exception") or {}
            raise WebSocketError(f"页面脚本抛错: {text} {exception.get('description', '')}"[:400])
        return (result.get("result") or {}).get("value")

    def close(self) -> None:
        self.ws.close()


# -- launching ------------------------------------------------------------

def debug_url(port: int, *, timeout: float = 15.0) -> str:
    """The page-target WebSocket URL for a browser started with `--remote-debugging-port`."""
    deadline = time.time() + timeout
    last_error: Exception | None = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as resp:
                targets = json.loads(resp.read().decode())
            for target in targets:
                if target.get("type") == "page" and target.get("webSocketDebuggerUrl"):
                    return target["webSocketDebuggerUrl"]
        except Exception as exc:  # noqa: BLE001 - the port is not open yet
            last_error = exc
        time.sleep(0.1)
    raise WebSocketError(f"浏览器没有在 {timeout}s 内暴露调试端口 {port}（{last_error}）")


def launch_debug_port(devtools_file) -> int:
    """Read the port Chrome picked when started with `--remote-debugging-port=0`.

    Chrome writes the chosen port into `DevToolsActivePort` inside the profile
    directory; line 1 is the port, line 2 the browser-level path.
    """
    deadline = time.time() + 20
    while time.time() < deadline:
        try:
            with open(devtools_file, encoding="utf-8") as handle:
                text = handle.read().strip().splitlines()
            if text and text[0].isdigit():
                return int(text[0])
        except (FileNotFoundError, OSError):
            pass
        time.sleep(0.05)
    raise WebSocketError("浏览器没有写出 DevToolsActivePort")
