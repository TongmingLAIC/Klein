"""Native function calls with persistent conversations and raw response records."""
from __future__ import annotations
import json
import time
from urllib.error import HTTPError
from urllib.request import Request
from .model_transport import request_json


def decode_arguments(raw, *, expected_keys=None):
    """Recover only unambiguous transport envelopes; never repair inner JSON."""
    repairs = []
    def parse(text):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            stripped = text.lstrip()
            value, end = json.JSONDecoder().raw_decode(stripped)
            if not isinstance(value, dict) or stripped[end:].strip() != '}':
                raise
            repairs.append('removed one trailing closing brace after a complete JSON object')
            return value
    value = parse(raw or '{}')
    if isinstance(value, dict) and set(value) == {'arguments'} and (expected_keys is None or 'arguments' not in expected_keys):
        nested = value['arguments']
        if isinstance(nested, str):
            nested = parse(nested)
        if isinstance(nested, dict):
            repairs.append('unwrapped sole arguments transport envelope')
            value = nested
    if not isinstance(value, dict):
        raise ValueError('Tool arguments must be one JSON object')
    return value, repairs


class FunctionModel:
    def __init__(self, base_url, model, api_key, *, max_tokens=16384,
                 reasoning_effort='medium', timeout=180):
        self.base_url, self.model, self.api_key = base_url, model, api_key
        self.max_tokens, self.reasoning_effort, self.timeout = max_tokens, reasoning_effort, timeout
        self.records = []

    def complete(self, messages, tools, *, tool_choice='auto'):
        payload = {'model': self.model, 'messages': messages, 'tools': tools,
                   'tool_choice': tool_choice, 'temperature': 0, 'max_tokens': self.max_tokens}
        if self.reasoning_effort:
            payload['reasoning_effort'] = self.reasoning_effort
        request = Request(self.base_url.rstrip('/') + '/chat/completions',
                          data=json.dumps(payload, ensure_ascii=False).encode(),
                          headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self.api_key})
        started = time.monotonic()
        try:
            result, transport = request_json(request, timeout=self.timeout)
        except HTTPError as exc:
            detail = exc.read().decode('utf-8', 'replace')[:2000]
            raise RuntimeError('Model endpoint HTTP ' + str(exc.code) + ': ' + detail) from None
        self.records.append({'elapsed_s': round(time.monotonic() - started, 3),
                             'response': result, 'transport': transport})
        message = result['choices'][0]['message']
        return {k: message[k] for k in ('role', 'content', 'tool_calls', 'reasoning_content') if k in message}


def function_tool(name, description, properties, required=()):
    return {'type': 'function', 'function': {
        'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties,
                       'required': list(required), 'additionalProperties': False}}}
