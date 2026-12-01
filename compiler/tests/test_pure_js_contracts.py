"""Pure-JS frontend parsing: native DOM bindings, XMLHttpRequest transport, element closure.

Legacy JSP-era pages pair templates with plain external scripts: native
`document.getElementById(...).addEventListener(...)` handlers issuing fetch or
XMLHttpRequest calls. These tests pin the parsing contract for that style —
no framework, no bundler.
"""
import unittest

from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces


def analyze(**files):
    return analyze_sources([{'path': p, 'text': t} for p, t in files.items()], inventory=True)


PURE_JS_PAGE = {
    'page.html': '''<!DOCTYPE html><html><body>
<form id="save"><input id="title" name="title" required><button type="submit">Save</button></form>
<script src="app.js"></script></body></html>''',
    'app.js': '''
document.getElementById('save').addEventListener('submit', function (event) {
  event.preventDefault();
  var title = document.getElementById('title').value;
  fetch('/api/items', {method: 'POST', body: JSON.stringify({title: title})})
    .then(function (r) { return r.json(); });
});
''',
}


class NativeDOMBindingTest(unittest.TestCase):
    def test_addEventListener_closes_template_element_to_request(self):
        report = analyze(**PURE_JS_PAGE)
        op = next(o for o in report['operations'] if o['source_kind'] == 'http_call')
        trigger = op['triggers'][0]
        self.assertEqual(trigger['event'], 'submit')
        self.assertEqual(trigger['selector'], '#save')
        self.assertTrue(trigger['element_id'], 'native bindings must name an indexed element')
        elements = {e['element_id'] for e in report['elements']}
        self.assertIn(trigger['element_id'], elements)

    # Note: the sibling test in upstream (cross-file twin merge into one UI
    # graph node) exercises build_ui_graph, which this repository does not
    # vendor; the analyzer-level contract above is the equivalent pin here.


class XMLHttpRequestTest(unittest.TestCase):
    def test_get_request_binds_route_template_and_path_argument(self):
        report = analyze(**{
            'app.js': '''
function loadItem(id) {
  var xhr = new XMLHttpRequest();
  xhr.open('get', '/api/items/' + encodeURIComponent(id));
  xhr.onload = function () { console.log(xhr.responseText); };
  xhr.send();
}
''',
        })
        op = next(o for o in report['operations'] if o['request'].get('transport') == 'xhr')
        self.assertEqual(op['http_method'], 'GET')
        self.assertEqual(op['route_template'], '/api/items/{arg0}')
        inventory, _, catalog = compile_interfaces(report)
        interface = next(i for i in inventory['interfaces'] if i['source_kind'] == 'http_call')
        self.assertEqual(interface['status'], 'callable')
        tool = next(t for t in catalog['tools'] if 'path_0' in t['inputSchema']['properties'])
        self.assertEqual(tool['request']['method'], 'GET')

    def test_post_json_binds_body_header_and_encoding(self):
        report = analyze(**{
            'page.html': '<form id="f"><input id="a" name="a" required><button type="submit">Go</button></form>',
            'app.js': '''
function createItem() {
  var xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/items');
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.send(JSON.stringify({a: document.getElementById('a').value}));
}
''',
        })
        op = next(o for o in report['operations'] if o['request'].get('transport') == 'xhr')
        self.assertEqual(op['http_method'], 'POST')
        self.assertEqual(op['request']['encoding'], 'json')
        self.assertEqual(op['request']['headers']['fields']['Content-Type'], {'kind': 'literal', 'value': 'application/json'})
        self.assertEqual(op['request']['body']['value']['fields']['a']['source'], 'dom_value')
        _, _, catalog = compile_interfaces(report)
        tool = next(t for t in catalog['tools'] if t['request'].get('method') == 'POST')
        self.assertEqual(list(tool['inputSchema']['properties']), ['body_a'])

    def test_open_site_is_not_reported_as_unresolved(self):
        # The operation is created at send(); the open() site must be linked,
        # not left behind as a misleading "unresolved request-like site".
        report = analyze(**{
            'app.js': '''
function ping() {
  var xhr = new XMLHttpRequest();
  xhr.open('GET', '/health');
  xhr.send();
}
''',
        })
        self.assertTrue(any(o['request'].get('transport') == 'xhr' for o in report['operations']))
        inventory, _, _ = compile_interfaces(report)
        unresolved = [i for i in inventory['interfaces']
                      if any('Unresolved request-like site' in b for b in i.get('blockers', []))]
        self.assertEqual(unresolved, [])

    def test_unsent_xhr_open_stays_an_honest_candidate(self):
        # open() without a reachable send() proves nothing about the wire:
        # the site remains a partial candidate instead of a fabricated tool.
        report = analyze(**{
            'app.js': '''
function load(url, dynamic) {
  var xhr = new XMLHttpRequest();
  xhr.open(dynamic ? 'GET' : 'POST', url);
  if (!dynamic) xhr.send();
}
''',
        })
        inventory, _, catalog = compile_interfaces(report)
        self.assertEqual(catalog['tools'], [])


if __name__ == '__main__':
    unittest.main()
