"""JSP frontend source parsing: script extraction, server-rendered holes, runtime anchors."""
from contextlib import contextmanager
import http.server
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import parse_qsl

from fcompiler.browser import BrowserUnavailable, find_chrome
from fcompiler.capability_browser import BrowserSession
from fcompiler.capabilities import CapabilityRuntime
from fcompiler.frontend import analyze_sources, collect_sources
from fcompiler.interfaces import compile_interfaces

ROOT = Path(__file__).resolve().parents[1]

PAGE = '''<%@ page contentType="text/html; charset=UTF-8" %>
<!DOCTYPE html>
<html><head><title>Assets</title></head><body>
<form id="assign" method="post" action="/backend/assets/assign">
  <input id="assetId" name="asset_id" required>
  <input id="userId" name="user_id" required>
  <button type="submit">Assign</button>
</form>
<script>
var contextPath = '<%= request.getContextPath() %>';
var csrfToken = '${_csrf.token}';
$('#assign').on('submit', function (event) {
  event.preventDefault();
  $.ajax({
    method: 'POST',
    url: contextPath + '/backend/assets/' + encodeURIComponent($('#assetId').val()) + '/assign',
    contentType: 'application/json',
    headers: { 'X-CSRF-Token': csrfToken },
    data: JSON.stringify({ user_id: $('#userId').val() }),
    success: function (result) { console.log(result.assignment_id); }
  });
});
</script>
</body></html>
'''

RENDERED = PAGE.replace('<%= request.getContextPath() %>', '/assets-app').replace('${_csrf.token}', 'runtime-csrf-9')


def analyze(text=PAGE, path='page.jsp'):
    return analyze_sources([{'path': path, 'text': text}], inventory=True)


def catalog_for(text=PAGE, path='page.jsp'):
    return compile_interfaces(analyze(text, path))[2]


class JSPCollectionTest(unittest.TestCase):
    def test_jsp_suffixes_are_collected(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ('a.jsp', 'b.jspf', 'c.tag'):
                (Path(tmp) / name).write_text('<script>function f(){return fetch("/x");}</script>', encoding='utf-8')
            sources, skipped = collect_sources(tmp)
            self.assertEqual(sorted(s['path'] for s in sources), ['a.jsp', 'b.jspf', 'c.tag'])
            self.assertEqual(skipped, [])


class JSPContractTest(unittest.TestCase):
    def test_context_path_csrf_and_inputs_survive_script_extraction(self):
        report = analyze()
        self.assertEqual(report['diagnostics'], [])
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        self.assertEqual(op['http_method'], 'POST')
        context = op['request']['url']['parts'][0]['parts'][0]['parts'][0]
        self.assertEqual(context['kind'], 'server_rendered')
        self.assertEqual(context['expression'], '<%= request.getContextPath() %>')
        self.assertIn('script_text', context)
        token = op['request']['headers']['fields']['X-CSRF-Token']
        self.assertEqual(token['kind'], 'server_rendered')
        self.assertEqual(token['expression'], '${_csrf.token}')
        body = op['request']['body']['value']['fields']
        self.assertEqual(body['user_id']['source'], 'dom_value')
        self.assertTrue(op['controls'])

    def test_ajax_tool_binds_runtime_url_and_csrf_from_script_anchors(self):
        catalog = catalog_for()
        tool = next(t for t in catalog['tools'] if 'path_binding' in t['request'])
        parts = tool['request']['path_binding']['parts']
        self.assertEqual(parts[1], {'literal': '/backend/assets/'})
        self.assertEqual(parts[3], {'literal': '/assign'})
        self.assertIn('script_text', parts[0]['dom'])
        self.assertEqual(tool['request']['csrf']['header'], 'X-CSRF-Token')
        self.assertIn('script_text', tool['request']['csrf'])
        self.assertEqual(set(tool['inputSchema']['properties']), {'url_0', 'body_user_id'})

    def test_static_jsp_form_binds_native_declaration(self):
        catalog = catalog_for()
        form = next(t for t in catalog['tools'] if t['request'].get('form'))
        self.assertEqual(form['request']['path'], '/backend/assets/assign')
        self.assertEqual(form['request']['form']['selector'], '#assign')

    def test_rendered_form_action_stays_partial(self):
        text = PAGE.replace('action="/backend/assets/assign"', "action='${pageContext.request.contextPath}/backend/assets/assign'")
        inventory = compile_interfaces(analyze(text))[0]
        form_interface = next(i for i in inventory['interfaces'] if i['source_kind'] == 'html_form')
        self.assertEqual(form_interface['status'], 'partial')
        self.assertTrue(any('form action needs a binding' in b for b in form_interface['blockers']))

    def test_multiple_holes_in_one_string_are_not_bound(self):
        text = '''<html><body><script>
function track(){return $.post('/events', {scope: '${tenant}/${room}'});}
</script></body></html>'''
        inventory = compile_interfaces(analyze(text))[0]
        interface = next(i for i in inventory['interfaces'] if i['source_kind'] == 'http_call')
        # Multiple holes in one literal cannot get a runtime anchor: the field
        # degrades to a caller-supplied parameter (wire-ready, provenance kept)
        # instead of a fabricated script binding.
        self.assertTrue(interface['tools'])
        params = interface['variants'][0]['parameters']
        self.assertEqual([p['parameter'] for p in params], ['body_scope'])
        self.assertIn('Multiple server-rendered holes', params[0]['source']['reason'])
        catalog = compile_interfaces(analyze(text))[2]
        self.assertNotIn('script_text', json.dumps(catalog))

    def test_unquoted_expression_hole_becomes_runtime_value(self):
        text = '''<html><body><script>
var groupId = ${group.id};
function move(user){return $.ajax({method:'POST', url:'/groups/' + encodeURIComponent(groupId) + '/members', data: {user: user}});}
</script></body></html>'''
        report = analyze(text)
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        # encodeURIComponent(<server-rendered>) keeps the source transformation:
        # the segment becomes a model-supplied path argument, mirroring plain inputs.
        transform = op['request']['url']['parts'][0]['parts'][1]
        self.assertEqual(transform['kind'], 'transform')
        self.assertEqual(transform['value']['kind'], 'server_rendered')
        self.assertEqual(transform['value']['expression'], '${group.id}')
        catalog = compile_interfaces(report)[2]
        tool = next(t for t in catalog['tools'] if 'path_binding' in t['request'])
        self.assertIn('url_0', tool['inputSchema']['properties'])
        self.assertIn('body_user', tool['inputSchema']['properties'])

    def test_scriptlet_conditional_is_flattened_with_diagnostic(self):
        text = '''<html><body><script>
function save(name) {
  <% if (currentUser.isAdmin()) { %>
  return fetch('/admin/save', {method: 'POST', body: JSON.stringify({name: name})});
  <% } else { %>
  console.log('denied');
  <% } %>
}
</script></body></html>'''
        report = analyze(text)
        self.assertIn('jsp_scriptlet_masked', [d['code'] for d in report['diagnostics']])
        op = next(o for o in report['operations'] if o.get('route_template') == '/admin/save')
        self.assertEqual(op['request']['body']['value']['fields']['name']['source'], 'parameter')

    def test_string_holes_outside_jsp_files_stay_literals(self):
        report = analyze_sources([{'path': 'a.js', 'text': "function send(){return fetch('/x${y}');}"}], inventory=True)
        op = report['operations'][0]
        self.assertEqual(op['request']['url'], {'kind': 'literal', 'value': '/x${y}'})

    def test_jsp_script_with_form_csrf_field_promotes_catalog_binding(self):
        text = '''<html><body><script>
var token = '${_csrf.token}';
function saveA(x){return $.post('/a/save', {csrf_token: token, a: x});}
function saveB(y){return $.post('/b/save', {csrf_token: token, b: y});}
</script></body></html>'''
        catalog = compile_interfaces(analyze(text))[2]
        binding = catalog['api']['csrf_form']
        self.assertEqual(binding['field'], 'csrf_token')
        self.assertIn('script_text', binding)
        self.assertNotIn('runtime-csrf', json.dumps(catalog))


class ServletDispatchURLTest(unittest.TestCase):
    """Servlet-style request URLs: dispatch via inline query, page-relative paths.

    Legacy JSP/Servlet apps write $.ajax({url: "StudentServlet?method=List&t=" + ts});
    forward-based navigation (jsp:forward, servlet forwards) keeps the browser
    at the context root, so bare relative names resolve there.
    """

    def test_inline_query_with_trailing_dynamic_value_binds_params(self):
        report = analyze('''<html><body><script>
function loadList() {
  return $.ajax({method: 'post', url: 'StudentServlet?method=StudentList&t=' + new Date().getTime()});
}
</script></body></html>''')
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        self.assertEqual(op['http_method'], 'POST')
        self.assertEqual(op['route_template'], '/StudentServlet')
        self.assertEqual(op['request']['url'], {'kind': 'literal', 'value': '/StudentServlet'})
        self.assertEqual(op['request']['query']['fields']['method'], {'kind': 'literal', 'value': 'StudentList'})
        self.assertEqual(op['request']['query']['fields']['t']['kind'], 'transform')
        # The context-root assumption is recorded, not silently applied.
        self.assertTrue(any(d['code'] == 'relative_url_context_root' for d in op['diagnostics']))
        _, _, catalog = compile_interfaces(report)
        tool = next(t for t in catalog['tools'] if t['request'].get('query'))
        self.assertEqual(tool['request']['query']['method'], {'literal': 'StudentList'})
        # `t=<Date timestamp>` is cache busting, not a caller-supplied field:
        # the tool drops the pair and marks the request cache_bust instead of
        # asking the model for a timestamp.
        self.assertNotIn('query_t', tool['inputSchema']['properties'])
        self.assertTrue(tool['request'].get('cache_bust'))

    def test_all_literal_relative_url_splits_query_at_lowering(self):
        report = analyze('''<html><body><script>
function login() { return $.post('LoginServlet?method=Login', {}); }
</script></body></html>''')
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        self.assertEqual(op['route_template'], '/LoginServlet')
        _, _, catalog = compile_interfaces(report)
        tool = next(t for t in catalog['tools'] if 'Login' in t['name'])
        self.assertEqual(tool['request']['path'], '/LoginServlet')
        self.assertEqual(tool['request']['query'], {'method': {'literal': 'Login'}})

    def test_absolute_path_query_splits_without_context_root_note(self):
        report = analyze('''<html><body><script>
function load() { return $.get('/api/items?fixed=1'); }
</script></body></html>''')
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        self.assertEqual(op['route_template'], '/api/items')
        self.assertEqual(op['request']['query']['fields']['fixed'], {'kind': 'literal', 'value': '1'})
        self.assertFalse(any(d['code'] == 'relative_url_context_root' for d in report['diagnostics']))

    def test_relative_url_with_slash_is_not_normalized(self):
        # 'view/x' expresses its own base; the context-root assumption must
        # not rewrite it. The interface stays partial instead of guessing.
        report = analyze('''<html><body><script>
function go() { return $.get('view/items.jsp', {}); }
</script></body></html>''')
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        self.assertIsNone(op['route_template'])
        inventory = compile_interfaces(report)[0]
        interface = next(i for i in inventory['interfaces'] if i['source_kind'] == 'http_call')
        self.assertEqual(interface['status'], 'partial')


@contextmanager
def rendered_application(html=RENDERED):
    received = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == '/':
                body, kind = html.encode(), 'text/html; charset=utf-8'
            elif self.path == '/jquery.js':
                body, kind = (ROOT / 'analyzer/node_modules/jquery/dist/jquery.min.js').read_bytes(), 'application/javascript'
            else:
                received.append({'method': 'GET', 'path': self.path, 'csrf': self.headers.get('X-CSRF-Token')})
                body, kind = json.dumps({'ok': True}).encode(), 'application/json'
            self.send_response(200)
            self.send_header('Content-Type', kind)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
            received.append({'method': 'POST', 'path': self.path, 'body': body,
                             'csrf': self.headers.get('X-CSRF-Token')})
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'ok': True, 'assignment_id': 91}).encode())

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield 'http://127.0.0.1:' + str(server.server_port), received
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


class JSPRuntimeTest(unittest.TestCase):
    @unittest.skipUnless(chrome_available(), 'requires Chrome')
    def test_rendered_context_path_and_csrf_are_read_from_the_live_page(self):
        catalog = catalog_for(RENDERED and PAGE)
        tool = next(t for t in catalog['tools'] if 'path_binding' in t['request'])
        with rendered_application() as (url, received), BrowserSession({'base_url': url + '/'}) as browser:
            result = CapabilityRuntime(catalog, browser).call(tool['name'], {'url_0': '77', 'body_user_id': 'u-1'})
            self.assertFalse(result['isError'], result)
            self.assertEqual(received[-1]['method'], 'POST')
            self.assertEqual(received[-1]['path'], '/assets-app/backend/assets/77/assign')
            self.assertEqual(received[-1]['csrf'], 'runtime-csrf-9')
            self.assertEqual(json.loads(received[-1]['body']), {'user_id': 'u-1'})
            self.assertNotIn('runtime-csrf-9', json.dumps(result))


EASYUI_PAGE = '''<html><body>
<form id="addForm" method="post">
  <input name="name" required>
</form>
<button class="search-btn" key="range">range</button>
<button class="search-btn" key="avg">avg</button>
<script>
$(function () {
  $("#dataList").datagrid({method: "post", url: "StudentServlet?method=StudentList&t=" + new Date().getTime()});
  $.ajax({
    url: "ScoreServlet?method=getStatsList&courseid=" + $("#courseList").combobox('getValue') + "&searchType=" + $(".search-btn").attr("key"),
    dataType: 'json', success: function (rst) { console.log(rst.type); }
  });
  $("#addDialog").dialog({buttons: [{
    handler: function () {
      if (!$("#addForm").form("validate")) return;
      $.ajax({type: "post", url: "StudentServlet?method=AddStudent", data: $("#addForm").serialize()});
    }
  }]});
});
</script></body></html>'''


class EasyUiDataWidgetTest(unittest.TestCase):
    """EasyUI datagrid/combobox plugin calls are the app's read endpoints."""

    def test_datagrid_url_option_binds_list_request(self):
        report = analyze(EASYUI_PAGE)
        op = next(o for o in report['operations'] if 'StudentList' in json.dumps(o['request'].get('query', {})))
        self.assertEqual(op['http_method'], 'POST')
        inventory, _, catalog = compile_interfaces(report)
        tool = next(t for t in catalog['tools'] if t['request'].get('query', {}).get('method') == {'literal': 'StudentList'})
        self.assertEqual(tool['request']['path'], '/StudentServlet')
        # `t=<Date timestamp>` is cache busting, never a caller-supplied field.
        self.assertTrue(tool['request'].get('cache_bust'))
        self.assertNotIn('query_t', tool['inputSchema']['properties'])

    def test_dynamic_inline_query_binds_unknown_and_source_enumerated_dom(self):
        catalog = catalog_for(EASYUI_PAGE)
        tool = next(t for t in catalog['tools'] if t['request'].get('query', {}).get('method') == {'literal': 'getStatsList'})
        self.assertEqual(tool['request']['path'], '/ScoreServlet')
        self.assertEqual(tool['request']['query']['courseid'], {'arg': 'query_courseid'})
        # Two source-defined button keys: reading the first element would freeze
        # one value, so the tool exposes the source-declared set as an enum.
        prop = tool['inputSchema']['properties']['query_searchType']
        self.assertEqual(prop['enum'], ['range', 'avg'])

    def test_action_less_form_covered_by_serialize_tool_counts_once(self):
        inventory, _, catalog = compile_interfaces(analyze(EASYUI_PAGE))
        form_items = [i for i in inventory['interfaces'] if i.get('source_kind') == 'html_form']
        self.assertEqual(len(form_items), 1)
        self.assertEqual(form_items[0]['status'], 'duplicate')
        self.assertTrue(form_items[0]['covered_by'])
        coverage = inventory['coverage']
        self.assertEqual(coverage['duplicate_interfaces'], 1)
        self.assertEqual(coverage['partial_interfaces'], 0)
        # The serialized form's tool keeps the form_values contract.
        tool = next(t for t in catalog['tools'] if t['request'].get('form', {}).get('selector') == '#addForm')
        self.assertIn('form_values', tool['inputSchema']['properties'])


if __name__ == '__main__':
    unittest.main()
