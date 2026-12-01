import json
import unittest

from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces
from fcompiler.capabilities import CapabilityRuntime, validate_catalog
from fcompiler.capability_browser import BrowserSession
from test_jquery_bindings import fixture

CONFIG='''<script>
window.settings = (function () {
 const data = <?= json_encode(page_settings()) ?>;
 return key => data[key] || undefined;
})();
</script>'''
URL='''window.Client = {Utils:{},Api:{}};
window.Client.Utils.Url = (function(){
 function url(path){return `${settings('base')}${settings('index') ? '/'+settings('index') : ''}/${path}`;}
 return {url};
})();'''
HTTP='''Client.Api.Records=(function(){
 function create(record){return $.post(Client.Utils.Url.url('records/store'),{csrf_token:settings('csrf_token'),record});}
 return {create};
})();'''

def extract(extra=None):
 sources=[{'path':'config.php','text':CONFIG},{'path':'url.js','text':URL},{'path':'http.js','text':HTTP}]
 sources.extend(extra or [])
 report=analyze_sources(sources,inventory=True)
 return report,compile_interfaces(report)[2]

def html(base='',index='index.php',token='runtime-token-A'):
 return CONFIG.replace('<?= json_encode(page_settings()) ?>',json.dumps({'base':base,'index':index,'csrf_token':token}))

class ClassicGlobalsTest(unittest.TestCase):
 def test_global_iife_wrappers_and_json_config_are_source_derived(self):
  report,catalog=extract();self.assertEqual(len(catalog['tools']),1)
  tool=catalog['tools'][0]
  self.assertIn('records_store',tool['name']);self.assertIn('body_record',tool['inputSchema']['properties'])
  self.assertNotIn('csrf',json.dumps(tool['inputSchema']))
  self.assertEqual(tool['request']['body']['csrf_token']['dom']['path'],['csrf_token'])
  self.assertTrue(tool['request']['path_binding'])
  self.assertFalse(any(d['code']=='parse_error' for d in report['diagnostics']))

 def test_json_is_read_fresh_and_nested_form_request_matches_wire_contract(self):
  _,catalog=extract();tool=catalog['tools'][0]
  # base must be present and nonempty, relative '/' is valid on the connected origin.
  with fixture(html('/base')) as (url,received),BrowserSession({'base_url':url}) as browser:
   runtime=CapabilityRuntime(catalog,browser)
   args={'body_record':{'name':'中文 A','nested':{'ids':[1,2]}}}
   result=runtime.call(tool['name'],args);self.assertFalse(result['isError'],result)
   self.assertEqual(received[-1]['path'],'/base/index.php/records/store')
   self.assertIn(('record[nested][ids][]','1'),received[-1]['pairs'])
   self.assertIn(('csrf_token','runtime-token-A'),received[-1]['pairs'])
   self.assertNotIn('runtime-token-A',json.dumps(result))
   browser.cdp.evaluate("document.querySelector('script').textContent=document.querySelector('script').textContent.replace('runtime-token-A','runtime-token-B').replace('index.php','')")
   result=runtime.call(tool['name'],args);self.assertFalse(result['isError'],result)
   self.assertEqual(received[-1]['path'],'/base/records/store')
   self.assertIn(('csrf_token','runtime-token-B'),received[-1]['pairs'])
   self.assertNotIn('runtime-token-B',json.dumps(result))

 def test_missing_ambiguous_nonjson_and_cross_origin_config_never_write(self):
  _,catalog=extract();tool=catalog['tools'][0]
  for content in [html('https://outside.example.test'),html('/base')*2,html('/base').replace('"csrf_token"','"other"'),CONFIG.replace('<?= json_encode(page_settings()) ?>',"(()=>{window.configExecuted=true;return {};})()")]:
   with self.subTest(content=content[:30]),fixture(content) as (url,received),BrowserSession({'base_url':url}) as browser:
    browser.cdp.evaluate('window.configExecuted=false')
    result=CapabilityRuntime(catalog,browser).call(tool['name'],{'body_record':{}})
    self.assertTrue(result['isError'],result);self.assertEqual(received,[])
    self.assertFalse(browser.cdp.evaluate('window.configExecuted'))

 def test_global_collisions_conditional_writes_and_local_shadow_stay_partial(self):
  for extra in ["window.Client.Utils.Url = {}", "if(flag) Client.Utils.Url = {}", "Client.Utils.Url.url = dynamicUrl"]:
   _,catalog=extract([{'path':'override.js','text':extra}]);self.assertEqual(catalog['tools'],[],extra)
  source=HTTP.replace('function create(record){','function create(record){const Client={};')
  r=analyze_sources([{'path':'config.php','text':CONFIG},{'path':'url.js','text':URL},{'path':'http.js','text':source}],inventory=True)
  self.assertEqual(compile_interfaces(r)[2]['tools'],[])

 def test_global_function_and_es_module_scope(self):
  scripts=[{'path':'base.js','text':"function endpoint(id){return '/records/'+id}"},{'path':'http.js','text':"function get(id){return $.get(endpoint(id));}"}]
  self.assertEqual(len(compile_interfaces(analyze_sources(scripts,inventory=True))[2]['tools']),1)
  scripts[0]['text']='export '+scripts[0]['text']
  self.assertEqual(compile_interfaces(analyze_sources(scripts,inventory=True))[2]['tools'],[])

 def test_injected_config_binding_cannot_be_supplied_as_argument(self):
  _,catalog=extract();tool=catalog['tools'][0]
  with fixture(html('/base')) as (url,received),BrowserSession({'base_url':url}) as browser:
   data={'dom':{'script_json':{'prefix':'bad','suffix':'bad'},'path':['secret']}}
   result=CapabilityRuntime(catalog,browser).call(tool['name'],{'body_record':data})
   self.assertFalse(result['isError'],result)
   self.assertIn(('record[dom][path][]','secret'),received[-1]['pairs'])
   self.assertIn(('csrf_token','runtime-token-A'),received[-1]['pairs'])
