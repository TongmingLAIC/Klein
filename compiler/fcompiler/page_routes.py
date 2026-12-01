"""Pure helpers for application page-route discovery and inspection whitelists.

The helpers are deliberately browser-free so route normalisation and matching can
be unit tested. Discovery itself lives in :mod:`fcompiler.pages`.
"""
from __future__ import annotations

import re
from urllib.parse import urlsplit

# Paths with these suffixes are never application pages.
ASSET_SUFFIXES = ('.js', '.mjs', '.css', '.map', '.png', '.jpg', '.jpeg', '.gif',
                  '.svg', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.eot',
                  '.mp4', '.webm', '.mp3', '.wav', '.pdf', '.zip', '.gz',
                  '.wasm', '.json', '.xml', '.csv', '.txt')
# GET links that mutate server state or leave the session are not crawled.
UNSAFE_SEGMENTS = ('logout', 'signout', 'sign-out', 'delete', 'destroy', 'remove', 'revoke')
SEGMENT = re.compile(r'^[A-Za-z0-9._~-]+$')
DYNAMIC_SEGMENT = re.compile(r'^(?:\d+|[0-9a-fA-F-]{8,})$')


def is_page_path(path: str) -> bool:
    """Return whether a same-origin path looks like a crawlable application page."""
    if not isinstance(path, str) or not path.startswith('/') or path.startswith('//'):
        return False
    target = urlsplit(path)
    if target.scheme or target.netloc or target.fragment or '\\' in path:
        return False
    candidate = target.path.rstrip('/')
    if not candidate:
        return True
    if any(candidate.lower().endswith(suffix) for suffix in ASSET_SUFFIXES):
        return False
    segments = candidate.split('/')[1:]
    if not segments or any(not SEGMENT.fullmatch(segment) for segment in segments):
        return False
    if any(segment.lower() in UNSAFE_SEGMENTS for segment in segments):
        return False
    # Versioned client APIs are not pages even when the app mounts them at the root.
    return not (segments and segments[0].lower() == 'api')


def route_pattern(path: str) -> str:
    """Normalise a concrete page path into a reusable whitelist pattern.

    Numeric and UUID-ish path segments become ``{param}`` so one discovered row
    covers every detail page under the same collection.
    """
    target = urlsplit(path)
    candidate = target.path
    if not candidate.startswith('/'):
        candidate = '/' + candidate
    segments = candidate.rstrip('/').split('/')[1:]
    normalised = ['{param}' if DYNAMIC_SEGMENT.fullmatch(segment) else segment for segment in segments]
    return '/' + '/'.join(normalised) if normalised else '/'


def matches_pattern(pattern: str, path: str) -> bool:
    """Match one whitelist pattern against a concrete same-origin path."""
    if not isinstance(pattern, str) or not isinstance(path, str):
        return False
    wanted = urlsplit(path).path.rstrip('/')
    candidates = urlsplit(pattern).path.rstrip('/')
    if wanted == candidates:
        return True
    wanted_parts = wanted.split('/')[1:]
    pattern_parts = candidates.split('/')[1:]
    if len(wanted_parts) != len(pattern_parts):
        return False
    for expected, actual in zip(pattern_parts, wanted_parts):
        if expected.startswith('{') and expected.endswith('}') or expected.startswith(':'):
            if not actual:
                return False
            continue
        if expected != actual:
            return False
    return True


def matches_any(patterns, path: str) -> bool:
    return any(matches_pattern(pattern, path) for pattern in patterns or ())


def collect_page_paths(origin, links, *, limit: int = 120) -> list[str]:
    """Extract same-origin, crawlable page paths from rendered ``<a href>`` links."""
    collected, seen = [], set()
    scheme, netloc = origin
    for link in links or ():
        href = link.get('path') if isinstance(link, dict) else link
        if not isinstance(href, str):
            continue
        target = urlsplit(href)
        if (target.scheme, target.netloc) not in (('', ''), (scheme, netloc)):
            continue
        path = target.path + ('?' + target.query if target.query else '')
        if not is_page_path(path) or path in seen:
            continue
        seen.add(path)
        collected.append(path)
        if len(collected) >= limit:
            break
    return collected
