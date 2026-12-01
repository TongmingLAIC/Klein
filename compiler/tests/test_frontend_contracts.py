"""Behavioral contracts for frontend-only compilation, including unsafe inference cases."""
import json
from pathlib import Path
import tempfile
import unittest
from fcompiler.frontend import analyze_sources

ROOT = Path(__file__).resolve().parents[1]


def analyze(**files):
    return analyze_sources([{'path': p, 'text': text} for p, text in files.items()])


class FrontendContractsTest(unittest.TestCase):
    def test_unresolved_nested_dom_instance_write_does_not_abort_inventory(self):
        report = analyze_sources([{'path': 'editor.ts', 'text': '''
class Editor {
 constructor(container) { this.container=container; this.setup(); }
 setup() { this.textarea=this.container.querySelector('textarea'); this.textarea._editor=this; fetch('/ready'); }
}
new Editor(document.querySelector('.editor'));
'''}], inventory=True)
        self.assertTrue(any(o['route_template'] == '/ready' for o in report['operations']))

    def test_three_frontends_recover_same_request_and_response_without_backend(self):
        # Posix-style source paths keep module resolution working on Windows checkouts.
        sources = [{'path': p.relative_to(ROOT / 'examples/frontend').as_posix(), 'text': p.read_text(encoding='utf-8')}
                   for p in sorted((ROOT / 'examples/frontend').rglob('*')) if p.is_file()]
        report = analyze_sources(sources)
        ops = {o['framework']: o for o in report['operations'] if o['framework'] != 'javascript'}
        self.assertEqual(set(ops), {'jquery', 'vue', 'react'})
        for framework, op in ops.items():
            with self.subTest(framework=framework):
                self.assertEqual(op['route_template'], '/api/assets/{arg0}/assign')
                self.assertEqual(op['http_method'], 'POST')
                self.assertTrue(op['request_resolved'], op)
                self.assertEqual(op['validation'], 'static_only')
                self.assertTrue(any(r['pointer'] == '/assignment_id' for r in op['response_reads']))
                self.assertTrue(op['controls'])
                body = op['request']['body']
                if body['kind'] == 'json': body = body['value']
                self.assertEqual(set(body['fields']), {'user_id'})
                self.assertEqual(body['fields']['user_id']['source'], {'react':'react_state','vue':'vue_state','jquery':'dom_value'}[framework])
        self.assertEqual(ops['react']['call_chain'][-1]['path'], 'react/api.ts')
        self.assertEqual(ops['vue']['call_chain'][-1]['path'], 'vue/api.ts')
        self.assertEqual(report['events'][0]['delegated_selector'], '#assign')

    def test_vue_options_and_inline_handlers_resolve_this_and_state(self):
        report = analyze(**{'Page.vue': '''<template><form @submit.prevent="save()"><input v-model="form.name" required /></form></template>
<script>
export default {
 data() {return {form: {name: ''}};},
 methods: {async save() {
   const r=await fetch('/users', {method:'POST',body:JSON.stringify({name:this.form.name})});
   const result=await r.json(); console.log(result.id);
 }}
};
</script>'''})
        ops = [o for o in report['operations'] if o['entry'].get('kind') != 'function_candidate']
        self.assertEqual(len(ops), 1)
        self.assertTrue(ops[0]['request_resolved'], ops[0])
        self.assertEqual(ops[0]['inputs'][0]['name'], 'form.name')
        self.assertEqual(report['controls'][0]['binding']['name'], 'form.name')
        self.assertEqual(ops[0]['response_reads'][0]['pointer'], '/id')

    def test_shadowed_names_do_not_become_network_or_framework_primitives(self):
        report=analyze(**{'a.tsx': '''import axios from 'axios';
function fake(fetch, axios) { return axios.post('/fake', fetch('/also-fake')); }
function real() {return fetch('/real');}
function jquery($) {return $.ajax({url:'/fake'});}
'''})
        self.assertEqual([o['route_template'] for o in report['operations']], ['/real'])

    def test_reexports_and_destructured_parameters_bind_actual_fields(self):
        report=analyze(**{'api.ts': "export function send({name}) {return fetch('/users',{method:'POST',body:JSON.stringify({name})});}",
                          'index.ts': "export {send as create} from './api';",
                          'Page.tsx': "import {create} from './index'; export default function Page({name}) {function submit(){return create({name});} return <button onClick={submit}/>;}"})
        op=next(o for o in report['operations'] if o['framework']=='react')
        self.assertTrue(op['request_resolved'],op)
        self.assertEqual(op['request']['body']['value']['fields']['name']['source'],'parameter')
        self.assertEqual(op['call_chain'][-1]['path'],'api.ts')

    def test_react_setter_does_not_replace_current_state_with_next_value(self):
        report=analyze(**{'Page.jsx': "import {useState} from 'react';function Page(){const [name,setName]=useState('old');function submit(){setName('next');return fetch('/users',{method:'POST',body:JSON.stringify({name})});}return <button onClick={submit}/>;}"})
        op=next(o for o in report['operations'] if o['framework']=='react')
        self.assertEqual(op['request']['body']['value']['fields']['name']['kind'],'input')
        self.assertEqual(op['inputs'][0]['source'],'react_state')
        self.assertIn('react_state_snapshot',[d['code'] for d in op['diagnostics']])

    def test_interceptors_unknown_encoding_and_branch_merge_are_partial(self):
        report=analyze(**{'api.js': '''import axios from 'axios';
const client=axios.create({baseURL:'/api'});
client.interceptors.response.use(r=>r.data);
export async function send(name) {return client.post('/users',{name});}
export function encoded(name) {return fetch('/encoded',{method:'POST',body:encodePayload(name)});}
export function conditional(flag) {let url='/first';if(flag){url='/second';}return fetch(url);}
'''})
        self.assertGreaterEqual(len(report['operations']),3)
        self.assertTrue(all(not o['request_resolved'] for o in report['operations']))
        encoded=next(o for o in report['operations'] if o['route_template']=='/encoded')
        self.assertTrue(encoded['unresolved'])
        conditional=next(o for o in report['operations'] if o['call_chain'][0]['name']=='conditional')
        self.assertIsNone(conditional['route_template'])

    def test_jquery_form_encoding_is_not_silently_labeled_json(self):
        report=analyze(**{'a.js': "$('#form').on('submit',function(){return $.post('/users',{name:$('#name').val()});});"})
        self.assertTrue(report['operations'])
        for op in report['operations']:
            self.assertEqual(op['request']['encoding'],'form_urlencoded')
            self.assertFalse(op['request_resolved'])

    def test_unknown_spread_and_mutating_helpers_are_not_claimed_resolved(self):
        report=analyze(**{'a.js': "function send(extra){const cfg={method:'POST',...extra};return fetch('/users',cfg);} function other(){const x={name:'a'};mutate(x);return fetch('/users',{method:'POST',body:JSON.stringify(x)});}"})
        self.assertEqual(len(report['operations']),2)
        self.assertTrue(all(not o['request_resolved'] for o in report['operations']))

    def test_large_incremental_stdin_is_read_until_eof(self):
        import subprocess
        import time
        payload=json.dumps([{'path':'large.js','text':'/*'+('x'*1_000_000)+"*/function read(){return fetch('/records');}"}]).encode()
        process=subprocess.Popen(['node',str(ROOT/'analyzer/src/frontend_contracts.mjs')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        try:
            process.stdin.write(payload[:32]);process.stdin.flush();time.sleep(.25)
            for offset in range(32,len(payload),32768):
                process.stdin.write(payload[offset:offset+32768]);process.stdin.flush()
            process.stdin.close();process.stdin=None
            stdout,stderr=process.communicate(timeout=30)
            self.assertEqual(process.returncode,0,stderr.decode())
            self.assertEqual(json.loads(stdout)['operations'][0]['route_template'],'/records')
        finally:
            if process.poll() is None:process.kill();process.wait()

    def test_mutated_configuration_does_not_reuse_stale_initializer(self):
        report=analyze(**{'api.js': "import axios from 'axios';const cfg={baseURL:'/old'};cfg.baseURL='/new';const client=axios.create(cfg);export function send(){return client.post('/users',{});}"})
        self.assertFalse(report['operations'][0]['request_resolved'])
        self.assertTrue(report['operations'][0]['diagnostics'])

    def test_unknown_response_type_preserves_json_values_without_claiming_a_type(self):
        from fcompiler.capabilities import check_schema, validate_value, CapabilityRuntime
        from tests.test_capabilities import catalog, create_tool
        check_schema({})
        for value in [91, 'assignment-91', None, {'nested': [True, 7]}]:
            validate_value(value, {})
            tool=create_tool();tool['outputSchema']['properties']['id']={}
            result=CapabilityRuntime(catalog(tool),lambda *_: {'status':200,'data':{'id':value,'name':'A'}}).call('create_record',{'name':'A'})
            self.assertFalse(result['isError'])
            self.assertEqual(result['structuredContent']['id'],value)
        for value in [float('nan'), object(), {'x': float('inf')}]:
            with self.assertRaises(ValueError):validate_value(value,{})

    def test_imported_client_interceptors_and_conditional_calls_remain_partial(self):
        report=analyze(**{'client.js': "import axios from 'axios';const client=axios.create({baseURL:'/api'});client.interceptors.response.use(r=>r.data);export default client;",
                          'api.js': "import client from './client';export function send(name){return client.post('/users',{name});} function choose(flag){return flag?fetch('/a'):fetch('/b');}"})
        self.assertEqual(len(report['operations']),3)
        self.assertTrue(all(not o['request_resolved'] for o in report['operations']))
        self.assertIn('interceptor_or_defaults',[d['code'] for d in report['operations'][0]['diagnostics']])

    def test_unsupported_loop_reports_omitted_request_candidate(self):
        report=analyze(**{'a.js': "function send(items){for(const item of items){fetch('/users',{method:'POST',body:JSON.stringify(item)});}}"})
        self.assertEqual(report['operations'],[])
        self.assertIn('unanalyzed_request_candidate',[d['code'] for d in report['diagnostics']])

    def test_parse_errors_and_dynamic_imports_are_visible(self):
        report=analyze(**{'bad.ts':'export function {', 'ok.ts':"async function send(){const api=await import(moduleName);return fetch(api.url);}"})
        self.assertIn('parse_error',[d['code'] for d in report['diagnostics']])
        self.assertFalse(report['operations'][0]['request_resolved'])
        self.assertTrue(report['operations'][0]['unresolved'])


    def test_passthrough_request_interceptor_keeps_the_contract(self):
        report=analyze_sources([{'path':'app.js','text':"import axios from 'axios';const client=axios.create({baseURL:'/api'});client.interceptors.request.use(config=>config);export function send(name){return client.post('/users',{name});}"}],inventory=True)
        from fcompiler.interfaces import compile_interfaces
        catalog=compile_interfaces(report)[2]
        self.assertEqual(len(catalog['tools']),1)
        self.assertEqual(catalog['tools'][0]['request']['path'],'/api/users')

    def test_mutating_request_interceptor_still_blocks_the_contract(self):
        report=analyze_sources([{'path':'app.js','text':"import axios from 'axios';const client=axios.create({baseURL:'/api'});client.interceptors.request.use(config=>{config.headers.Authorization='secret';return config;});export function send(name){return client.post('/users',{name});}"}],inventory=True)
        from fcompiler.interfaces import compile_interfaces
        catalog=compile_interfaces(report)[2]
        self.assertEqual(catalog['tools'],[])
        self.assertIn('Request interceptor may alter the wire request',json.dumps(compile_interfaces(report)[0]))


class SourceCollectionTest(unittest.TestCase):
    def test_minified_bundles_are_skipped_reportedly_and_lib_directories_are_not(self):
        from fcompiler.frontend import collect_sources
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'app.js').write_text('function send(){return $.post("/x");}', encoding='utf-8')
            (root / 'lib').mkdir()
            (root / 'lib' / 'app-helper.js').write_text('function firstParty(){return 1;}', encoding='utf-8')
            (root / 'lib' / 'jquery.easyui.min.js').write_text('/*! bundled */', encoding='utf-8')
            sources, skipped = collect_sources(root)
            paths = {s['path'] for s in sources}
            # First-party code in lib/ must stay; minified bundles are dropped
            # with an explicit skipped_files entry rather than silently.
            self.assertEqual(paths, {'app.js', 'lib/app-helper.js'})
            self.assertEqual([s['reason'] for s in skipped], ['minified_library_file'])
            self.assertEqual(skipped[0]['path'], 'lib/jquery.easyui.min.js')


if __name__ == '__main__': unittest.main()


if __name__ == '__main__': unittest.main()
