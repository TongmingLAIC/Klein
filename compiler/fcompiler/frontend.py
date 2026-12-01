"""Source-only frontend request contracts; no model, browser, or application execution."""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess

SUFFIXES = {'.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.html', '.htm', '.php', '.erb', '.ejs', '.hbs', '.twig', '.jsp', '.jspf', '.tag'}
EXCLUDED = {'.git', 'node_modules', 'vendor', '.venv', '__pycache__', 'dist', 'build'}
# Minified bundles are shipped code, not application contracts. Directory names
# are deliberately NOT used as a signal: first-party code legitimately lives in
# lib/ (Next.js apps, this repo's fixtures), so only the file name counts.
# Exclusions are recorded in skipped_files, never silent.
MINIFIED = re.compile(r'(?:^|[.\-])min\.(?:js|mjs|cjs|jsx|ts|tsx)$', re.IGNORECASE)


def analyze_sources(sources, *, inventory=False):
    if not sources:
        return {'schema': 'fcompiler.frontend-contracts/1', 'operations': [], 'controls': [], 'events': [], 'diagnostics': []}
    if not shutil.which('node'):
        raise ValueError('Frontend contract analysis requires Node.js and npm ci --prefix analyzer')
    entry = Path(__file__).resolve().parent.parent / 'analyzer/src/frontend_contracts.mjs'
    result = subprocess.run(['node', str(entry)], input=json.dumps({'sources': sources, 'options': {'inventory': True, 'maxOperations': 10000}} if inventory else sources), text=True,
                            encoding='utf-8', capture_output=True, timeout=90)
    if result.returncode:
        raise ValueError('Frontend analyzer failed: ' + result.stderr[-1500:])
    report = json.loads(result.stdout)
    hashes = {s['path']: hashlib.sha256(s['text'].encode()).hexdigest() for s in sources}
    report['source_sha256'] = hashes
    return report


def collect_sources(root):
    root = Path(root).resolve()
    if not root.is_dir():
        raise ValueError('Frontend source directory does not exist')
    sources, skipped, total = [], [], 0
    for p in sorted(root.rglob('*')):
        rel = p.relative_to(root)
        if any(part in EXCLUDED for part in rel.parts) or p.is_symlink() or not p.is_file():
            continue
        config = p.name == 'package.json' or (p.suffix == '.json' and p.name.startswith(('tsconfig', 'jsconfig')))
        if p.suffix not in SUFFIXES and not config:
            continue
        # Minified bundles (jQuery/EasyUI/ECharts and friends) are shipped
        # code, not application contracts: their generic $.ajax wrappers and
        # Map.get calls drown the inventory in false request-like sites.
        if MINIFIED.search(p.name):
            skipped.append({'path': rel.as_posix(), 'reason': 'minified_library_file'})
            continue
        size = p.stat().st_size
        if size > 2_000_000:
            skipped.append({'path': rel.as_posix(), 'reason': 'file_size_limit'})
            continue
        total += size
        if total > 30_000_000:
            raise ValueError('Frontend source budget exceeded (30 MB); narrow --source')
        sources.append({'path': rel.as_posix(), 'text': p.read_text(encoding='utf-8', errors='replace')})
    sources = [{**source, 'path': source['path'].replace('\\', '/')} for source in sources]
    return sources, skipped


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args(argv)
    root = Path(args.source).resolve()
    if not root.is_dir():
        raise ValueError('Frontend source directory does not exist')
    sources, skipped = collect_sources(root)
    report = analyze_sources(sources)
    report['skipped_files'] = skipped
    target = Path(args.out)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'operations': len(report['operations']), 'resolved': sum(o['request_resolved'] for o in report['operations']),
                      'diagnostics': len(report['diagnostics']), 'out': str(target)}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
