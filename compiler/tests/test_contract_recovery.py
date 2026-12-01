"""Client-declared payload shapes recovered from initializers, call sites and state writes."""
import json
import unittest

from fcompiler.capabilities import validate_catalog
from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces

CLIENT = '''
function store(record) {
  const data = {csrf_token: 'runtime-placeholder', record: record};
  data.force = 1;
  return $.post('/records/store', data);
}
'''

CALLER = '''
function submit() {
  const record = {name: $('#name').val(), amount: $('#amount').val()};
  store(record);
}
'''

UNREACHABLE = """
function store(payload) {
  const data = {payload: payload};
  return $.post('/records/store', data);
}
"""

DYNAMIC_CALLER = """
function submit() {
  store(buildRecord());
}
"""

STATE_QUERY = '''
let state = {keyword: '', department: '', status: '', page: 1};

function loadList() {
  return $.ajax({
    url: '/api/employees',
    method: 'GET',
    data: {page: state.page, pageSize: 10, keyword: state.keyword,
           department: state.department, status: state.status}
  });
}

function applyFilters(filters) {
  state.keyword = filters.keyword;
  state.page = 1;
}
'''


def compile_sources(*files):
    report = analyze_sources([{'path': name, 'text': text} for name, text in files], inventory=True)
    return report, compile_interfaces(report)


def body_of(catalog):
    tool = next(t for t in catalog['tools'] if t['request'].get('path') == '/records/store')
    return tool, tool['inputSchema']['properties']


def body_schema(properties):
    return next((value for name, value in properties.items() if name.startswith('body')), None)


class ContractRecoveryTest(unittest.TestCase):
    def test_initializer_and_call_site_shapes_merge_into_a_schema(self):
        report, (_, _, catalog) = compile_sources(('client.js', CLIENT), ('caller.js', CALLER))
        validate_catalog(catalog)
        tool, properties = body_of(catalog)
        body = body_schema(properties)
        self.assertEqual(tool['request']['path'], '/records/store')
        self.assertIsNotNone(body, tool['inputSchema'])
        self.assertEqual(body['type'], 'object')
        # csrf_token is runtime-only and must never become a model-facing property.
        self.assertNotIn('csrf_token', body.get('properties', {}))
        self.assertIn('force', body.get('properties', {}))
        self.assertEqual(body['properties']['force'], {'type': 'number'})
        record = body['properties']['record']
        self.assertEqual(record['type'], 'object')
        self.assertEqual(set(record['properties']), {'name', 'amount'})
        # Recovered objects stay open: the schema is a client hint, not a server contract.
        self.assertTrue(record.get('additionalProperties'))
        self.assertEqual(record.get('required', []), [])

    def test_unreachable_parameter_stays_unbound(self):
        report, (_, _, catalog) = compile_sources(('client.js', UNREACHABLE))
        tool, properties = body_of(catalog)
        self.assertEqual(properties.get('body_payload'), {})
        self.assertNotIn('name', json.dumps(properties))

    def test_dynamic_call_argument_does_not_fabricate_fields(self):
        report, (_, _, catalog) = compile_sources(('client.js', CLIENT), ('caller.js', DYNAMIC_CALLER))
        tool, properties = body_of(catalog)
        body = body_schema(properties)
        self.assertEqual(body.get('properties', {}).get('record'), {})

    def test_state_member_query_fields_recover_scalar_schemas(self):
        report, (_, _, catalog) = compile_sources(('app.js', STATE_QUERY))
        validate_catalog(catalog)
        tool = next(t for t in catalog['tools'] if t['request']['path'] == '/api/employees')
        properties = tool['inputSchema']['properties']
        self.assertEqual(set(properties), {'query_page', 'query_keyword', 'query_department', 'query_status'})
        # Each query field is one member of the state object, not the whole object.
        self.assertEqual(properties['query_page'], {'type': 'number'})
        self.assertEqual(properties['query_keyword'], {'type': 'string'})
        self.assertEqual(properties['query_department'], {'type': 'string'})
        self.assertEqual(properties['query_status'], {'type': 'string'})
        self.assertEqual(tool['request']['query']['page'], {'arg': 'query_page'})
        inputs = [i for op in report['operations'] for i in op.get('inputs', [])]
        page = next(i for i in inputs if i.get('name') == 'state.page')
        self.assertEqual(page['schema'], {'type': 'number'})

    def test_recovered_schema_is_marked_and_evidence_is_kept(self):
        report, (_, _, catalog) = compile_sources(('client.js', CLIENT), ('caller.js', CALLER))
        inputs = [i for op in report['operations'] for i in op.get('inputs', [])]
        recovered = [i for i in inputs if i.get('contract')]
        self.assertTrue(recovered)
        self.assertTrue(all('evidence' in i for i in recovered))
        self.assertTrue(all('client_declared' in (i.get('contract') or '') for i in recovered))


if __name__ == '__main__':
    unittest.main()
