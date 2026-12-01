"""Execute catalog HTTP operations in an authenticated application browser."""
from __future__ import annotations
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

from .browser import find_chrome
from .cdp import CDP, debug_url, launch_debug_port
from .login import login_with_setup
from .page_routes import collect_page_paths, matches_any


DOM_HTTP = (Path(__file__).parent / 'runtime_js' / 'dom_http.js').read_text()

class BrowserSession:
    def __init__(self, connection):
        self.connection = connection
        self.cdp, self.process, self.profile = None, None, None
        self.origin = urlsplit(connection['base_url'])
        # Paths seen as real rendered links during inspection; link-following keeps
        # exploration inside pages the application itself exposes.
        self.discovered_pages: set[str] = set()
        if self.origin.scheme not in ('http', 'https') or not self.origin.netloc:
            raise ValueError('Application base_url must be HTTP(S)')

    def __enter__(self):
        try:
            if self.connection.get('cdp_url'):
                self.cdp = CDP(self.connection['cdp_url'], timeout=45)
            else:
                self.profile = tempfile.TemporaryDirectory(prefix='fcap-browser-')
                chrome = find_chrome(self.connection.get('chrome_bin'))
                self.process = subprocess.Popen([
                    chrome, '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
                    '--remote-debugging-port=0', '--user-data-dir=' + self.profile.name, 'about:blank'],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.cdp = CDP(debug_url(launch_debug_port(Path(self.profile.name) / 'DevToolsActivePort')), timeout=45)
            self.cdp.call('Page.enable')
            if self.connection.get('login'):
                setup = self.connection['login']
                login_with_setup(self.cdp, setup,
                                 username=os.environ[setup['username_env']],
                                 password=os.environ[setup['password_env']])
            else:
                self.cdp.call('Page.navigate', {'url': self.connection['base_url']})
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                try:
                    current = urlsplit(self.cdp.evaluate('location.href'))
                    if (current.scheme, current.netloc) == (self.origin.scheme, self.origin.netloc) and self.cdp.evaluate('document.readyState') == 'complete':
                        return self
                except Exception:
                    pass
                time.sleep(.1)
            raise RuntimeError('Application browser did not settle')
        except Exception:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        if self.cdp:
            if self.process:
                try:
                    self.cdp.call('Browser.close', timeout=2)
                except Exception:
                    pass
            self.cdp.close()
            self.cdp = None
        if self.process:
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    try:
                        self.process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        # A killed child is reaped by the OS; session teardown must not
                        # turn a slow browser exit into a test/runtime failure.
                        pass
        if self.profile:
            self.profile.cleanup()

    def __call__(self, request, api):
        # Authentication material stays inside the page and never enters model input.
        config = json.dumps({'request': request, 'api': api,
                             'origin': self.origin.scheme + '://' + self.origin.netloc})
        script = r'''(async function(config) {
          __DOM_HTTP__
          const request = config.request, api = config.api;
          if (location.origin !== config.origin) throw new Error('Browser left the configured application origin');
          if (api.origin && api.origin !== config.origin) throw new Error('Connection origin differs from the compiled source origin');
          const prepared = prepareDomRequest(request, api, config.origin);
          const {url, headers} = prepared;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), request.timeout_ms || 30000);
          try {
            const options = {method:request.method, headers, credentials:'same-origin', redirect:'error', signal:controller.signal};
            if (prepared.formBody !== undefined) options.body = prepared.formBody;
            else if (Object.hasOwn(request, 'body')) {
              if (request.encoding === 'form') {
                headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
                options.body = new URLSearchParams(Object.entries(request.body).map(([key, value]) => [key, value === null ? '' : String(value)]));
              } else {
                if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
                options.body = JSON.stringify(request.body);
              }
            }
            const response = await fetch(url, options);
            const text = await response.text();
            if (text.length > 4 * 1024 * 1024) throw new Error('Application response exceeds size bound');
            let data;
            if (request.response_mode === 'text') data = text;
            else {
              try { data = text ? JSON.parse(text) : null; }
              catch (_) {
                const type = response.headers.get('content-type') || '';
                if (request.response_mode === 'auto' && (!type || type.startsWith('text/') || type.includes('xml'))) data = text;
                else throw new Error('Application returned non-JSON or unsupported binary data, HTTP ' + response.status);
              }
            }
            return {status:response.status, data:prepared.redact(data), retry_after:response.headers.get('Retry-After')};
          } finally { clearTimeout(timer); }
        })(''' + config + ')'
        script = script.replace('__DOM_HTTP__', DOM_HTTP)
        try:
            return self.cdp.evaluate(script, await_promise=True, timeout=35)
        except Exception as exc:
            raise RuntimeError(str(exc)) from exc

    def inspect_page(self, path='/'):
        """Navigate to a real, source-registered application GET page and read it."""
        if not isinstance(path, str) or not path.startswith('/') or path.startswith('//') or '\\' in path:
            raise ValueError('Inspection needs a same-origin absolute page path')
        target = urlsplit(path)
        if target.scheme or target.netloc:
            raise ValueError('Cross-origin inspection is not permitted')
        patterns = self.connection.get('page_routes', [])
        follow_links = self.connection.get('follow_page_links', True)
        discovered = self.discovered_pages if follow_links else set()
        if target.path.rstrip('/') and target.path.rstrip('/') not in {p.rstrip('/') for p in discovered} \
                and not matches_any(patterns, target.path):
            raise ValueError('Inspection path has no registered application GET route or inspected-page link')
        destination = self.origin.scheme + '://' + self.origin.netloc + path
        self.cdp.call('Page.navigate', {'url': destination}, timeout=20)
        deadline = time.monotonic() + 15
        previous, stable = None, 0
        while time.monotonic() < deadline:
            time.sleep(.2)
            try:
                state = self.cdp.evaluate(r'''(() => ({
                  url:location.href, ready:document.readyState, title:document.title,
                  visible_text:(document.body?.innerText || '').slice(0,12000),
                  links:Array.from(document.querySelectorAll('a[href]')).filter(el => {
                    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
                    return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden';
                  }).map(el => ({text:(el.innerText || el.getAttribute('aria-label') || el.title || '').trim().slice(0,140), href:el.href}))
                }))()''')
                location = urlsplit(state.get('url', ''))
                if (location.scheme, location.netloc) != (self.origin.scheme, self.origin.netloc):
                    continue
                if state.get('ready') != 'complete':
                    continue
                fingerprint = (state['url'], state['visible_text'])
                stable = stable + 1 if fingerprint == previous else 0
                previous = fingerprint
                if stable >= 2:
                    links = []
                    for link in state['links']:
                        url = urlsplit(link['href'])
                        if (url.scheme, url.netloc) == (self.origin.scheme, self.origin.netloc):
                            links.append({'text': link['text'], 'path': url.path + ('?' + url.query if url.query else '')})
                    discovered = collect_page_paths((self.origin.scheme, self.origin.netloc), links)
                    self.discovered_pages.update(path.split('?', 1)[0] for path in discovered)
                    return {'url': state['url'], 'title': state['title'],
                            'visible_text': state['visible_text'], 'links': links[:120]}
            except Exception:
                continue
        raise RuntimeError('Application page did not settle for inspection')
