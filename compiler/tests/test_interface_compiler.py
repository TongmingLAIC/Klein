from contextlib import contextmanager
import http.server
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.parse import parse_qs

from fcompiler.frontend import analyze_sources, collect_sources
from fcompiler.interfaces import compile_interfaces
from fcompiler.mcp_client import MCPClient
from fcompiler.capabilities import CapabilityRuntime, validate_catalog

ROOT=Path(__file__).resolve().parents[1]

def compile_files(files):
    report=analyze_sources([{'path':p,'text':t} for p,t in files.items()],inventory=True)
    return compile_interfaces(report)

@contextmanager
def fixture_app():
    state={'users':{},'assignments':{},'requests':[]}
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def reply(self,data,status=200,kind='application/json'):
            raw=(json.dumps(data) if kind=='application/json' else data).encode()
            self.send_response(status);self.send_header('Content-Type',kind);self.send_header('Set-Cookie','demo=session; HttpOnly; Path=/');self.end_headers();self.wfile.write(raw)
        def do_GET(self):
            if self.path=='/':return self.reply('<h1>Local fixture</h1>',kind='text/html')
            if self.path=='/api/assets/asset-7':return self.reply({'id':'asset-7','user_id':state['assignments'].get('asset-7')})
            if self.path=='/text':return self.reply('plain response',kind='text/plain')
            self.reply({'error':'missing'},404)
        def do_POST(self):
            if 'demo=session' not in self.headers.get('Cookie',''):return self.reply({'error':'session required'},403)
            raw=self.rfile.read(int(self.headers['Content-Length']))
            body=parse_qs(raw.decode(),keep_blank_values=True) if self.path=='/form' else json.loads(raw)
            state['requests'].append({'path':self.path,'body':body,'content_type':self.headers.get('Content-Type'),'x_client':self.headers.get('X-Client')})
            if self.path=='/api/users':
                if set(body)!={'name'}:return self.reply({'error':'wrong request'},400)
                state['users']['u-1']={'name':body['name']};return self.reply({'id':'u-1','name':body['name']})
            if self.path=='/api/assets/asset-7/assign':
                if body!={'user_id':'u-1'} or 'u-1' not in state['users']:return self.reply({'error':'dependency not met'},409)
                state['assignments']['asset-7']=body['user_id'];return self.reply({'assigned':True})
            if self.path=='/form':return self.reply({'received':body})
            self.reply({'error':'missing'},404)
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:yield 'http://127.0.0.1:'+str(server.server_port),state
    finally:server.shutdown();server.server_close();thread.join(timeout=5)

class InterfaceCompilerTest(unittest.TestCase):
    def test_aliases_response_projection_and_parameter_edges_are_model_free(self):
        sources,_=collect_sources(ROOT/'examples/interface-graph')
        report=analyze_sources(sources,inventory=True);inventory,graph,catalog=compile_interfaces(report)
        self.assertEqual(inventory['coverage']['callable_interfaces'],3)
        self.assertEqual(len(catalog['tools']),3)
        edge=next(e for e in graph['edges'] if e['kind']=='data_flow')
        self.assertEqual(edge['tool_output_pointer'],'/data/id')
        self.assertEqual(edge['target_parameters'],['body_user_id'])
        self.assertNotEqual(edge['source_tool'],edge['target_tool'])
        self.assertTrue(all(e['certainty']=='not_a_required_dependency' for e in graph['edges'] if e['kind']=='lexical_order'))
        self.assertEqual((inventory,graph,catalog),compile_interfaces(analyze_sources(sources,inventory=True)))

    def test_stdio_tools_execute_one_request_each_and_chain_observed_ids(self):
        sources,_=collect_sources(ROOT/'examples/interface-graph')
        _,graph,catalog=compile_interfaces(analyze_sources(sources,inventory=True))
        edge=next(e for e in graph['edges'] if e['kind']=='data_flow')
        with tempfile.TemporaryDirectory() as tmp, fixture_app() as (url,state):
            root=Path(tmp);(root/'catalog.json').write_text(json.dumps(catalog));(root/'connection.json').write_text(json.dumps({'base_url':url}))
            with (root/'stderr.log').open('w') as log:
                client=MCPClient([sys.executable,'-m','fcompiler.mcp_server','--catalog',str(root/'catalog.json'),'--connection',str(root/'connection.json')],stderr=log)
                try:
                    client.initialize();tools=client.request('tools/list')['tools'];self.assertEqual(len(tools),3)
                    created=client.request('tools/call',{'name':edge['source_tool'],'arguments':{'body_name':'Alice'}})
                    self.assertFalse(created['isError']);identity=created['structuredContent']['data']['id']
                    assigned=client.request('tools/call',{'name':edge['target_tool'],'arguments':{'path_0':'asset-7',edge['target_parameters'][0]:identity}})
                    self.assertFalse(assigned['isError'])
                    get=next(t for t in catalog['tools'] if t['request']['method']=='GET')
                    observed=client.request('tools/call',{'name':get['name'],'arguments':{'path_0':'asset-7'}})
                    self.assertEqual(observed['structuredContent']['data']['user_id'],identity)
                    self.assertEqual(state['assignments'],{'asset-7':'u-1'})
                    self.assertEqual([r['path'] for r in state['requests']],['/api/users','/api/assets/asset-7/assign'])
                finally:client.close()

    def test_forms_headers_and_text_responses_preserve_wire_behavior(self):
        files={'page.js': "function submit(name){return $.ajax({method:'POST',url:'/form',headers:{'X-Client':'fixture'},data:{name}});} function read(){return fetch('/text');}"}
        inventory,_,catalog=compile_files(files)
        self.assertEqual(len(catalog['tools']),2,inventory)
        with tempfile.TemporaryDirectory() as tmp,fixture_app() as (url,state):
            root=Path(tmp);(root/'c.json').write_text(json.dumps(catalog));(root/'x.json').write_text(json.dumps({'base_url':url}))
            with (root/'log').open('w') as log:
                client=MCPClient([sys.executable,'-m','fcompiler.mcp_server','--catalog',str(root/'c.json'),'--connection',str(root/'x.json')],stderr=log)
                try:
                    client.initialize();client.request('tools/list')
                    post=next(t for t in catalog['tools'] if t['request']['method']=='POST')
                    result=client.request('tools/call',{'name':post['name'],'arguments':{'body_name':'R&D + 中文'}})
                    self.assertFalse(result['isError'],result)
                    self.assertEqual(state['requests'][0]['body'],{'name':['R&D + 中文']})
                    self.assertEqual(state['requests'][0]['x_client'],'fixture')
                    get=next(t for t in catalog['tools'] if t['request']['method']=='GET')
                    result=client.request('tools/call',{'name':get['name'],'arguments':{}})
                    self.assertEqual(result['structuredContent']['data'],'plain response')
                finally:client.close()

    def test_unresolved_sites_and_sdk_descriptors_are_retained_not_fabricated(self):
        inventory,graph,catalog=compile_files({'sdk.ts':"export const create=(data)=>()=>({method:'POST',path:'/items',body:JSON.stringify(data)}); export function dynamic(url,data){return fetch(url,{method:'POST',body:encode(data)});} function rpc(x){return missingClient.mutate(x)}"})
        self.assertEqual(len(catalog['tools']),0)
        self.assertTrue(any(i['source_kind']=='request_descriptor' for i in inventory['interfaces']))
        self.assertTrue(any(i.get('candidate',{}).get('callee')=='missingClient.mutate' for i in inventory['interfaces']))
        self.assertTrue(all(i['blockers'] for i in inventory['interfaces']))

    def test_unawaited_promises_do_not_invent_response_field_dependencies(self):
        _,graph,_=compile_files({'api.js':"async function create(){const r=await fetch('/users');return r.json();} function bad(){const user=create();return fetch('/assign',{method:'POST',body:JSON.stringify({id:user.id})});}"})
        self.assertFalse(any(e['kind']=='data_flow' for e in graph['edges']))

    def test_unknown_response_interceptor_does_not_hide_known_endpoint(self):
        i,g,c=compile_files({'api.js':"import axios from 'axios';const a=axios.create({baseURL:'/api'});a.interceptors.response.use(r=>decrypt(r.data));export async function create(name){return a.post('/users',{name});} export async function flow(){const u=await create('A');return a.post('/assign',{id:u.id});}"})
        self.assertTrue(any(t['request']['path']=='/api/users' for t in c['tools']))
        self.assertTrue(any(e['kind']=='unresolved_response_flow' for e in g['edges']))
        # Field-level unknowns degrade to caller-supplied parameters with the
        # unresolved response flow still recorded in the graph, so the known
        # endpoint stays bindable instead of being silently hidden.
        assign=[t for t in c['tools'] if t['request'].get('path')=='/api/assign']
        self.assertTrue(assign)
        self.assertIn('body_id', assign[0]['inputSchema']['properties'])
        self.assertIn('could not resolve', assign[0]['inputSchema']['properties']['body_id']['description'])
        self.assertFalse(any(x['status']=='partial' for x in i['interfaces']))

    def test_request_interceptor_blocks_execution_but_keeps_contract(self):
        i,_,c=compile_files({'api.js':"import axios from 'axios';const a=axios.create({baseURL:'/api'});a.interceptors.request.use(r=>sign(r));export function create(name){return a.post('/users',{name});}"})
        self.assertEqual(len(c['tools']),0)
        self.assertTrue(any(x['path_template']=='/api/users' for x in i['interfaces']))

    def test_conditions_and_distinct_same_site_invocations_are_preserved(self):
        _,g,c=compile_files({'api.js':"async function create(name){const r=await fetch('/users',{method:'POST',body:JSON.stringify({name})});return r.json();} export async function flow(flag,name){const a=await create(name);const b=await create(name);if(flag){await fetch('/assign',{method:'POST',body:JSON.stringify({a:a.id,b:b.id})});}}"})
        edges=[e for e in g['edges'] if e['kind']=='data_flow']
        self.assertEqual(len({e['from'] for e in edges}),2)
        self.assertTrue(all(e['guards'] for e in edges))
        self.assertTrue(any(t['request']['path']=='/assign' for t in c['tools']))

    def test_typescript_body_fields_enum_and_optional_fields_survive(self):
        i,g,c=compile_files({'types.ts':'export interface Payload {name:string; note?:string; members:string[]; role:"reader"|"writer"}',
                             'api.ts':"import axios from 'axios';import {Payload} from './types';export function create(data:Payload){return axios.post('/users',data)}"})
        schema=c['tools'][0]['inputSchema']['properties']['body']
        self.assertEqual(schema['required'],['name','members','role'])
        self.assertEqual(schema['properties']['role']['enum'],['reader','writer'])
        self.assertEqual(schema['properties']['members'],{'type':'array','items':{'type':'string'}})

    def test_shared_state_is_potential_dependency_not_guaranteed_order(self):
        i,g,c=compile_files({'api.js':"let current;export async function create(){const r=await fetch('/users');current=await r.json();}export function assign(){return fetch('/assign',{method:'POST',body:JSON.stringify({id:current.id})})}"})
        edges=[e for e in g['edges'] if e['kind']=='state_flow']
        self.assertTrue(edges)
        self.assertTrue(all(e['certainty']=='potential' for e in edges))
        self.assertEqual(edges[0]['tool_output_pointer'],'/data/id')
        self.assertEqual(edges[0]['target_parameters'],['body_id'])

    def test_loop_dependency_is_an_explicit_selector_not_a_fake_json_pointer(self):
        i,g,c=compile_files({'api.js':"export async function flow(){const r=await fetch('/users');const users=await r.json();for(const user of users){await fetch('/assign',{method:'POST',body:JSON.stringify({id:user.id})})}}"})
        edge=next(e for e in g['edges'] if e['kind']=='collection_data_flow')
        self.assertEqual(edge['tool_output_selector'],'/data/*/id')
        self.assertIsNone(edge['tool_output_pointer'])
        self.assertEqual(edge['guards'][0]['kind'],'for_of')
        self.assertEqual(len(c['tools']),2)

    def test_response_destructuring_and_namespace_imports_keep_edges(self):
        i,g,c=compile_files({'api.js':"export async function create(){const r=await fetch('/users');return r.json();}",
                             'flow.js':"import * as api from './api';export async function run(){const {id}=await api.create();return fetch('/assign',{method:'POST',body:JSON.stringify({id})});}"})
        self.assertTrue(any(e.get('response_pointer')=='/id' for e in g['edges']))

    def test_unrelated_same_field_name_is_not_a_dependency(self):
        i,g,c=compile_files({'a.js':"export function read(id){return fetch(`/a/${id}`)}",'b.js':"export function read(id){return fetch(`/b/${id}`)}"})
        self.assertEqual(g['edges'],[])

    def test_descriptor_binding_is_explicit_and_does_not_execute_a_factory(self):
        report=analyze_sources([{'path':'sdk.ts','text':"export const create=(name:string)=>()=>({path:'/users',method:'POST',body:JSON.stringify({name})});"}],inventory=True)
        self.assertEqual(compile_interfaces(report)[2]['tools'],[])
        catalog=compile_interfaces(report,descriptor_base='/api')[2]
        self.assertEqual(catalog['tools'][0]['request']['path'],'/api/users')

    def test_template_form_and_unknown_encoding_are_retained(self):
        i,g,c=compile_files({'page.blade.php':"<form method='post' action=\"{{ route('users.store') }}\"><input name='name'></form>"})
        self.assertTrue(any(x['source_kind']=='html_form' for x in i['interfaces']))
        self.assertEqual(c['tools'],[])

    def test_mutation_query_cache_links_are_potential_refreshes(self):
        i,g,c=compile_files({'a.js':"import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';export function flow(id){const qc=useQueryClient();useQuery({queryKey:['users',id],queryFn:async()=>{const r=await fetch('/users');return r.json()}});const create=useMutation({mutationFn:async(name)=>{const r=await fetch('/users',{method:'POST',body:JSON.stringify({name})});return r.json()},onSuccess:()=>qc.invalidateQueries({queryKey:['users']})});return create.mutateAsync('Alice');}"})
        edge=next(e for e in g['edges'] if e['kind']=='cache_invalidation')
        self.assertEqual(edge['certainty'],'potential_refresh')
        self.assertEqual(edge['query_key']['prefix'],['users'])

    def test_interceptors_registered_in_importing_module_are_not_ignored(self):
        i,g,c=compile_files({'client.js':"import axios from 'axios';export const client=axios.create({baseURL:'/api'});",
                            'api.js':"import {client} from './client';client.interceptors.request.use(r=>sign(r));export function f(){return client.get('/x')}"})
        self.assertEqual(c['tools'],[])
        self.assertTrue(any('Request interceptor' in reason for x in i['interfaces'] for reason in x['blockers']))

    def test_configured_delete_body_is_preserved(self):
        i,g,c=compile_files({'a.ts':"import axios from 'axios';export function remove(id:string){return axios.delete('/users',{data:{id}})}"})
        self.assertEqual(c['tools'][0]['request']['body'],{'id':{'arg':'body_id'}})

    def test_absolute_urls_need_explicit_matching_origin_and_preserve_binding(self):
        report=analyze_sources([{'path':'api.js','text':"function read(){return fetch('https://api.example.test/users')}"}],inventory=True)
        self.assertEqual(compile_interfaces(report)[2]['tools'],[])
        catalog=compile_interfaces(report,origin='https://api.example.test')[2]
        self.assertEqual(catalog['api']['origin'],'https://api.example.test')
        self.assertEqual(catalog['tools'][0]['request']['path'],'/users')
        with self.assertRaises(ValueError):compile_interfaces(report,origin='https://api.example.test/path')

    def test_query_values_are_explicitly_serialized_before_dispatch(self):
        i,g,c=compile_files({'a.js':"import axios from 'axios';function list(params){return axios.get('/users',{params})}"})
        tool=c['tools'][0];self.assertEqual(tool['request']['query_encoding'],'scalar')
        requests=[]
        runtime=CapabilityRuntime(c,lambda req,api:(requests.append(req) or {'status':200,'data':[]}))
        self.assertTrue(runtime.call(tool['name'],{'query':{'fields':['id','name']}})['isError'])
        self.assertEqual(requests,[])
        self.assertFalse(runtime.call(tool['name'],{'query':{'fields':'id,name'}})['isError'])
        self.assertEqual(requests[0]['query'],{'fields':'id,name'})

    def test_inherited_base_url_and_workspace_exports_are_resolved(self):
        files={'tsconfig.base.json':'{"compilerOptions":{"baseUrl":"."}}',
               'app/tsconfig.json':'{"extends":"../tsconfig.base.json","compilerOptions":{"paths":{"@api":["lib/api.ts"]}}}',
               'lib/api.ts':"export function request(){return fetch('/users')}",
               'app/flow.ts':"import {request} from '@api';export function run(){return request()}",
               'pkg/package.json':'{"name":"@demo/client","exports":"./source.ts"}',
               'pkg/source.ts':"export function load(){return fetch('/items')}",
               'app/other.ts':"import {load} from '@demo/client';export function run(){return load()}"}
        i,g,c=compile_files(files)
        edges=g['call_edges']
        self.assertTrue(any(e['from']['path']=='app/flow.ts' and e['to']['path']=='lib/api.ts' for e in edges))
        self.assertTrue(any(e['from']['path']=='app/other.ts' and e['to']['path']=='pkg/source.ts' for e in edges))

    def test_response_to_request_transform_is_retained_but_not_executed(self):
        i,g,c=compile_files({'a.js':"async function run(){const response=await fetch('/users');const user=await response.json();return fetch('/assign',{method:'POST',body:JSON.stringify({id:Number(user.id)})})}"})
        edge=next(e for e in g['edges'] if e['kind']=='data_flow')
        self.assertEqual(edge['transforms'],[{'operator':'Number'}])
        target=next(t for t in c['tools'] if t['name']==edge['target_tool'])
        self.assertEqual(target['inputSchema']['properties']['body_id']['type'],'number')
        self.assertIn(edge['source_tool'],target['description'])

    def test_headers_cannot_be_replaced_by_an_unbounded_argument(self):
        from tests.test_capabilities import create_tool,catalog
        tool=create_tool();tool['request']['headers']={'arg':'name'}
        with self.assertRaisesRegex(ValueError,'Header names'):validate_catalog(catalog(tool))
        tool['request']['headers']={'Authorization':{'literal':'not-a-real-key'}}
        with self.assertRaisesRegex(ValueError,'Credential'):validate_catalog(catalog(tool))

    def test_output_schema_reflects_response_read_evidence(self):
        # data.items[*].id reads must surface as an array-of-objects schema
        # under data; leaf types stay untyped, nothing else is invented.
        i,g,c=compile_files({'a.js':"""
function search(cb){ $.get('/api/items', {q:'x'}, function(data){ cb(data.items.map(x=>x.id)); }); }
"""})
        tool=next(t for t in c['tools'] if t['name'].startswith('get_api_items'))
        data=tool['outputSchema']['properties']['data']
        self.assertEqual(data['type'],'object')
        items=data['properties']['items']
        self.assertEqual(items['type'],'array')
        self.assertEqual(items['items']['properties']['id'],{})
        self.assertNotIn('name',items['items']['properties'],'unobserved fields must not appear')
        self.assertIn('read_observed',data['description'])

    def test_output_schema_array_root_when_whole_body_is_a_list(self):
        i,g,c=compile_files({'a.js':"""
function load(cb){ $.get('/api/admins', function(list){ cb(list.map(x=>x.id)); }); }
"""})
        tool=next(t for t in c['tools'] if t['name'].startswith('get_api_admins'))
        data=tool['outputSchema']['properties']['data']
        self.assertEqual(data['type'],'array')
        self.assertIn('id',data['items']['properties'])

    def test_output_schema_stays_untyped_without_read_evidence(self):
        i,g,c=compile_files({'a.js':"$('#save').on('click',function(){$.post('/save',{a:1});});"})
        tool=c['tools'][0]
        self.assertEqual(tool['outputSchema']['properties']['data'],{})

if __name__=='__main__':unittest.main()
