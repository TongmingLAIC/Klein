import json
from pathlib import Path
import tempfile
import unittest
from fcompiler.tool_selection import SelectingMCPClient

class Client:
    def __init__(self):self.events=[];self.calls=[]
    def initialize(self):return {}
    def request(self,method,params=None):
        self.calls.append((method,params))
        if method=='tools/list':return {'tools':[{'name':n,'description':n,'inputSchema':{'type':'object','properties':{}}} for n in ['create','lookup','delete','inspect_application_page']]}
        return {'ok':True}
    def close(self):pass

class Model:
    def __init__(self,choices):self.choices=iter(choices);self.records=[]
    def complete(self,messages,tools):
        self.records.append({});return {'role':'assistant','tool_calls':[{'id':str(len(self.records)),'type':'function','function':{'name':'select_tools','arguments':json.dumps({'names':next(self.choices),'reason':'task needs these'})}}]}

class SelectionTest(unittest.TestCase):
    def test_selection_enforces_allowlist_and_preserves_tool_definitions(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw=Client();client=SelectingMCPClient(raw,Model([['create','lookup']]),'create a record',tmp,max_tools=2)
            client.initialize();tools=client.request('tools/list')['tools']
            self.assertEqual([t['name'] for t in tools],['create','lookup','inspect_application_page'])
            self.assertTrue(client.request('tools/call',{'name':'create','arguments':{}})['ok'])
            with self.assertRaises(RuntimeError):client.request('tools/call',{'name':'delete','arguments':{}})
            self.assertFalse(any(p and p.get('name')=='delete' for m,p in raw.calls))
            d=json.loads((Path(tmp)/'selection.json').read_text());self.assertEqual(d['selected_application_tools'],['create','lookup'])
    def test_invalid_selection_is_not_silently_expanded(self):
        with tempfile.TemporaryDirectory() as tmp:
            client=SelectingMCPClient(Client(),Model([['invented'],['lookup']]),'find a record',tmp,max_tools=1)
            self.assertEqual([t['name'] for t in client.request('tools/list')['tools']],['lookup','inspect_application_page'])
            self.assertEqual(len(json.loads((Path(tmp)/'selection.json').read_text())['validation_errors']),1)
    def test_small_catalog_does_not_spend_model_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            model=Model([]);client=SelectingMCPClient(Client(),model,'task',tmp,max_tools=3)
            self.assertEqual(len(client.request('tools/list')['tools']),4);self.assertEqual(model.records,[])
