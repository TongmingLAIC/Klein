"""Shared test helpers for the frontend-only pipeline.

Browser helpers let tests drive a real Chromium over CDP. `protected_app` serves a
small application that enforces a cookie + CSRF header pair, so MCP server tests can
prove that the runtime reuses the real page session instead of bypassing it.
"""

from __future__ import annotations

import html
import http.server
import json
import threading
from contextlib import contextmanager
from pathlib import Path


def close_browser(cdp, process, profile=None):
    """Let Chromium flush its profile before removing the test directory."""
    import errno
    import subprocess
    import time

    if cdp is not None:
        try:
            cdp.call('Browser.close', timeout=3)
        except Exception:
            # Closing the browser can close the websocket before its reply.
            pass
        cdp.close()
    if process is not None:
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill(); process.wait(timeout=5)
    if profile is not None:
        for attempt in range(20):
            try:
                profile.cleanup()
                break
            except OSError as error:
                if error.errno != errno.ENOTEMPTY or attempt == 19:
                    raise
                time.sleep(.05)


@contextmanager
def browser_page(url: str):
    import subprocess
    import tempfile
    import time
    import unittest
    from fcompiler.browser import BrowserUnavailable, find_chrome
    from fcompiler.cdp import CDP, debug_url, launch_debug_port

    try:
        chrome = find_chrome()
    except BrowserUnavailable as exc:
        raise unittest.SkipTest(str(exc))
    with tempfile.TemporaryDirectory() as profile:
        process = subprocess.Popen([chrome, '--headless', '--no-sandbox', '--disable-gpu',
                                    '--disable-dev-shm-usage', '--remote-debugging-port=0',
                                    f'--user-data-dir={profile}', 'about:blank'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cdp = None
        try:
            port = launch_debug_port(Path(profile) / 'DevToolsActivePort')
            cdp = CDP(debug_url(port), timeout=40); cdp.call('Page.enable')
            cdp.call('Page.navigate', {'url': url})
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                try:
                    if cdp.evaluate('location.href') == url and cdp.evaluate('document.readyState') == 'complete':
                        break
                except Exception:
                    pass
                time.sleep(.1)
            yield cdp
        finally:
            close_browser(cdp, process)


@contextmanager
def protected_app():
    records, observations = [], []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass

        def send(self, body, content_type='text/html', status=200):
            data = body.encode(); self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('X-Frame-Options', 'DENY')
            self.send_header('Set-Cookie', 'actor=admin; Path=/; HttpOnly; SameSite=Lax')
            self.end_headers(); self.wfile.write(data)

        def permitted(self):
            return 'actor=admin' in self.headers.get('Cookie', '') and self.headers.get('X-CSRF-Token') == 'page-csrf'

        def do_GET(self):
            if self.path == '/restricted':
                token = self.headers.get('Authorization', '')
                if token == 'Bearer scoped-test-token':return self.send('{"principal":"limited","error":"forbidden"}', 'application/json', 403)
                if token:return self.send(json.dumps({'error':'invalid credential ' + token.removeprefix('Bearer ')}), 'application/json', 401)
                return self.send('{"principal":"admin"}', 'application/json')
            if self.path == '/records':
                observations.append(('GET', self.permitted()))
                return self.send(json.dumps(records), 'application/json', 200 if self.permitted() else 403)
            if self.path.startswith('/view/'):
                row = records[int(self.path.rsplit('/', 1)[1]) - 1]
                return self.send('<meta name=csrf-token content=page-csrf><h1>' + html.escape(row['name']) + '</h1><p id=actor>admin</p><div role=alert class=alert-success>Saved</div>')
            self.send('<meta name=csrf-token content=page-csrf><h1>Application</h1><p>Cached record</p>')

        def do_POST(self):
            observations.append(('POST', self.permitted()))
            if not self.permitted():return self.send('{"error":"permission denied"}', 'application/json', 403)
            value = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            record = {'id': len(records) + 1, 'name': value['name'], 'actor': 'admin'}
            records.append(record); self.send(json.dumps({**record,'received':value}), 'application/json')

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:yield f'http://127.0.0.1:{server.server_port}', records, observations
    finally:server.shutdown(); server.server_close(); thread.join(timeout=5)
