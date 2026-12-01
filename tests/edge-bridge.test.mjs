import test from 'node:test';import assert from 'node:assert/strict';import {once} from 'node:events';import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';import {join,resolve} from 'node:path';import {WebSocket} from 'ws';
import {startBridge} from '../runtime/bridge.mjs';import {graphFixture} from './fixtures/graph-app.mjs';
test('extension bridge rejects web origins, wrong pairing tokens and a different selected page before Runtime starts',async()=>{
 await mkdir('output',{recursive:true});const dir=await mkdtemp(resolve('output/bridge-policy-')),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(graphFixture()));const targetUrl='http://127.0.0.1:3000/lookup';
 const bridge=await startBridge({port:0,directory:dir,compilerBundle:bundle,targetUrl});
 try{
  const web=new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`,{origin:'http://evil.invalid'});const error=await once(web,'error');assert.match(error[0].message,/403/);
  for(const [token,url] of [['0'.repeat(64),targetUrl],[bridge.token,'http://127.0.0.1:3000/other']]){const ws=new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`,{origin:'chrome-extension://'+'a'.repeat(32)});await once(ws,'open');ws.send(JSON.stringify({type:'hello',token,tab:{id:1,url},targetInfo:{type:'page',targetId:'page-1',url}}));const [code]=await once(ws,'close');assert.equal(code,1008);assert.ok(!bridge.runtime);}
 }finally{await bridge.close()}
});
