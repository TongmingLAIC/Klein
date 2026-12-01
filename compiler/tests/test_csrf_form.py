"""Catalog-level form CSRF binding recovered from page-injected JSON config."""
from contextlib import contextmanager
import http.server
import json
from pathlib import Path
import threading
import unittest
from urllib.parse import parse_qsl

from fcompiler.browser import BrowserUnavailable, find_chrome
from fcompiler.capability_browser import BrowserSession
from fcompiler.capabilities import CapabilityRuntime
from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces

ROOT = Path(__file__).resolve().parents[1]

HTML = '''<html><body><h1>App</h1>
<script>
    window.vars = (function () {
        const vars = <?= json_encode($vars) ?>;
        return (key) => {
            if (!key) {
                return vars;
            }

            return vars[key] || undefined;
        };
    })();
</script></body></html>'''

SCRIPT = '''
function saveService(service){return $.ajax({url:'/api/services',method:'POST',data:{csrf_token:vars('csrf_token'),service:service},dataType:'json'})}
function saveCustomer(customer){return $.ajax({url:'/api/customers',method:'POST',data:{csrf_token:vars('csrf_token'),customer:customer},dataType:'json'})}
function saveOpaque(payload){return $.ajax({url:'/api/save',method:'POST',data:payload,dataType:'json'})}
'''
SERVED = HTML.replace('<?= json_encode($vars) ?>',
                      '{"base_url":"","index_page":"","csrf_token":"runtime-token-X"}')


@contextmanager
def token_application(html=SERVED):
    received = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, body, kind='application/json'):
            data = body.encode()
            self.send_response(status)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.split('?', 1)[0] == '/':
                return self.respond(200, html, 'text/html; charset=utf-8')
            return self.respond(200, '{"ok":true}')

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
            pairs = dict(parse_qsl(body, keep_blank_values=True))
            received.append({'path': self.path, 'pairs': pairs})
            if self.path == '/api/save' and pairs.get('csrf_token') != 'runtime-token-X':
                return self.respond(403, '{"error":"csrf"}')
            return self.respond(200, '{"ok":true}')

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield 'http://127.0.0.1:' + str(server.server_port), received
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def compile_catalog(script=SCRIPT):
    report = analyze_sources([{'path': 'page.html', 'text': HTML},
                              {'path': 'app.js', 'text': script}], inventory=True)
    return compile_interfaces(report)[2]


def chrome_available():
    try:
        find_chrome()
        return True
    except BrowserUnavailable:
        return False


class FormTokenExtractionTest(unittest.TestCase):
    def test_consistent_page_config_token_becomes_catalog_binding(self):
        catalog = compile_catalog()
        binding = catalog['api']['csrf_form']
        self.assertEqual(binding['field'], 'csrf_token')
        self.assertIn('script_json', binding)
        self.assertEqual(binding['path'], ['csrf_token'])
        opaque = next(t for t in catalog['tools'] if t['request'].get('path') == '/api/save')
        self.assertEqual(opaque['request']['encoding'], 'jquery_form')
        self.assertEqual(opaque['request']['body'], {'arg': 'body'})
        self.assertNotIn('runtime-token-X', json.dumps(catalog))

    def test_single_token_occurrence_is_not_promoted(self):
        script = "function save(service){return $.ajax({url:'/api/services',method:'POST',data:{csrf_token:vars('csrf_token'),service:service},dataType:'json'})}"
        self.assertNotIn('csrf_form', compile_catalog(script)['api'])


class FormTokenRuntimeTest(unittest.TestCase):
    @unittest.skipUnless(chrome_available(), 'requires Chrome')
    def test_opaque_form_body_gets_the_page_token_at_runtime(self):
        catalog = compile_catalog()
        tool = next(t for t in catalog['tools'] if t['request'].get('path') == '/api/save')
        with token_application() as (url, received), BrowserSession({'base_url': url}) as browser:
            result = CapabilityRuntime(catalog, browser).call(tool['name'], {'body': {'x': 1}})
            self.assertFalse(result['isError'], result)
            self.assertEqual(received[-1]['path'], '/api/save')
            self.assertEqual(received[-1]['pairs']['csrf_token'], 'runtime-token-X')
            self.assertNotIn('runtime-token-X', json.dumps(result))


if __name__ == '__main__':
    unittest.main()
