import json
import unittest
from pathlib import Path

from fcompiler.frontend import collect_sources
from fcompiler.runtime_contract import analyze_forms, build_runtime_contract

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / 'tests/fixtures/jquery-form'
PAGE = 'view/demo.jsp'
# The committed synthetic fixture exercises parser contracts only. It is not
# the unavailable upstream business JSP and is not real-site acceptance.


def catalog():
    def tool(name, method, path, method_param, selector=None):
        request = {'method': method, 'path': path}
        if method_param:
            request['query'] = {'method': {'literal': method_param}}
        if selector:
            request['form'] = {'selector': selector, 'require_visible': True}
        return {
            'name': name,
            'description': name,
            'inputSchema': {'type': 'object', 'properties': {}, 'additionalProperties': False},
            'outputSchema': {'type': 'object', 'properties': {'data': {}}, 'required': ['data'], 'additionalProperties': False},
            'request': request,
            'response': {'fields': {'data': ''}, 'mode': 'auto'},
            'evidence': [{'path': PAGE, 'start': 60, 'end': 65}],
        }

    return {
        'schema': 'fcompiler.catalog/1',
        'tools': [
            tool('post_score_add', 'POST', '/ScoreServlet', 'AddScore', '#addForm'),
            tool('post_score_edit', 'POST', '/ScoreServlet', 'EditScore', '#editForm'),
            tool('post_score_import', 'POST', '/ScoreServlet', 'ImportScore', '#importForm'),
            tool('post_score_list', 'POST', '/ScoreServlet', 'ScoreList', None),
            tool('post_student_list', 'POST', '/StudentServlet', 'StudentList', None),
        ],
    }


class JQueryFormContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sources, _ = collect_sources(FIXTURE)
        cls.forms = analyze_forms(cls.sources)

    def test_jsp_scripts_parse_and_forms_are_recovered(self):
        self.assertEqual([d['code'] for d in self.forms['diagnostics']
                          if d['code'] == 'parse_error'], [])
        selectors = {(c['component']['name'], json.dumps(c['submit']['request'].get('query'), sort_keys=True))
                     for c in self.forms['contracts']}
        self.assertIn(('#addForm', '{"method": "AddScore"}'), selectors)
        self.assertIn(('#importForm', '{"method": "ImportScore"}'), selectors)

    def test_ajax_form_pairing_via_serialize(self):
        form = next(c for c in self.forms['contracts'] if c['component']['name'] == '#addForm')
        request = form['submit']['request']
        # 'ScoreServlet?method=AddScore&t='+Date.now() -> static prefix, cache buster dropped
        self.assertEqual(request['path'], '/ScoreServlet')
        self.assertEqual(request['method'], 'POST')
        self.assertEqual(request['query'], {'method': 'AddScore'})
        # EasyUI data-options -> required; widget classes -> schema types
        self.assertEqual(form['fields']['studentid']['required'], True)
        self.assertEqual(form['fields']['courseid']['required'], False)
        self.assertEqual(form['fields']['score']['schema']['type'], 'number')
        self.assertEqual(form['submit']['payload_fields'], ['studentid', 'courseid', 'score'])
        # Real control ids, not '#'+field guesses
        self.assertEqual([c['selector'] for c in form['controls']],
                         ['#add_name', '#add_course', '#add_score'])
        # datagrid({url}) is a readback surface: same servlet, list verb first
        readbacks = form['submit']['readback_candidates']
        self.assertEqual(readbacks[0]['path'], '/ScoreServlet')
        self.assertEqual(readbacks[0]['query'], {'method': 'ScoreList'})

    def test_native_submit_uses_form_action(self):
        form = next(c for c in self.forms['contracts'] if c['component']['name'] == '#importForm')
        request = form['submit']['request']
        self.assertEqual(request['path'], '/ScoreServlet')
        self.assertEqual(request['query'], {'method': 'ImportScore'})
        self.assertEqual(form['fields']['importScore']['schema']['type'], 'string')

    def test_capability_binds_catalog_tool_by_query(self):
        contract = build_runtime_contract(self.sources, catalog(), app_id='demo',
                                          compiler_revision='test-rev')
        by_id = {item['capability_id']: item for item in contract['capabilities']}
        self.assertIn('demo.ScoreServlet.AddScore', by_id)
        self.assertIn('demo.ScoreServlet.ImportScore', by_id)
        capability = by_id['demo.ScoreServlet.AddScore']
        # Query disambiguation must pick the AddScore tool, never EditScore.
        self.assertEqual(capability['catalog_refs']['http_create'], 'post_score_add')
        self.assertEqual(capability['catalog_refs']['read_by_id'], 'post_score_list')
        self.assertEqual(capability['required_inputs_by_phase']['commit'], ['studentid'])
        self.assertEqual(capability['input_bindings'][0]['selector'], '#add_name')
        self.assertEqual(capability['human_surface']['form_candidate']['selector'],
                         'form:has(#add_name):has(#add_course):has(#add_score)')
        self.assertEqual(capability['human_surface']['controls'][0]['selector'], '#add_name')

    def test_conflicting_query_tools_are_rejected_not_guessed(self):
        data = catalog()
        data['tools'] = [tool for tool in data['tools']
                         if tool['name'] not in ('post_score_import', 'post_score_list')]
        contract = build_runtime_contract(self.sources, data, app_id='demo')
        self.assertNotIn('demo.ScoreServlet.ImportScore',
                         [item['capability_id'] for item in contract['capabilities']])
        note = next(d for d in contract['analysis']['diagnostics']
                    if d.get('code') == 'catalog_tool_not_matched')
        self.assertEqual(note['request'], 'POST /ScoreServlet')


if __name__ == '__main__':
    unittest.main()
