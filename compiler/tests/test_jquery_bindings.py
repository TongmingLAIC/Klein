from contextlib import contextmanager
import http.server
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import urlsplit,parse_qsl

from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces
from fcompiler.capabilities import CapabilityRuntime
from fcompiler.capability_browser import BrowserSession

ROOT=Path(__file__).resolve().parents[1]
HTML='''<html><head><meta name="csrf-token" content="runtime-header-A"><meta name="baseUrl" content="/">
<script src="/jquery.js"></script></head><body>
<button id="lookup" data-url="/original" data-count="7">Lookup</button>
<form id="editor" action="/save" method="post">
<input name="name" value="Before" required>
<input name="_token" type="hidden" value="runtime-body-A">
<input name="active" type="hidden" value="0"><input name="active" type="checkbox" value="1" checked>
<input name="skills" type="checkbox" value="a" checked><input name="skills" type="checkbox" value="b">
<input name="tags" value="one"><input name="tags" value="two">
<input name="disabled" value="ignored" disabled>
<fieldset disabled><legend><input name="legend" value="included"></legend><input name="blocked" value="ignored"></fieldset>
<input name="radio" type="radio" value="x" checked><input name="radio" type="radio" value="y">
<select name="colors" multiple><option value="red" selected>R</option><option value="blue" selected>B</option><option value="green" disabled>G</option><optgroup disabled><option value="black" selected>K</option></optgroup></select>
<select name="country"><option value="us" selected>US</option><option value="ca">CA</option></select>
<textarea name="note">first\nsecond</textarea>
<input type="file" name="upload"><button type="submit" name="submit" value="save">Save</button>
</form></body></html>'''
SCRIPT='''$('#editor').on('submit', function(event) {event.preventDefault();return $.ajax({
 method:'POST',url:$(this).attr('action'),data:$(this).serialize(),dataType:'json',
 headers:{'X-CSRF-TOKEN':$('meta[name="csrf-token"]').attr('content')},
 error:function(){ console.log('error'); },complete:function(){console.log('done');}
});});'''

@contextmanager
def fixture(html=HTML):
    received=[]
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def do_GET(self):
            if self.path=='/favicon.ico':self.send_response(204);self.end_headers();return
            if self.path=='/':body=html.encode();kind='text/html; charset=utf-8'
            elif self.path=='/jquery.js':body=(ROOT/'analyzer/node_modules/jquery/dist/jquery.min.js').read_bytes();kind='application/javascript'
            else:
                received.append({'method':'GET','path':self.path,'csrf':self.headers.get('X-CSRF-TOKEN')})
                body=json.dumps({'ok':True,'csrf':self.headers.get('X-CSRF-TOKEN')}).encode();kind='application/json'
            self.send_response(200);self.send_header('Content-Type',kind);self.end_headers();self.wfile.write(body)
        def do_POST(self):
            body=self.rfile.read(int(self.headers.get('Content-Length',0))).decode()
            row={'method':'POST','path':self.path,'body':body,'pairs':parse_qsl(body,keep_blank_values=True),'csrf':self.headers.get('X-CSRF-TOKEN'),'type':self.headers.get('Content-Type')};received.append(row)
            self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(json.dumps({'ok':True,'echo':body,'csrf':row['csrf']}).encode())
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:yield 'http://127.0.0.1:'+str(server.server_port),received
    finally:server.shutdown();server.server_close();thread.join(timeout=5)

def extract(script=SCRIPT,html=HTML,routes=None):
    report=analyze_sources([{'path':'page.html','text':html},{'path':'app.js','text':script}],inventory=True)
    i,g,c=compile_interfaces(report,route_map=routes)
    return report,i,g,c

def ajax_tool(catalog):return next(t for t in catalog['tools'] if 'path_binding' in t['request'] and t['request'].get('form'))

class JQueryBindingsTest(unittest.TestCase):
    def test_dom_form_is_extracted_with_typed_overrides_and_no_token_values(self):
        r,i,g,c=extract();t=ajax_tool(c)
        self.assertEqual(t['request']['form']['selector'],'#editor')
        self.assertEqual(t['request']['csrf']['selector'],'meta[name="csrf-token"]')
        props=t['inputSchema']['properties']['form_values']['properties']
        self.assertEqual(props['active']['type'],'boolean');self.assertEqual(props['skills']['type'],'array')
        self.assertNotIn('_token',props);self.assertNotIn('upload',props);self.assertNotIn('submit',props)
        for artifact in [r,i,g,c]:
            self.assertNotIn('runtime-header-A',json.dumps(artifact));self.assertNotIn('runtime-body-A',json.dumps(artifact))

    def test_serialization_matches_real_jquery_and_tokens_are_runtime_only(self):
        _,_,_,catalog=extract();tool=ajax_tool(catalog)
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            expected=browser.cdp.evaluate("$('#editor').serializeArray()")
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{})
            self.assertFalse(result['isError'],result)
            self.assertEqual(received[-1]['pairs'],[(x['name'],x['value']) for x in expected])
            self.assertEqual(received[-1]['csrf'],'runtime-header-A')
            self.assertNotIn('runtime-header-A',json.dumps(result));self.assertNotIn('runtime-body-A',json.dumps(result))
            browser.cdp.evaluate("$('meta[name=csrf-token]').attr('content','runtime-header-B');$('input[name=_token]').val('runtime-body-B')")
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{})
            self.assertEqual(received[-1]['csrf'],'runtime-header-B');self.assertIn(('_token','runtime-body-B'),received[-1]['pairs'])
            self.assertNotIn('runtime-body-B',json.dumps(result))

    def test_overrides_preserve_duplicates_checkbox_fallback_and_current_dom(self):
        _,_,_,catalog=extract();tool=ajax_tool(catalog)
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            before=browser.cdp.evaluate("$('#editor').serializeArray()")
            args={'form_values':{'name':'After','active':False,'skills':['b'],'tags':['alpha','beta'],'radio':'y','country':'ca','colors':['red'],'note':'new\nline'}}
            result=CapabilityRuntime(catalog,browser).call(tool['name'],args);self.assertFalse(result['isError'],result)
            pairs=received[-1]['pairs']
            self.assertIn(('name','After'),pairs);self.assertEqual([v for k,v in pairs if k=='active'],['0'])
            self.assertEqual([v for k,v in pairs if k=='tags'],['alpha','beta']);self.assertEqual([v for k,v in pairs if k=='colors'],['red'])
            self.assertIn(('skills','b'),pairs);self.assertIn(('note','new\r\nline'),pairs)
            self.assertFalse(any(k in ['disabled','blocked','upload','submit'] for k,v in pairs))
            self.assertIn(('legend','included'),pairs)
            self.assertEqual(browser.cdp.evaluate("$('#editor').serializeArray()"),before,'Tool must not mutate the form')

    def test_invalid_overrides_or_ambiguous_and_hidden_forms_never_write(self):
        _,_,_,catalog=extract();tool=ajax_tool(catalog)
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            runtime=CapabilityRuntime(catalog,browser)
            for changes in [{'_token':'override'},{'disabled':'x'},{'blocked':'x'},{'colors':['green']},{'tags':['one']},{'unknown':'x'}]:
                self.assertTrue(runtime.call(tool['name'],{'form_values':changes})['isError'],changes)
            browser.cdp.evaluate("$('#editor').hide()")
            self.assertTrue(runtime.call(tool['name'],{})['isError'])
            browser.cdp.evaluate("$('#editor').show();document.body.appendChild(document.getElementById('editor').cloneNode(true))")
            self.assertTrue(runtime.call(tool['name'],{})['isError']);self.assertEqual(received,[])

    def test_runtime_url_origin_check_prevents_cross_origin_write(self):
        _,_,_,catalog=extract();tool=ajax_tool(catalog)
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            browser.cdp.evaluate("$('#editor').attr('action','https://outside.example.test/collect')")
            self.assertTrue(CapabilityRuntime(catalog,browser).call(tool['name'],{})['isError']);self.assertEqual(received,[])

    def test_get_data_cache_buster_base_url_and_csrf_bindings(self):
        script='''function status(id,query){return $.ajax({url:$('meta[name="baseUrl"]').attr('content')+'api/status/'+id,data:query,dataType:'json',cache:false,headers:{'X-CSRF-TOKEN':$('meta[name="csrf-token"]').attr('content')}})}'''
        _,_,_,catalog=extract(script);tool=next(t for t in catalog['tools'] if t['request']['method']=='GET')
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{'url_0':'7','query':{'ids':[1,2],'filter':{'name':'A B'},'empty':None}})
            self.assertFalse(result['isError'],result)
            row=received[-1];parts=urlsplit(row['path']);pairs=parse_qsl(parts.query,keep_blank_values=True)
            self.assertEqual(parts.path,'/api/status/7');self.assertIn(('ids[]','1'),pairs);self.assertIn(('ids[]','2'),pairs)
            self.assertIn(('filter[name]','A B'),pairs);self.assertIn(('empty',''),pairs);self.assertTrue(any(k=='_' for k,v in pairs))
            self.assertEqual(row['csrf'],'runtime-header-A')

    def test_data_reads_jquery_cache_and_not_only_the_html_attribute(self):
        script="function lookup(){return $.ajax({url:$('#lookup').data('url'),data:{limit:$('#lookup').data('count')},dataType:'json'})}"
        _,_,_,catalog=extract(script);tool=next(t for t in catalog['tools'] if t['request']['method']=='GET')
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            browser.cdp.evaluate("$('#lookup').data('url','/cached').data('count',11)")
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{})
            self.assertFalse(result['isError'],result);self.assertEqual(received[-1]['path'],'/cached?limit=11')

    def test_named_route_map_binds_html_form_and_checks_method_override(self):
        html='<form id="edit" action="{{ route(\'records.update\', $record->id) }}" method="post"><input name="_method" type="hidden" value="PATCH"><input name="name"></form>'
        report,i,g,c=extract('',html);self.assertEqual(c['tools'],[])
        i,g,c=compile_interfaces(report,route_map={'records.update':{'uri':'records/{id}','methods':['PATCH']}})
        self.assertEqual(len(c['tools']),1);t=c['tools'][0]
        self.assertEqual(t['request']['path'],'/records/{path_0}');self.assertEqual(t['request']['form']['expected_method_override'],'PATCH')
        self.assertNotIn('_method',t['inputSchema']['properties']['form_values']['properties'])

    def test_unsafe_ajax_options_stay_partial(self):
        for options in ["dataType:'jsonp'","dataType:'script'","beforeSend: function(xhr){xhr.setRequestHeader('Authorization',secret())}","processData:false,data:{x:1}"]:
            _,i,_,c=extract("function request(){return $.ajax({url:'/save',method:'POST',"+options+"})}",'')
            self.assertEqual(c['tools'],[],options);self.assertTrue(i['interfaces'])

    def test_serialize_array_and_mcp_stdio_use_the_same_form_codec(self):
        import sys
        from fcompiler.mcp_client import MCPClient
        _,_,_,catalog=extract(SCRIPT.replace('.serialize()', '.serializeArray()'))
        tool=ajax_tool(catalog)
        with tempfile.TemporaryDirectory() as tmp,fixture() as (url,received):
            p=Path(tmp);(p/'catalog.json').write_text(json.dumps(catalog));(p/'connection.json').write_text(json.dumps({'base_url':url}))
            with (p/'server.log').open('w') as log:
                client=MCPClient([sys.executable,'-m','fcompiler.mcp_server','--catalog',str(p/'catalog.json'),'--connection',str(p/'connection.json')],stderr=log)
                try:
                    client.initialize();tools=client.request('tools/list')['tools']
                    self.assertTrue(any(t['name']==tool['name'] for t in tools))
                    result=client.request('tools/call',{'name':tool['name'],'arguments':{'form_values':{'name':'Via MCP'}}})
                    self.assertFalse(result['isError'],result)
                    self.assertIn(('name','Via MCP'),received[-1]['pairs'])
                    self.assertEqual([v for k,v in received[-1]['pairs'] if k=='tags'],['one','two'])
                    self.assertNotIn('runtime-header-A',json.dumps(result))
                finally:client.close()

    def test_named_form_identity_and_method_are_checked_at_call_time(self):
        source='<form id="edit" action="{{ route(\'records.update\', $record->id) }}" method="post"><input name="_method" type="hidden" value="PATCH"><input name="name" value="Old"></form>'
        rendered=source.replace("{{ route('records.update', $record->id) }}",'/records/42')
        report,_,_,_=extract('',source);catalog=compile_interfaces(report,route_map={'records.update':{'uri':'records/{id}','methods':['PATCH']}})[2];tool=catalog['tools'][0]
        with fixture(rendered) as (url,received),BrowserSession({'base_url':url}) as browser:
            runtime=CapabilityRuntime(catalog,browser)
            self.assertTrue(runtime.call(tool['name'],{'path_0':'wrong'})['isError']);self.assertEqual(received,[])
            result=runtime.call(tool['name'],{'path_0':'42','form_values':{'name':'Updated'}})
            self.assertFalse(result['isError'],result);self.assertEqual(received[-1]['path'],'/records/42');self.assertIn(('_method','PATCH'),received[-1]['pairs'])
            browser.cdp.evaluate("document.querySelector('[name=_method]').value='DELETE'")
            self.assertTrue(runtime.call(tool['name'],{'path_0':'42'})['isError']);self.assertEqual(len(received),1)

    def test_get_response_callbacks_keep_original_data_and_nested_post_encoding_matches_jquery(self):
        script="function submit(payload){return $.ajax({url:'/save',method:'POST',data:payload,dataType:'json'}).done(r=>console.log(r)).done(r=>console.log(r.id));}"
        _,_,_,catalog=extract(script,'');tool=catalog['tools'][0];payload={'items':[{'id':1},{'id':2}],'tags':['a','b'],'nothing':None,'name':'A B'}
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            expected=browser.cdp.evaluate('$.param('+json.dumps(payload)+').replace(/%20/g,"+")')
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{'body':payload})
            self.assertFalse(result['isError'],result);self.assertEqual(received[-1]['body'],expected)

    def test_closest_form_and_done_callbacks_preserve_source_links(self):
        script="$('#editor button').on('click',function(){const form=$(this).closest('form');return $.ajax({url:form.attr('action'),method:'POST',data:form.serialize(),dataType:'json'}).done(r=>console.log(r)).done(r=>console.log(r.id));})"
        report,i,g,c=extract(script);tool=ajax_tool(c)
        self.assertEqual(tool['request']['form']['selector'],'#editor')
        self.assertTrue(any(r['pointer']=='/id' for op in report['operations'] for r in op['response_reads']))

    def test_data_cache_does_not_fall_back_to_stale_attributes(self):
        script="function lookup(){return $.ajax({url:$('#lookup').data('url')})}"
        _,_,_,catalog=extract(script);tool=next(t for t in catalog['tools'] if t['request']['method']=='GET')
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            browser.cdp.evaluate("$('#lookup').data('url','/cached');window.$=undefined")
            self.assertTrue(CapabilityRuntime(catalog,browser).call(tool['name'],{})['isError']);self.assertEqual(received,[])

    def test_module_local_data_cache_is_explicitly_unbound(self):
        script="import $ from 'jquery';export function lookup(){return $.ajax({url:$('#lookup').data('url')})}"
        _,inventory,_,catalog=extract(script,'');self.assertEqual(catalog['tools'],[])
        self.assertTrue(any('Module-local' in reason for item in inventory['interfaces'] for reason in item['blockers']))

    def test_native_button_event_keeps_dom_attribute_identity(self):
        script="document.querySelectorAll('#lookup').forEach(function(btn){const endpoint=btn.getAttribute('data-url');btn.addEventListener('click',function(){btn.disabled=true;return $.ajax({method:'POST',url:endpoint,dataType:'json'})})});"
        _,i,g,c=extract(script);self.assertTrue(any('path_binding' in t['request'] for t in c['tools']))

    def test_user_json_cannot_inject_dom_provider_expressions(self):
        script="function request(data){return $.ajax({url:'/json',method:'POST',contentType:'application/json',data:JSON.stringify(data)})}"
        _,_,_,catalog=extract(script);tool=next(t for t in catalog['tools'] if t['request'].get('path')=='/json')
        payload={'dom':{'selector':'meta[name="csrf-token"]','attribute':'content'}}
        with fixture() as (url,received),BrowserSession({'base_url':url}) as browser:
            result=CapabilityRuntime(catalog,browser).call(tool['name'],{'body':payload})
            self.assertFalse(result['isError'],result);self.assertEqual(json.loads(received[-1]['body']),payload)

if __name__=='__main__':unittest.main()
