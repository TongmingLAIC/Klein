"""P0 interactive-element index: identity, naming, and the element→event→request closure.

These tests pin the contract the UI graph will be built on: every interactive
element has a stable id (no source offsets), events name their element, and
requests record what triggered them. All assertions are static-only — no
browser, no application run.
"""
import json
from pathlib import Path
import unittest

from fcompiler.frontend import analyze_sources

ROOT = Path(__file__).resolve().parents[1]


def analyze_inventory(**files):
    return analyze_sources([{'path': p, 'text': t} for p, t in files.items()], inventory=True)


def three_framework_report():
    # Posix-style source paths keep module resolution working on Windows checkouts.
    sources = [{'path': p.relative_to(ROOT / 'examples/frontend').as_posix(), 'text': p.read_text(encoding='utf-8')}
               for p in sorted((ROOT / 'examples/frontend').rglob('*')) if p.is_file()]
    return analyze_sources(sources, inventory=True)


class ElementIndexTest(unittest.TestCase):
    def test_action_elements_are_indexed_with_semantic_names(self):
        report = three_framework_report()
        by_framework = {}
        for e in report['elements']:
            by_framework.setdefault(e['framework'], []).append(e)
        for framework in ('jquery', 'react', 'vue'):
            with self.subTest(framework=framework):
                kinds = {e['kind'] for e in by_framework[framework]}
                self.assertIn('button', kinds)
                self.assertIn('form', kinds)
                names = {e['semantic_name'] for e in by_framework[framework]}
                self.assertIn('Assign asset', names)

    def test_element_ids_are_stable_and_offset_free(self):
        first = three_framework_report()
        second = three_framework_report()
        self.assertEqual([e['element_id'] for e in first['elements']],
                         [e['element_id'] for e in second['elements']])
        for element in first['elements']:
            self.assertRegex(element['element_id'], r'^el_[0-9a-f]{12}$')
            # Identity must survive code moves: no offsets participate.
            self.assertNotIn(str(element['evidence']['start']), element['identity'])

    def test_events_carry_their_element_id(self):
        report = three_framework_report()
        ids = {e['element_id'] for e in report['elements']}
        for event in report['events']:
            self.assertIn(event['element_id'], ids,
                          f"{event['framework']} {event['event']} must name an indexed element")

    def test_element_event_request_closure_via_triggers(self):
        report = three_framework_report()
        elements = {e['element_id']: e for e in report['elements']}
        linked = []
        for op in report['operations']:
            for trigger in op.get('triggers') or []:
                if trigger['element_id']:
                    linked.append((op, trigger))
        # One closed chain per framework: a form submit fires one POST.
        self.assertEqual({op['framework'] for op, _ in linked}, {'jquery', 'react', 'vue'})
        for op, trigger in linked:
            element = elements[trigger['element_id']]
            self.assertEqual(element['kind'], 'form')
            self.assertEqual(trigger['event'] in ('submit', 'onSubmit'), True)
            self.assertEqual(op['http_method'], 'POST')

    def test_jquery_delegated_submit_resolves_the_template_form_not_a_duplicate(self):
        report = three_framework_report()
        forms = [e for e in report['elements']
                 if e['framework'] == 'jquery' and e['identity'] == '#assign']
        self.assertEqual(len(forms), 1, 'pre-pass and imperative pass must agree on one element')
        event = next(e for e in report['events'] if e['framework'] == 'jquery')
        self.assertEqual(event['element_id'], forms[0]['element_id'])
        op = next(o for o in report['operations'] if o['framework'] == 'jquery')
        self.assertEqual(op['triggers'][0]['element_id'], forms[0]['element_id'])

    def test_hidden_token_value_never_becomes_a_semantic_name(self):
        report = analyze_inventory(**{
            'page.html': '<form id="save"><input name="_token" type="hidden" value="runtime-secret-XYZ">'
                         '<input name="title" required><button type="submit">Save</button></form>',
            'app.js': "$('#save').on('submit',function(e){e.preventDefault();$.post('/save',$('#save').serialize());});"
        })
        blob = json.dumps(report)
        self.assertNotIn('runtime-secret-XYZ', blob)
        tokens = [e for e in report['elements'] if e['identity'] == '[name="_token"]']
        self.assertTrue(tokens)
        self.assertNotIn('runtime-secret-XYZ', tokens[0]['semantic_name'])

    def test_react_button_text_becomes_semantic_name_and_click_closes(self):
        report = analyze_inventory(**{
            'Page.tsx': "export default function Page(){async function remove(){await fetch('/items/1',{method:'DELETE'});}"
                        "return <button onClick={remove}>Delete item</button>;}"
        })
        button = next(e for e in report['elements'] if e['kind'] == 'button')
        self.assertEqual(button['semantic_name'], 'Delete item')
        event = report['events'][0]
        self.assertEqual(event['element_id'], button['element_id'])
        op = next(o for o in report['operations']
                  if o['framework'] == 'react' and o.get('triggers'))
        self.assertEqual(op['triggers'][0]['element_id'], button['element_id'])
        self.assertEqual(op['triggers'][0]['event'], 'onClick')

    def test_vue_submit_handler_binds_to_indexed_form(self):
        report = analyze_inventory(**{
            'Page.vue': "<template><form @submit.prevent=\"save\"><input v-model=\"name\" required/>"
                        "<button type=\"submit\">Create</button></form></template>\n"
                        "<script setup>import {ref} from 'vue';const name=ref('');\n"
                        "async function save(){await fetch('/users',{method:'POST',body:JSON.stringify({name:name.value})});}</script>"
        })
        forms = [e for e in report['elements'] if e['framework'] == 'vue' and e['kind'] == 'form']
        self.assertEqual(len(forms), 1)
        # The same request may be discovered twice (event path and function
        # candidate); the event path is the one that must carry the trigger.
        op = next(o for o in report['operations']
                  if o['framework'] == 'vue' and o.get('triggers'))
        self.assertEqual(op['triggers'][0]['element_id'], forms[0]['element_id'])
        # The v-model input is both indexed and linked to its control record.
        control = next(c for c in report['controls'] if c['framework'] == 'vue')
        self.assertIsNotNone(control['element_id'])
        self.assertIn(control['element_id'], {e['element_id'] for e in report['elements']})

    def test_dynamic_selector_registers_no_fabricated_element(self):
        report = analyze_inventory(**{
            'page.html': '<button id="real">Go</button>',
            'app.js': "const which=readSomething();$(document).on('click',which,function(){$.post('/go',{});});"
        })
        # The #real button from the template is indexed; the dynamic binding
        # yields an event without a fabricated element_id.
        event = next(e for e in report['events'] if e['framework'] == 'jquery')
        self.assertIsNone(event['element_id'])
        op = next(o for o in report['operations']
                  if o['framework'] == 'jquery' and o.get('triggers'))
        self.assertIsNone(op['triggers'][0]['element_id'])

    def test_non_inventory_mode_unchanged(self):
        report = analyze_sources([{'path': 'a.js', 'text': "fetch('/x');"}])
        self.assertNotIn('elements', report)


if __name__ == '__main__':
    unittest.main()
