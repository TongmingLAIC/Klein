import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {supervise} from '../integrations/a2a/launch-child.mjs';

// Unit coverage for the window fold on completion: the finished task's
// browser window is minimized — the result is already on the chat side and
// the kept-open window is for inspection only — while a recovery failure
// keeps the window visible for the manual verification. A minimize call that
// fails never delays or breaks the terminal report.

const sleep=ms=>new Promise(done=>setTimeout(done,ms));
async function stateServer(state){
  const server=http.createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({state,workflow_id:'w',nodes:{},outputs:{},events:[]}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return {server,origin:`http://127.0.0.1:${server.address().port}`};
}
async function superviseState(state,{minimize}={}){
  const {server,origin}=await stateServer(state);
  let minimized=0;
  const context=new EventEmitter();
  const handle={context,runtimeOrigin:origin,
    errors:{describeError:()=>'恢复状态',labelOf:(view,name)=>name},
    directory:'dir',
    minimizeOnDone:minimize??(()=>{minimized++;return Promise.resolve();})};
  const events=[];
  const supervision=supervise(handle,{emit:event=>events.push(event)});
  // The supervisor samples /api/state every 1.5s; wait for its terminal event.
  const deadline=Date.now()+15000;
  while(!events.some(event=>event.type==='completed'||event.type==='failed')&&Date.now()<deadline)await sleep(100);
  context.emit('close'); // the browser closes (host auto-close / user action)
  const terminal=await supervision;
  await new Promise(done=>server.close(done));
  return {terminal,events,minimized};
}

test('a completed task folds its browser window into the taskbar',async()=>{
  const {terminal,events,minimized}=await superviseState('COMPLETED');
  assert.equal(terminal.type,'completed');
  assert.ok(events.some(event=>event.type==='completed'));
  assert.equal(minimized,1);
});

test('a recovery failure keeps the window visible for manual verification',async()=>{
  const {terminal,minimized}=await superviseState('RECOVERY_REQUIRED');
  assert.equal(terminal.type,'failed');
  assert.equal(terminal.code,'recovery_required');
  assert.equal(minimized,0);
});

test('a minimize call that fails never breaks the terminal report',async()=>{
  const {terminal,events}=await superviseState('COMPLETED',{minimize:()=>Promise.reject(new Error('window refused'))});
  assert.equal(terminal.type,'completed');
  assert.ok(events.some(event=>event.type==='completed'));
});
