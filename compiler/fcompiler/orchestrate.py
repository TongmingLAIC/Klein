"""Compile a task into an executable workflow over a handler catalog.

The model plans; the executor runs the plan deterministically over MCP.  The
public repository ships the interface only: the endpoint, model id and API key
come from flags/environment (``FCOMPILER_MODEL_URL``, ``FCOMPILER_MODEL``,
``FCOMPILER_API_KEY``).  No credentials or private endpoints are stored here.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .artifacts import save
from .mcp_client import MCPClient
from .tool_model import FunctionModel
from .workflow import (DEFAULT_MAX_STEPS, DEFAULT_MAX_TOOL_CALLS,
                       WorkflowExecutor, require_workflow)
from .workflow_planner import WorkflowPlanner, WorkflowPlanningError, build_ui_view


def _load_json(path, what):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as exc:
        raise SystemExit(what + ' could not be read: ' + str(exc))


def _model_from_args(args):
    url = args.model_url or os.environ.get('FCOMPILER_MODEL_URL')
    model = args.model or os.environ.get('FCOMPILER_MODEL')
    if not url or not model:
        raise SystemExit('A model endpoint and model id are required: pass --model-url/--model '
                         'or set FCOMPILER_MODEL_URL/FCOMPILER_MODEL')
    key = os.environ.get(args.api_key_env)
    if not key:
        raise SystemExit('Missing API key: set the environment variable ' + args.api_key_env)
    return FunctionModel(url, model, key, max_tokens=args.model_max_tokens,
                         reasoning_effort=args.reasoning_effort, timeout=args.timeout_s)


def plan_workflow(catalog, task, model, *, params=None, max_repairs=2, max_steps=DEFAULT_MAX_STEPS,
                  ui_view=None):
    planner = WorkflowPlanner(model, catalog, max_repairs=max_repairs, max_steps=max_steps,
                              ui_view=ui_view)
    result = planner.plan(task, params=params)
    return result, planner


def _summary(workflow, execution):
    if execution.get('status') != 'finished':
        return 'Workflow failed: ' + str(execution.get('error') or 'unknown error')
    tools = [step['tool'] for step in workflow['steps']]
    prefix = ''
    planned_repairs = [repair for repair in execution.get('repairs', []) if repair.get('status') in ('planned', 'repaired')]
    if planned_repairs:
        prefix = 'Applied ' + str(len(planned_repairs)) + ' execution repair(s); '
    if execution.get('errors'):
        prefix += 'Completed with ' + str(len(execution['errors'])) + ' continued error(s); '
    return prefix + 'Executed ' + str(len(tools)) + ' step(s) with ' + str(execution.get('tool_calls')) + \
        ' tool calls; final page: ' + str((workflow.get('final') or {}).get('inspect') or 'unchanged')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--catalog', required=True, help='Handler catalog produced by extract-interfaces')
    parser.add_argument('--ui-graph', help='ui-graph.json produced by the ui-graph command; adds a page/element view to planning')
    parser.add_argument('--task', help='Natural-language task the workflow must complete')
    parser.add_argument('--out', required=True, help='Directory for workflow.json/planning.json/execution.json')
    parser.add_argument('--workflow', help='Execute or validate an existing workflow JSON instead of planning one')
    parser.add_argument('--params-json', default='{}', help='JSON object with values for declared workflow params')
    parser.add_argument('--model-url', help='OpenAI-compatible chat endpoint (default: FCOMPILER_MODEL_URL)')
    parser.add_argument('--model', help='Model id (default: FCOMPILER_MODEL)')
    parser.add_argument('--api-key-env', default='FCOMPILER_API_KEY', help='Environment variable holding the API key')
    parser.add_argument('--model-max-tokens', type=int, default=16384)
    parser.add_argument('--reasoning-effort', default='medium', help='Planner reasoning effort; very high effort can exhaust the tool-call output budget')
    parser.add_argument('--max-repairs', type=int, default=2, help='Validation repair rounds for the planner')
    parser.add_argument('--execution-repairs', type=int, default=2,
                        help='Model rounds that rewrite remaining steps after a failed execution step')
    parser.add_argument('--max-steps', type=int, default=DEFAULT_MAX_STEPS)
    parser.add_argument('--max-tool-calls', type=int, default=DEFAULT_MAX_TOOL_CALLS)
    parser.add_argument('--execute', action='store_true', help='Execute the plan against a live application')
    parser.add_argument('--connection', help='Connection JSON for the live browser runtime (required with --execute)')
    parser.add_argument('--timeout-s', type=float, default=600)
    args = parser.parse_args(argv)

    catalog = _load_json(args.catalog, 'Catalog')
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=True)
    params = _load_json_text(args.params_json, 'params')
    if not isinstance(params, dict):
        raise SystemExit('--params-json must be a JSON object')

    model = None
    planning = None
    planner = None
    if args.workflow:
        workflow = require_workflow(_load_json(args.workflow, 'Workflow'), catalog, max_steps=args.max_steps)
        workflow.setdefault('task', args.task or workflow.get('task'))
        planning = {'source': 'file', 'workflow': args.workflow, 'attempts': [], 'model_calls': 0}
    else:
        if not args.task:
            raise SystemExit('--task is required when --workflow is not supplied')
        model = _model_from_args(args)
        ui_view = None
        if args.ui_graph:
            graph = _load_json(args.ui_graph, 'UI graph')
            ui_view = build_ui_view(graph, catalog)
            if ui_view is None:
                print(json.dumps({'status': 'planned_without_ui_view',
                                  'note': 'ui-graph has no pages with catalog tools; planning on catalog cards only'},
                                 ensure_ascii=False), file=sys.stderr)
        try:
            planned, planner = plan_workflow(catalog, args.task, model, params=params,
                                             max_repairs=args.max_repairs, max_steps=args.max_steps,
                                             ui_view=ui_view)
        except WorkflowPlanningError as exc:
            save(output / 'planning.json', {'task': args.task, 'status': 'failed', 'error': str(exc),
                                            'attempts': planner.attempts if planner else [],
                                            'model_calls': len(model.records),
                                            'model_records': model.records})
            print(json.dumps({'status': 'planning_failed', 'error': str(exc)}, ensure_ascii=False))
            return 1
        workflow = planned['workflow']
        planning = {'source': 'model', 'attempts': planner.attempts, 'model_calls': planned['model_calls'],
                    'model_records': getattr(model, 'records', [])}
    save(output / 'workflow.json', workflow)
    if planning is not None:
        save(output / 'planning.json', planning)

    if not args.execute:
        print(json.dumps({'status': 'planned', 'steps': len(workflow.get('steps') or []),
                          'params': list((workflow.get('params') or {}).get('properties') or {}),
                          'planning_model_calls': (planning or {}).get('model_calls', 0),
                          'out': str(output)}, ensure_ascii=False))
        return 0

    if not args.connection:
        raise SystemExit('--connection is required with --execute')
    connection = _load_json(args.connection, 'Connection')
    command = [sys.executable, '-m', 'fcompiler.mcp_server', '--catalog', str(Path(args.catalog)),
               '--connection', str(Path(args.connection))]
    with (output / 'server.log').open('w') as log:
        client = MCPClient(command, stderr=log, timeout=min(120, max(30, args.timeout_s)))
        try:
            client.initialize()
            executor = WorkflowExecutor(client, catalog, workflow, params,
                                        max_tool_calls=args.max_tool_calls, max_steps=args.max_steps)
            repairs = []
            steps = list(workflow['steps'])
            index = 0
            outcome = executor.run_steps(steps)
            while outcome['status'] == 'failed':
                failed_index = index + int(outcome.get('failed_index') or 0)
                failed_step = outcome.get('failed_step') or {}
                if planner is None or len(repairs) >= args.execution_repairs or not failed_step.get('id'):
                    break
                successful = {step_id for step_id in executor.context['steps']
                              if step_id != failed_step.get('id')}
                try:
                    repaired = planner.repair_step(workflow.get('task') or args.task, workflow,
                                                   failed_step, outcome.get('error', ''), executor.records,
                                                   known_steps=successful,
                                                   remaining_steps=steps[failed_index + 1:], params=params)
                except WorkflowPlanningError as exc:
                    repairs.append({'status': 'repair_failed', 'failed_step': failed_step.get('id'),
                                    'error': str(exc), 'attempts': planner.attempts})
                    break
                steps[failed_index] = repaired['step']
                repairs.append({'status': 'repaired', 'failed_step': failed_step.get('id'),
                                'step': repaired['step'], 'attempts': repaired['attempts']})
                index = failed_index
                outcome = executor.run_steps(steps[index:])
            if outcome['status'] == 'finished':
                outcome = executor.inspect(workflow.get('final') or {})
            elif (workflow.get('final') or {}).get('inspect'):
                inspected = executor.inspect(workflow.get('final'))
                if inspected.get('status') == 'finished':
                    outcome['final_inspection'] = 'completed'
            execution = executor.execution(outcome, repairs=repairs, workflow=workflow)
        finally:
            client.close()
    # Count actual responses once, including unsuccessful repair attempts.
    execution['model_calls'] = len(model.records) if model is not None else 0
    execution['limits'] = {'max_steps': args.max_steps, 'max_tool_calls': args.max_tool_calls,
                           'timeout_s': args.timeout_s}
    save(output / 'execution.json', execution)
    run = {
        'task': workflow.get('task') or args.task,
        'workflow': 'dynamic_orchestration',
        'status': 'finished' if execution['status'] == 'finished' else 'failed',
        'self_report': {'completed': execution['status'] == 'finished',
                        'summary': _summary(workflow, execution)},
        'model_calls': execution.get('model_calls', 0),
        'tool_calls': execution.get('tool_calls', 0),
        'elapsed_s': execution.get('elapsed_s'),
        'limits': execution['limits'],
        'planning_attempts': len((planning or {}).get('attempts') or []),
    }
    save(output / 'run.json', run)
    save(output / 'transcript.json', {'messages': [], 'model_records': (planning or {}).get('model_records', []),
                                      'mcp_messages': list(client.events), 'workflow_plan': str(output / 'workflow.json'),
                                      'planning_attempts': (planning or {}).get('attempts', [])})
    print(json.dumps({'status': run['status'], 'steps': len(workflow.get('steps') or []),
                      'tool_calls': execution.get('tool_calls'),
                      'planning_model_calls': execution.get('model_calls'),
                      'error': execution.get('error') or None,
                      'out': str(output)}, ensure_ascii=False))
    return 0 if run['status'] == 'finished' else 1


def _load_json_text(text, what):
    try:
        return json.loads(text)
    except ValueError as exc:
        raise SystemExit(what + ' must be valid JSON: ' + str(exc))


if __name__ == '__main__':
    from .model_transport import run_model_cli
    raise SystemExit(run_model_cli(main))
