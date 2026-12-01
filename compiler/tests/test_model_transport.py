import contextlib
import io
import json
import socket
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request

from fcompiler.model_transport import ModelDNSError, request_json, run_model_cli
from fcompiler.tool_model import FunctionModel


class ModelTransportTest(unittest.TestCase):
    def request(self):
        return Request('https://model.example/v1/chat/completions', data=b'{}')

    def dns(self, code=socket.EAI_AGAIN):
        return URLError(socket.gaierror(code, 'DNS lookup failed'))

    def test_transient_dns_retries_identical_model_request_and_records_recovery(self):
        reply = {'choices': [{'message': {'role': 'assistant', 'content': 'ready'}}]}
        responses = [self.dns(), self.dns(socket.EAI_NONAME),
                     io.BytesIO(json.dumps(reply).encode())]
        model = FunctionModel('https://model.example/v1', 'test-model', 'private-key')
        with patch('fcompiler.model_transport.urlopen', side_effect=responses) as opening, \
                patch('fcompiler.model_transport.time.sleep') as sleeping:
            result = model.complete([{'role': 'user', 'content': 'ready'}], [])
        self.assertEqual(result['content'], 'ready')
        self.assertEqual(opening.call_count, 3)
        self.assertEqual([call.args[0] for call in sleeping.call_args_list], [1, 2])
        self.assertEqual(len({call.args[0].data for call in opening.call_args_list}), 1)
        self.assertEqual(len(model.records), 1)
        self.assertEqual(model.records[0]['transport']['attempts'], 3)
        self.assertEqual(len(model.records[0]['transport']['dns_retries']), 2)

    def test_dns_attempts_are_bounded_and_cli_has_infrastructure_exit_code(self):
        with patch('fcompiler.model_transport.urlopen', side_effect=self.dns()) as opening, \
                patch('fcompiler.model_transport.time.sleep'), \
                self.assertRaises(ModelDNSError) as raised:
            request_json(self.request(), timeout=20)
        self.assertEqual(opening.call_count, 3)
        self.assertEqual(raised.exception.attempts, 3)
        error = raised.exception
        def fail():
            raise error
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = run_model_cli(fail)
        self.assertEqual(code, 75)
        self.assertEqual(json.loads(stderr.getvalue())['category'], 'dns_resolution')
        self.assertNotIn('Traceback', stderr.getvalue())

    def test_backoff_cannot_extend_the_remaining_budget(self):
        with patch('fcompiler.model_transport.time.monotonic', side_effect=[0, 0, .8]), \
                patch('fcompiler.model_transport.urlopen', side_effect=self.dns()) as opening, \
                patch('fcompiler.model_transport.time.sleep') as sleeping, \
                self.assertRaises(ModelDNSError) as raised:
            request_json(self.request(), timeout=1)
        self.assertEqual(opening.call_count, 1)
        self.assertEqual(raised.exception.attempts, 1)
        sleeping.assert_not_called()

    def test_http_errors_and_ambiguous_network_failures_are_not_retried(self):
        errors = [HTTPError('https://model.example', 400, 'bad request', {}, io.BytesIO(b'bad input')),
                  URLError(TimeoutError('read timed out')), URLError(ConnectionResetError('reset'))]
        for error in errors:
            with self.subTest(error=type(error).__name__), \
                    patch('fcompiler.model_transport.urlopen', side_effect=error) as opening, \
                    patch('fcompiler.model_transport.time.sleep') as sleeping:
                with self.assertRaises(type(error)):
                    request_json(self.request(), timeout=20)
                self.assertEqual(opening.call_count, 1)
                sleeping.assert_not_called()

    def test_http_error_detail_is_still_reported_by_the_model_client(self):
        error = HTTPError('https://model.example', 401, 'unauthorized', {}, io.BytesIO(b'bad credentials'))
        model = FunctionModel('https://model.example/v1', 'test-model', 'private-key')
        with patch('fcompiler.model_transport.urlopen', side_effect=error), \
                self.assertRaisesRegex(RuntimeError, 'HTTP 401: bad credentials'):
            model.complete([], [])

    def test_infrastructure_message_does_not_expose_url_credentials(self):
        request = Request('https://private-user:private-password@model.example/v1?secret=value')
        with patch('fcompiler.model_transport.urlopen', side_effect=self.dns()), \
                self.assertRaises(ModelDNSError) as raised:
            request_json(request, timeout=20, max_dns_attempts=1)
        serialized = json.dumps(raised.exception.as_dict())
        self.assertIn('model.example', serialized)
        self.assertNotIn('private-', serialized)
        self.assertNotIn('secret=', serialized)
