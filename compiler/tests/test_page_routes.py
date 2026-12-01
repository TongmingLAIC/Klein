"""Page-route normalisation, discovery and inspection link-following."""
from contextlib import contextmanager
import http.server
import threading
import unittest

from fcompiler.browser import BrowserUnavailable, find_chrome
from fcompiler.capability_browser import BrowserSession
from fcompiler.page_routes import collect_page_paths, is_page_path, matches_pattern, route_pattern
from fcompiler.pages import discover_page_routes

HOME = '''<html><head><title>Home</title></head><body><h1>Home</h1>
<a href="/admin">Admin</a>
<a href="/admin/users/42">User 42</a>
<a href="/static/app.js">Asset</a>
<a href="/logout">Logout</a>
<a href="https://outside.test/escape">Outside</a>
</body></html>'''
ADMIN = '''<html><head><title>Admin</title></head><body><h1>Admin</h1>
<a href="/admin/users/7">User 7</a>
<a href="/admin/settings">Settings</a>
</body></html>'''
PLAIN = '<html><head><title>Plain</title></head><body><h1>Plain</h1></body></html>'


@contextmanager
def application():
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            path = self.path.split('?', 1)[0]
            body = HOME if path == '/' else ADMIN if path.startswith('/admin') else PLAIN
            data = body.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield 'http://127.0.0.1:' + str(server.server_port)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def chrome_available():
    try:
        find_chrome()
        return True
    except BrowserUnavailable:
        return False


class PageRouteHelpersTest(unittest.TestCase):
    def test_dynamic_segments_become_one_pattern(self):
        self.assertEqual(route_pattern('/admin/users/42'), '/admin/users/{param}')
        self.assertEqual(route_pattern('/admin/users/42/'), '/admin/users/{param}')
        self.assertEqual(route_pattern('/files/01234567-89ab-cdef-0123-456789abcdef'), '/files/{param}')
        self.assertEqual(route_pattern('/'), '/')
        self.assertEqual(route_pattern('/admin/settings'), '/admin/settings')

    def test_patterns_match_one_segment_only(self):
        self.assertTrue(matches_pattern('/admin/users/{param}', '/admin/users/42'))
        self.assertTrue(matches_pattern('/', '/'))
        self.assertFalse(matches_pattern('/admin/users/{param}', '/admin/users/42/extra'))
        self.assertFalse(matches_pattern('/admin/{param}', '/admin'))
        self.assertFalse(matches_pattern('/admin', '/admin/users'))

    def test_only_crawlable_pages_survive_filtering(self):
        self.assertTrue(is_page_path('/index.php/calendar'))
        self.assertFalse(is_page_path('/static/app.js'))
        self.assertFalse(is_page_path('/api/users'))
        self.assertFalse(is_page_path('/logout'))
        self.assertFalse(is_page_path('https://outside.test/x'))
        self.assertFalse(is_page_path('//evil.test/x'))

    def test_link_collection_keeps_same_origin_pages(self):
        links = [{'text': 'a', 'path': '/admin'}, {'text': 'b', 'path': '/admin?tab=1'},
                 {'text': 'c', 'path': '/static/app.js'}, {'text': 'd', 'path': '/logout'},
                 {'text': 'e', 'path': 'https://outside.test/x'}]
        self.assertEqual(collect_page_paths(('http', '127.0.0.1'), links),
                         ['/admin', '/admin?tab=1'])


class PageDiscoveryTest(unittest.TestCase):
    @unittest.skipUnless(chrome_available(), 'requires Chrome')
    def test_discovery_follows_rendered_links(self):
        with application() as url:
            result = discover_page_routes({'base_url': url}, limit=10, depth=2)
        self.assertIn('/', result['routes'])
        self.assertIn('/admin', result['routes'])
        self.assertIn('/admin/users/{param}', result['routes'])
        self.assertIn('/admin/settings', result['routes'])
        self.assertNotIn('/logout', result['visited'])
        self.assertFalse(any(path.endswith('.js') for path in result['visited']))
        self.assertEqual(result['schema'], 'mcp-compiler.page-routes/1')

    @unittest.skipUnless(chrome_available(), 'requires Chrome')
    def test_inspection_allows_discovered_links_only(self):
        with application() as url, BrowserSession({'base_url': url}) as session:
            session.inspect_page('/')
            self.assertEqual(session.inspect_page('/admin')['title'], 'Admin')
            with self.assertRaises(ValueError) as blocked:
                session.inspect_page('/secret-page')
            self.assertIn('registered application GET route', str(blocked.exception))

    @unittest.skipUnless(chrome_available(), 'requires Chrome')
    def test_link_following_can_be_disabled(self):
        with application() as url, BrowserSession({'base_url': url, 'follow_page_links': False}) as session:
            session.inspect_page('/')
            with self.assertRaises(ValueError):
                session.inspect_page('/admin')


if __name__ == '__main__':
    unittest.main()
