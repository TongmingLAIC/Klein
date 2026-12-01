"""Payload shapes that reach requests through promises, deferred modals and JSON wrappers."""
import unittest

from fcompiler.capabilities import validate_catalog
from fcompiler.frontend import analyze_sources
from fcompiler.interfaces import compile_interfaces

MODAL = """
App.Components.ExceptionModal = (function () {
  let deferred = null;
  function add() {
    deferred = $.Deferred();
    return deferred.promise();
  }
  function onSave() {
    const exception = {
      startDate: $('#start-date').val(),
      endDate: $('#end-date').val(),
      breaks: [],
    };
    exception.id = 1;
    deferred.resolve(exception);
  }
  $('#save-exception').on('click', onSave);
  return {add: add};
})();
"""

CLIENT = """
function saveException(exception) {
  return $.post('/calendar/save_exception', {working_plan_exception: exception});
}
"""

CALLER = """
App.Components.ExceptionModal.add().done((exception) => {
  saveException(exception);
});
"""

NATIVE_PROMISE = """
function loadRecord() {
  return new Promise((resolve) => {
    resolve({name: $('#name').val(), amount: $('#amount').val()});
  });
}

function submit() {
  loadRecord().then((record) => {
    $.post('/records/store', {record: record});
  });
}
"""

ASYNC_AWAIT = """
async function loadRecord() {
  return {name: $('#name').val()};
}

async function submit() {
  const record = await loadRecord();
  return $.post('/records/store', {record: record});
}
"""

MANAGER = """
class WorkingPlan {
  get() {
    const plan = {};
    $('.working-plan input:checkbox').each((index, checkbox) => {
      const id = $(checkbox).attr('id');
      const day = {start: '09:00', end: '18:00', breaks: []};
      plan[id] = day;
    });
    return plan;
  }
}

const manager = new WorkingPlan();

function storeProvider(provider) {
  return $.post('/providers/store', {provider: provider});
}

function saveProvider() {
  const workingPlan = manager.get();
  storeProvider({
    first_name: $('#first-name').val(),
    settings: {working_plan: JSON.stringify(workingPlan)},
  });
}
"""


def compile_sources(*files):
    report = analyze_sources([{'path': name, 'text': text} for name, text in files], inventory=True)
    return compile_interfaces(report)


def tool_for(catalog, path):
    tool = next(t for t in catalog['tools'] if t['request'].get('path') == path)
    return tool, tool['inputSchema']['properties']


class AsyncPayloadShapeTest(unittest.TestCase):
    def test_deferred_modal_payload_shape_reaches_the_request(self):
        _, _, catalog = compile_sources(('modal.js', MODAL), ('client.js', CLIENT), ('caller.js', CALLER))
        validate_catalog(catalog)
        _, properties = tool_for(catalog, '/calendar/save_exception')
        exception = properties['body_working_plan_exception']
        self.assertEqual(exception['type'], 'object', exception)
        self.assertEqual(set(exception['properties']), {'startDate', 'endDate', 'breaks', 'id'}, exception)

    def test_native_promise_resolution_shape_reaches_the_request(self):
        _, _, catalog = compile_sources(('page.js', NATIVE_PROMISE))
        validate_catalog(catalog)
        _, properties = tool_for(catalog, '/records/store')
        self.assertEqual(properties['body_record_name']['type'], 'string', properties)
        self.assertEqual(properties['body_record_amount']['type'], 'string', properties)

    def test_async_await_return_shape_reaches_the_request(self):
        _, _, catalog = compile_sources(('page.js', ASYNC_AWAIT))
        validate_catalog(catalog)
        _, properties = tool_for(catalog, '/records/store')
        self.assertEqual(properties['body_record_name']['type'], 'string', properties)

    def test_json_wrapped_runtime_keyed_object_keeps_value_description(self):
        _, _, catalog = compile_sources(('manager.js', MANAGER))
        validate_catalog(catalog)
        tools = [t for t in catalog['tools'] if t['request'].get('path') == '/providers/store']
        plans = []
        for tool in tools:
            for name, value in tool['inputSchema']['properties'].items():
                if name == 'body_provider_settings_working_plan':
                    plans.append(value)
                    continue
                nested = value.get('properties', {})
                plan = nested.get('settings', {}).get('properties', {}).get('working_plan')
                if plan:
                    plans.append(plan)
        description = ' '.join(plan.get('description', '') for plan in plans)
        self.assertIn('runtime', description, plans)
        self.assertIn('start', description, plans)
        self.assertIn('breaks', description, plans)
        self.assertTrue(any(plan.get('type') == 'string' for plan in plans), plans)


if __name__ == '__main__':
    unittest.main()
