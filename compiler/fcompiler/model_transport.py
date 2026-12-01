"""Bounded retries for DNS failures before a model request can be sent."""
from __future__ import annotations

import json
import socket
import sys
import time
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import urlopen

MODEL_DNS_EXIT_CODE = 75


class ModelDNSError(RuntimeError):
    def __init__(self, hostname, attempts):
        self.hostname, self.attempts = hostname, attempts
        super().__init__('Model DNS resolution failed for ' + hostname +
                         ' after ' + str(attempts) + ' attempt(s)')

    def as_dict(self):
        return {'phase': 'model_transport', 'category': 'dns_resolution',
                'hostname': self.hostname, 'attempts': self.attempts,
                'message': str(self)}


def is_dns_error(error):
    reason = error.reason if isinstance(error, URLError) else error
    return isinstance(reason, socket.gaierror) and reason.errno in (
        socket.EAI_AGAIN, socket.EAI_NONAME)


def request_json(request, *, timeout, max_dns_attempts=3):
    """Return JSON plus retry metadata; never retry HTTP/read/connection errors.

    A getaddrinfo failure happens before this attempt sends any HTTP bytes.
    Backoff and all attempts share the caller's remaining request budget.
    """
    if max_dns_attempts < 1 or timeout <= 0:
        raise ValueError('Positive timeout and DNS attempt limit required')
    deadline = time.monotonic() + timeout
    retries = []
    hostname = urlsplit(request.full_url).hostname or '<unknown>'
    for attempt in range(1, max_dns_attempts + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            if attempt == 1:
                raise TimeoutError('Model request deadline expired')
            raise ModelDNSError(hostname, attempt - 1)
        try:
            with urlopen(request, timeout=remaining) as response:
                result = json.load(response)
            return result, {'attempts': attempt, 'dns_retries': retries}
        except (URLError, socket.gaierror) as error:
            if not is_dns_error(error):
                raise
            delay = min(2 ** (attempt - 1), 2)
            if attempt == max_dns_attempts or deadline - time.monotonic() <= delay:
                raise ModelDNSError(hostname, attempt) from error
            retries.append({'attempt': attempt, 'category': 'dns_resolution', 'wait_s': delay})
            time.sleep(delay)


def run_model_cli(main):
    """Give the CLI a stable infrastructure exit code."""
    try:
        return main()
    except ModelDNSError as error:
        print(json.dumps({'event': 'model_infrastructure_error', **error.as_dict()}),
              file=sys.stderr, flush=True)
        return MODEL_DNS_EXIT_CODE
