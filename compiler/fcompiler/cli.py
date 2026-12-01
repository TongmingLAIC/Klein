"""Focused CLI for the frontend-only MCP compiler pipeline."""
import importlib
import sys
from .model_transport import run_model_cli

def main():
    commands = {'mcp-serve': 'mcp_server', 'compose': 'compose', 'frontend-contracts': 'frontend',
                'extract-interfaces': 'interfaces', 'discover-pages': 'pages',
                'orchestrate': 'orchestrate', 'runtime-contract': 'runtime_contract'}
    if len(sys.argv) < 2 or sys.argv[1] in ('-h', '--help'):
        print('Usage: mcp-compile {extract-interfaces|frontend-contracts|runtime-contract|mcp-serve|compose|discover-pages|orchestrate} [options]')
        print('Use COMMAND --help for options.')
        return 0
    command = sys.argv[1]
    if command not in commands:
        print('Unknown command: ' + command, file=sys.stderr)
        return 2
    sys.argv = [sys.argv[0] + ' ' + command, *sys.argv[2:]]
    return run_model_cli(importlib.import_module('fcompiler.' + commands[command]).main)

if __name__ == '__main__':
    raise SystemExit(main())
