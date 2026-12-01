"""Discover application page routes from the running application itself.

The generated list replaces hand-maintained ``page_routes`` whitelists: the
inspector starts at ``/`` and follows same-origin links the application renders,
bounded by depth and count. No backend source, task text or model is required.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from .capability_browser import BrowserSession
from .page_routes import collect_page_paths, is_page_path, route_pattern

SCHEMA = 'mcp-compiler.page-routes/1'


def discover_page_routes(connection, *, limit=80, depth=2):
    """Crawl rendered links from ``/`` and return normalised page-route patterns."""
    if limit < 1 or limit > 500:
        raise ValueError('Route limit must be between 1 and 500')
    if depth < 0 or depth > 6:
        raise ValueError('Crawl depth must be between 0 and 6')
    origin = (None, None)
    queue, seen, patterns, visited, skipped = [('/', 0)], set(), [], [], []
    with BrowserSession(connection) as session:
        origin = (session.origin.scheme, session.origin.netloc)
        while queue and len(visited) < limit:
            path, level = queue.pop(0)
            if path in seen:
                continue
            seen.add(path)
            try:
                page = session.inspect_page(path)
            except Exception as exc:
                skipped.append({'path': path, 'reason': str(exc)[:200]})
                continue
            visited.append(path)
            normalized = route_pattern(path)
            if normalized not in patterns:
                patterns.append(normalized)
            if level >= depth:
                continue
            for link in collect_page_paths(origin, page.get('links') or [], limit=limit * 4):
                target = link.split('?', 1)[0]
                if target not in seen and is_page_path(target):
                    queue.append((target, level + 1))
    return {
        'schema': SCHEMA,
        'origin': '{}://{}'.format(*origin),
        'limit': limit,
        'depth': depth,
        'routes': patterns,
        'visited': visited,
        'skipped': skipped,
        'note': 'Generated from rendered same-origin links; review before freezing inputs.',
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description='Discover application page routes from rendered links.')
    parser.add_argument('--connection', required=True, help='connection.json used by mcp-serve')
    parser.add_argument('--out', required=True, help='page-routes.json output path')
    parser.add_argument('--limit', type=int, default=80)
    parser.add_argument('--depth', type=int, default=2)
    args = parser.parse_args(argv)
    connection = json.loads(Path(args.connection).read_text())
    result = discover_page_routes(connection, limit=args.limit, depth=args.depth)
    target = Path(args.out)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'routes': len(result['routes']), 'visited': len(result['visited']),
                      'skipped': len(result['skipped']), 'out': str(target)}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
