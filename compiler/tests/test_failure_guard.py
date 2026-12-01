"""Failure taxonomy and repeat-call guard for the composition runtime."""
import json
import unittest

from fcompiler.capabilities import CapabilityRuntime, failure_category
from fcompiler.compose import RepeatGuard
from tests.test_capabilities import catalog, create_tool


def failed(payload):
    return {'content': [{'type': 'text', 'text': json.dumps(payload, ensure_ascii=False)}], 'isError': True}


class FailureCategoryTest(unittest.TestCase):
    def test_http_status_classes_are_not_repeated_blindly(self):
        self.assertEqual(failure_category('request', 'HTTP 403: nope', 403)[:2], ('forbidden', False))
        self.assertEqual(failure_category('request', 'HTTP 404: nope', 404)[:2], ('not_found', False))
        self.assertEqual(failure_category('request', 'HTTP 405: nope', 405)[:2], ('method_mismatch', False))
        self.assertEqual(failure_category('request', 'HTTP 400: nope', 400)[:2], ('invalid_request', False))
        self.assertEqual(failure_category('request', 'HTTP 429: slow down', 429)[:2], ('rate_limited', True))
        self.assertEqual(failure_category('request', 'HTTP 503: down', 503)[:2], ('server_error', True))

    def test_local_phases_have_stable_categories(self):
        self.assertEqual(failure_category('input', 'bad arguments')[:2], ('invalid_arguments', False))
        self.assertEqual(failure_category('output', 'missing field')[:2], ('output_contract', False))
        self.assertEqual(failure_category('response', 'Application rejected')[:2], ('application_rejected', False))
        self.assertEqual(failure_category('request', 'Application CSRF token unavailable', None)[:2], ('auth_token', False))

    def test_runtime_payload_carries_category_and_retryable(self):
        runtime = CapabilityRuntime(catalog(create_tool()), lambda *_: {'status': 403, 'data': {'error': 'no'}})
        payload = json.loads(runtime.call('create_record', {'name': 'A'})['content'][0]['text'])
        self.assertEqual(payload['category'], 'forbidden')
        self.assertFalse(payload['retryable'])
        self.assertIn('suggested_action', payload)


class RepeatGuardTest(unittest.TestCase):
    def test_identical_non_retryable_calls_are_blocked_after_two_attempts(self):
        guard = RepeatGuard()
        error = failed({'phase': 'request', 'category': 'forbidden', 'retryable': False, 'message': 'HTTP 403'})
        guard.observe('save', {'a': 1}, error)
        self.assertIsNone(guard.blocked('save', {'a': 1}))
        guard.observe('save', {'a': 1}, error)
        blocked = guard.blocked('save', {'a': 1})
        self.assertTrue(blocked['isError'])
        payload = json.loads(blocked['content'][0]['text'])
        self.assertEqual(payload['category'], 'repeat_blocked')
        self.assertFalse(payload['retryable'])

    def test_changed_arguments_or_retryable_errors_are_not_blocked(self):
        guard = RepeatGuard()
        for _ in range(3):
            guard.observe('save', {'a': 1}, failed({'category': 'forbidden', 'retryable': False}))
        self.assertIsNone(guard.blocked('save', {'a': 2}))
        for _ in range(3):
            guard.observe('fetch', {'a': 1}, failed({'category': 'rate_limited', 'retryable': True}))
        self.assertIsNone(guard.blocked('fetch', {'a': 1}))

    def test_success_clears_the_record(self):
        guard = RepeatGuard()
        error = failed({'category': 'forbidden', 'retryable': False})
        guard.observe('save', {'a': 1}, error)
        guard.observe('save', {'a': 1}, {'content': [{'type': 'text', 'text': '{"ok":true}'}], 'isError': False})
        guard.observe('save', {'a': 1}, error)
        self.assertIsNone(guard.blocked('save', {'a': 1}))


if __name__ == '__main__':
    unittest.main()
