"""Pure string normalizers ($.trim / native .trim) and numeric id transforms must stay bindable.

Regression for the crudManage case: $.trim(...) body fields became
`unknown`, silently demoting POST /api/addEmployee and PUT /api/employees/{id}
to partial; Number(...) around a DOM attribute blocked GET /api/employees/{id}
from binding its path segment.
"""
import unittest

from fcompiler.capabilities import validate_catalog
from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces

APP = '''
function loadList() {
  return $.ajax({url: '/api/employees', method: 'GET', dataType: 'json'});
}

function loadDetail(id) {
  return $.get('/api/employees/' + Number($('#tbody [data-act]').attr('data-id')));
}

function addEmployee() {
  const data = {
    name: $.trim($('#fmName').val()),
    gender: $('#fmGender').val(),
    phone: $.trim($('#fmPhone').val()),
    status: Number($('#fmStatus').val())
  };
  return $.ajax({url: '/api/addEmployee', method: 'POST',
                 contentType: 'application/json; charset=utf-8',
                 data: JSON.stringify(data), dataType: 'json'});
}

function updateEmployee() {
  const data = {
    name: $('#fmName').val().trim(),
    gender: $('#fmGender').val()
  };
  return $.ajax({url: '/api/employees/' + $('#fmId').val(), method: 'PUT',
                 contentType: 'application/json; charset=utf-8',
                 data: JSON.stringify(data), dataType: 'json'});
}
'''


def compile_app():
    report = analyze_sources([{'path': 'js/app.js', 'text': APP}], inventory=True)
    inventory, graph, catalog = compile_interfaces(report)
    return report, inventory, catalog


class TrimAndNumericPathTest(unittest.TestCase):
    def test_trim_fields_bind_as_string(self):
        _, inventory, catalog = compile_app()
        validate_catalog(catalog)
        add = next(t for t in catalog['tools'] if 'addEmployee' in t['name'])
        props = add['inputSchema']['properties']
        self.assertEqual(props['body_name']['type'], 'string')
        self.assertEqual(props['body_phone']['type'], 'string')
        self.assertEqual(props['body_gender']['type'], 'string')
        self.assertEqual(props['body_status']['type'], 'number')
        self.assertIn('body_name', add['inputSchema']['required'])

    def test_no_trim_unresolved_call_blockers(self):
        _, inventory, _ = compile_app()
        for item in inventory['interfaces']:
            for blocker in item['blockers']:
                self.assertNotIn('$.trim', blocker)
        diagnostics = [d['message'] for d in inventory['diagnostics'] if 'unresolved' in d.get('code', '')]
        self.assertFalse(any('$.trim' in m for m in diagnostics))

    def test_numeric_dom_id_binds_path_segment(self):
        _, inventory, catalog = compile_app()
        validate_catalog(catalog)
        detail = [t for t in catalog['tools']
                  if t['request'].get('path', '').startswith('/api/employees/')
                  or any('api/employees/' in str(p.get('literal', '')) for p in t['request'].get('path_binding', {}).get('parts', []))]
        self.assertTrue(detail, 'GET /api/employees/{id} detail tool missing from catalog')

    def test_native_trim_binds_put_body(self):
        _, inventory, catalog = compile_app()
        validate_catalog(catalog)
        updates = [t for t in catalog['tools'] if t['request']['method'] == 'PUT']
        self.assertTrue(updates, 'PUT /api/employees/{id} update tool missing from catalog')
        props = updates[0]['inputSchema']['properties']
        self.assertEqual(props['body_name']['type'], 'string')

    def test_coverage_all_callable(self):
        _, inventory, _ = compile_app()
        self.assertEqual(inventory['coverage']['interfaces'], inventory['coverage']['callable_interfaces'])
        self.assertEqual(inventory['coverage']['partial_interfaces'], 0)


def compile_one(name, text):
    report = analyze_sources([{'path': 'app.js', 'text': text}], inventory=True)
    return compile_interfaces(report)


class UnknownFieldDegradationTest(unittest.TestCase):
    """P0: field-level unknowns inside body/query degrade to parameters; root-level and URL unknowns still veto.

    P1 refines this: registry-listed pure functions (lodash trim, Date methods,
    parseInt, native string methods) upgrade those fields to precise types, so
    the P0 loose-scalar path only fires for genuinely unknown functions.
    """

    # `decodePayload` is intentionally not in the pure-function registry.
    UNKNOWN_FIELD = ("function f(){const d={name:decodePayload($('#fmName').val()),"
                     "ts:new Date().toISOString(),clean:$('#fmPhone').val().replace(/\\s+/g,'-')};"
                     "return $.ajax({url:'/api/x',method:'POST',contentType:'application/json',"
                     "data:JSON.stringify(d)});}")

    def test_arbitrary_unresolved_expressions_become_callable_parameters(self):
        _, inventory, catalog = compile_one('field', self.UNKNOWN_FIELD)
        validate_catalog(catalog)
        add = next(t for t in catalog['tools'] if 'api/x' in t['request'].get('path', ''))
        props = add['inputSchema']['properties']
        self.assertIn('body_name', props)
        self.assertEqual(props['body_name']['type'], ['string', 'number', 'boolean', 'null'])
        self.assertIn('decodePayload', props['body_name']['description'])
        self.assertIn('body_ts', props)
        self.assertIn('body_clean', props)

    def test_registry_functions_upgrade_to_precise_types(self):
        # _.trim / new Date().toISOString() are registry rows: precise types,
        # not loose unknown parameters.
        code = ("function f(){const d={name:_.trim($('#fmName').val()),"
                "ts:new Date().toISOString(),n:parseInt($('#fmAge').val(),10)};"
                "return $.ajax({url:'/api/x',method:'POST',contentType:'application/json',"
                "data:JSON.stringify(d)});}")
        _, inventory, catalog = compile_one('registry', code)
        validate_catalog(catalog)
        add = next(t for t in catalog['tools'] if 'api/x' in t['request'].get('path', ''))
        props = add['inputSchema']['properties']
        self.assertEqual(props['body_name']['type'], 'string')
        self.assertEqual(props['body_ts']['type'], 'string')
        self.assertEqual(props['body_n']['type'], 'number')
        self.assertNotIn('could not resolve', props['body_name']['description'])

    def test_root_level_unknown_body_still_vetoes(self):
        inventory, _, catalog = compile_one('root',
            "function f(p){return $.ajax({url:'/api/x',method:'POST',contentType:'application/json',"
            "data:JSON.stringify(buildPayload(p))});}")
        self.assertEqual(len(catalog['tools']), 0)
        self.assertTrue(any(x['status'] == 'partial' for x in inventory['interfaces']))
        self.assertTrue(any('Unresolved value at body:' in b for x in inventory['interfaces'] for b in x['blockers']))

    def test_unknown_url_still_vetoes(self):
        inventory, _, catalog = compile_one('url',
            "function f(){return $.ajax({url:buildUrl(),method:'POST'});}")
        self.assertEqual(len(catalog['tools']), 0)
        self.assertTrue(any('not statically bound' in b for x in inventory['interfaces'] for b in x['blockers']))

    def test_request_interceptor_still_blocks_whole_request(self):
        _, _, catalog = compile_one('interceptor',
            "import axios from 'axios';const a=axios.create();a.interceptors.request.use(r=>sign(r));"
            "export function create(name){return a.post('/users',{name});}")
        self.assertEqual(len(catalog['tools']), 0)


if __name__ == '__main__':
    unittest.main()
