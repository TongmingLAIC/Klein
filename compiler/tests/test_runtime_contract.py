import json
import unittest
from pathlib import Path

from fcompiler.frontend import collect_sources
from fcompiler.runtime_contract import analyze_forms, build_runtime_contract

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / 'tests/fixtures/runtime-contract'
SERVICE = 'apps/client/src/features/space/services/space-service.ts'


def catalog():
    return {
        'schema': 'fcompiler.catalog/1',
        'tools': [
            {
                'name': 'post_api_spaces_create_test',
                'description': 'create space',
                'inputSchema': {
                    'type': 'object',
                    'properties': {'body': {'type': 'object'}},
                    'required': ['body'],
                    'additionalProperties': False,
                },
                'outputSchema': {'type': 'object', 'properties': {'data': {}}},
                'request': {'method': 'POST', 'path': '/api/spaces/create'},
                'response': {'fields': {'data': ''}, 'mode': 'auto'},
                'evidence': [{'path': SERVICE, 'start': 8, 'end': 8}],
            },
            {
                'name': 'post_api_spaces_info_test',
                'description': 'read space',
                'inputSchema': {
                    'type': 'object',
                    'properties': {'body_spaceId': {}},
                    'required': ['body_spaceId'],
                    'additionalProperties': False,
                },
                'outputSchema': {'type': 'object', 'properties': {'data': {}}},
                'request': {'method': 'POST', 'path': '/api/spaces/info'},
                'response': {'fields': {'data': ''}, 'mode': 'auto'},
                'evidence': [{'path': SERVICE, 'start': 3, 'end': 3}],
            },
        ],
    }


class RuntimeContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sources, _ = collect_sources(FIXTURE)
        cls.forms = analyze_forms(cls.sources)

    def create_form(self):
        return next(item for item in self.forms['contracts']
                    if item['component']['path'].endswith('create-space-form.tsx'))

    def test_form_analyzer_recovers_zod_constraints_and_submit_chain(self):
        form = self.create_form()
        self.assertEqual(form['schema_var'], 'formSchema')
        self.assertEqual(form['resolver'], 'zod4Resolver')
        self.assertEqual(form['form_library'], 'mantine')
        self.assertEqual(form['fields']['name']['schema'], {'type': 'string', 'minLength': 2, 'maxLength': 100})
        self.assertEqual(form['fields']['slug']['schema']['pattern'], '^[a-zA-Z0-9][a-zA-Z0-9_-]*$')
        self.assertEqual(form['fields']['slug']['normalization'], ['trim'])
        self.assertTrue(form['fields']['name']['nonempty'])
        self.assertFalse(form['fields']['description']['nonempty'])
        self.assertEqual(form['initial_values'], {'name': '', 'slug': '', 'description': ''})
        self.assertEqual(form['submit']['handler'], 'handleSubmit')
        self.assertEqual(form['submit']['mutation_hook'], 'useCreateSpaceMutation')
        self.assertEqual(form['submit']['payload_fields'], ['name', 'slug', 'description'])
        self.assertEqual(form['submit']['request']['path'], '/spaces/create')
        self.assertEqual(form['submit']['request']['method'], 'POST')

    def test_form_analyzer_recovers_derivation_and_readback_candidate(self):
        form = self.create_form()
        derivation = form['derivations'][0]
        self.assertEqual(derivation['field'], 'slug')
        self.assertEqual(derivation['inputs'], ['name'])
        self.assertEqual(derivation['function_ref'], 'computeSpaceSlug')
        self.assertEqual(derivation['resolution'], 'known')
        self.assertTrue(derivation['function_evidence']['path'].endswith('lib/utils.tsx'))
        readback = form['submit']['readback_candidates'][0]
        self.assertEqual(readback['service_function'], 'getSpaceById')
        self.assertEqual(readback['path'], '/spaces/info')

    def test_contract_is_analysis_only_and_does_not_claim_native_binding(self):
        contract = build_runtime_contract(
            self.sources, catalog(), app_id='docmost', app_version='0.97.0',
            source_revision='docmost-0.97.0', compiler_revision='test-rev',
            only_component='create-space-form')
        self.assertEqual(contract['schema'], 'fcompiler.runtime-contract/1')
        self.assertEqual(contract['delivery_level'], 'analysis_only')
        self.assertEqual(contract['contract_revision'], 'proposal-1')
        self.assertEqual(len(contract['capabilities']), 1)
        capability = contract['capabilities'][0]
        self.assertEqual(capability['capability_id'], 'docmost.space.create')
        self.assertEqual(capability['catalog_refs']['http_create'], 'post_api_spaces_create_test')
        self.assertEqual(capability['catalog_refs']['read_by_id'], 'post_api_spaces_info_test')
        self.assertEqual(capability['required_inputs_by_phase']['commit'], ['name', 'slug', 'description'])
        self.assertEqual(capability['validated_draft_schema']['properties']['name']['minLength'], 2)
        self.assertEqual(capability['normalization']['slug'], ['trim'])
        self.assertEqual(capability['defaults']['description']['origin'], 'ui_initial_value')
        self.assertEqual(capability['defaults']['description']['task_acceptability'], 'runtime_decision')
        self.assertEqual(capability['derivations'][0]['function_ref'], 'computeSpaceSlug')
        self.assertEqual(capability['human_surface']['binding_status'], 'source_located')
        self.assertEqual(capability['human_surface']['form_candidate']['selector'], 'form:has(#name):has(#slug):has(#description)')
        self.assertEqual(capability['human_surface']['form_candidate']['action_path'], '/api/spaces/create')
        self.assertEqual(capability['readback']['query_path'], '/api/spaces/info')
        self.assertEqual([item['selector'] for item in capability['input_bindings']], ['#name', '#slug', '#description'])
        self.assertEqual(capability['input_bindings'][0]['field_key'], 'name')
        self.assertEqual(capability['input_bindings'][0]['resolution'], 'static_candidate')
        self.assertTrue(capability['human_surface']['form_candidate']['live_discovery_required'])
        self.assertIn('current page URL and unique live form instance', capability['live_discovery_required'])
        self.assertIsNone(capability['human_surface']['adapter_artifact'])
        self.assertEqual(capability['human_surface']['validation'], 'not_run')
        self.assertEqual(capability['effects']['http_create']['effect_class'], 'commit_write')
        self.assertEqual(capability['effects']['read_by_id']['effect_class'], 'read')
        self.assertEqual(capability['readback']['pointer_base'], 'mcp_tools_call_result')
        self.assertEqual(capability['readback']['query_id_argument'], 'body_spaceId')
        self.assertIsNone(capability['readback']['created_id_pointer'])
        self.assertEqual(capability['readback']['resolution'], 'unknown')
        self.assertEqual(capability['settlement']['resolution'], 'unknown')
        self.assertTrue(any('Native draft' in item for item in capability['unresolved']))
        self.assertNotIn('execution', contract)
        # Evidence must carry source hashes and never credentials.
        hashed = [item for item in contract['evidence'] if 'sha256' in item]
        self.assertTrue(hashed)
        self.assertNotIn('password', json.dumps(contract).lower())

    def test_contract_keeps_unknowns_when_form_has_no_readback_tool(self):
        data = catalog()
        data['tools'] = [tool for tool in data['tools'] if tool['name'] != 'post_api_spaces_info_test']
        contract = build_runtime_contract(self.sources, data, app_id='docmost', only_component='create-space-form')
        capability = contract['capabilities'][0]
        self.assertIsNone(capability['catalog_refs']['read_by_id'])
        self.assertIn('No readback tool was matched for this create path', capability['unresolved'])


if __name__ == '__main__':
    unittest.main()
