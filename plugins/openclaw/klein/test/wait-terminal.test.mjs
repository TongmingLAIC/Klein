import test from 'node:test';
import assert from 'node:assert/strict';
import {pollUntilTerminal} from '../dist/a2a-client.js';

// Unit coverage for the terminal-wait poller that holds the dispatching turn
// open: return as soon as the task leaves the working state (the deadline is
// a ceiling, not a duration), hand back the working view on deadline or user
// abort, and ride out transiently failing GetTask calls.

const working=id=>({id,status:{state:'TASK_STATE_WORKING'},extensions:{workflowRuntime:{}}});
const terminal=(id,state='TASK_STATE_COMPLETED')=>({id,status:{state},extensions:{workflowRuntime:{}}});
const sleep=ms=>new Promise(done=>setTimeout(done,ms));

test('an already-terminal view returns without any polling',async()=>{
  let fetches=0;
  const view=await pollUntilTerminal(terminal('t1'),async()=>{fetches++;return terminal('t1');},60_000);
  assert.equal(view.status.state,'TASK_STATE_COMPLETED');
  assert.equal(fetches,0);
});

test('polls until the terminal state and returns immediately there',async()=>{
  const views=[working('t1'),working('t1'),terminal('t1')];
  let fetches=0;
  const view=await pollUntilTerminal(working('t1'),async()=>views[Math.min(fetches++,views.length-1)],60_000,undefined,5);
  assert.equal(view.status.state,'TASK_STATE_COMPLETED');
  assert.equal(fetches,3);
});

test('returns the working view when the wait budget runs out',async()=>{
  const started=Date.now();
  const view=await pollUntilTerminal(working('t1'),async()=>working('t1'),80,undefined,5);
  assert.equal(view.status.state,'TASK_STATE_WORKING');
  const elapsed=Date.now()-started;
  assert.ok(elapsed>=70&&elapsed<2000,`deadline should bound the wait (elapsed=${elapsed}ms)`);
});

test('a user abort stops the wait promptly and keeps the task id',async()=>{
  const controller=new AbortController();
  setTimeout(()=>controller.abort(),25);
  let fetches=0;
  const view=await pollUntilTerminal(working('t1'),async()=>{fetches++;return working('t1');},60_000,controller.signal,5);
  assert.equal(view.status.state,'TASK_STATE_WORKING');
  assert.equal(view.id,'t1');
  assert.ok(fetches<10,`abort should stop polling quickly (fetches=${fetches})`);
});

test('a transiently failing host keeps waiting and still returns the terminal view',async()=>{
  let fetches=0;
  const view=await pollUntilTerminal(working('t1'),async()=>{
    fetches++;
    if(fetches===1)throw new Error('HTTP 500');
    return terminal('t1');
  },60_000,undefined,5);
  assert.equal(view.status.state,'TASK_STATE_COMPLETED');
  assert.ok(fetches>=2,'the failed poll must not end the wait');
});
