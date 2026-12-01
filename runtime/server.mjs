import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { GraphRuntime } from './engine.mjs';
import { check, ajv } from './contract.mjs';
const object=properties=>({type:'object',properties,additionalProperties:false});
export async function startRuntime({compilerBundle,browser:suppliedBrowser,cdpEndpoint,targetUrl,port=0,evidenceDir=resolve('output/runtime'),operationTimeout}) {
  check(compilerBundle,'COMPILER_BUNDLE_REQUIRED');
  check(targetUrl && /^https?:/.test(targetUrl),'TARGET_URL_REQUIRED');
  check(suppliedBrowser || cdpEndpoint,'CDP_ENDPOINT_REQUIRED');
  const browser=suppliedBrowser??await chromium.connectOverCDP(cdpEndpoint);
  const page=browser.contexts().flatMap(c=>c.pages()).find(p=>p.url()===targetUrl);
  check(page,'AUTHENTICATED_TARGET_TAB_REQUIRED');
  let runtime,origin,server;
  const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  try {
    runtime=new GraphRuntime({bundle:compilerBundle,page,evidenceDir,operationTimeout});await runtime.attach();
    const definitions=[
      {name:'workflow.start',description:'Execute the installed task graph until completion or human handoff.',inputSchema:runtime.plan.input_schema},
      {name:'runtime.inspect',description:'Read graph state, outputs and active handoff.',inputSchema:object({})},
      {name:'runtime.request_takeover',description:'Stop at the next safe boundary before a write.',inputSchema:object({})}
    ];
    const invoke=async(name,args)=>{
      const definition=definitions.find(t=>t.name===name);check(definition,'TOOL_UNAVAILABLE');check(ajv.validate(definition.inputSchema,args),'INVALID_INPUT');
      if(name==='runtime.inspect')return runtime.view();
      if(name==='runtime.request_takeover')return runtime.requestTakeover();
      return runtime.start(args);
    };
    server=http.createServer(async(req,res)=>{
      try {
        if(req.headers.host!==new URL(origin).host || req.headers.origin && req.headers.origin!==origin)return send(res,403,{code:'ORIGIN_REJECTED'});
        const path=new URL(req.url,origin).pathname;
        if(req.method==='GET' && path==='/api/state')return send(res,200,runtime.view());
        if(req.method==='GET' && path==='/api/health')return send(res,200,{service:'runtime',schema:'mcp.runtime/2',pid:process.pid,origin,targetUrl,permission:!!process.permission});
        if(req.method!=='POST')return send(res,404,{code:'NOT_FOUND'});
        let bytes='';for await(const c of req){bytes+=c;if(bytes.length>65536)throw Error('REQUEST_TOO_LARGE');}
        const body=bytes?JSON.parse(bytes):{};
        if(path==='/mcp') {
          const mcp=new Server({name:'workflow-graph',version:'2.0.0'},{capabilities:{tools:{}}});
          const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
          mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:definitions}));
          mcp.setRequestHandler(CallToolRequestSchema,async r=>{try{const data=await invoke(r.params.name,r.params.arguments??{});return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};}catch(e){return {isError:true,content:[{type:'text',text:JSON.stringify({code:e.message})}]};}});
          res.on('close',()=>{void transport.close();void mcp.close();});await mcp.connect(transport);return await transport.handleRequest(req,res,body);
        }
        if(req.headers['x-demo-host']!=='1'||!req.headers['content-type']?.includes('application/json'))return send(res,403,{code:'HOST_REQUEST_REQUIRED'});
        let result;
        if(path==='/api/start') {check(body.workflow_id===undefined||body.workflow_id===runtime.plan.id,'WORKFLOW_ID_MISMATCH');result=await runtime.start(body.input??{});}
        else if(path==='/api/focus'){await page.bringToFront();result={focused:true};}
        else if(path==='/api/takeover')result=runtime.state==='WAITING_USER'?await runtime.accept():runtime.requestTakeover();
        else if(path==='/api/accept')result=await runtime.accept(body.handoff_id);
        else if(path==='/api/release')result=await runtime.release();
        else if(path==='/api/return') {check(Number.isInteger(body.expected_state_version),'STATE_VERSION_REQUIRED');check(body.accept_current_content===undefined||typeof body.accept_current_content==='boolean','INVALID_INPUT');result=await runtime.handBack(body.handoff_id,body.expected_state_version,{accept_current_content:body.accept_current_content??false});}
        else return send(res,404,{code:'NOT_FOUND'});
        send(res,200,result);
      }catch(e){if(!res.headersSent)send(res,409,{code:e.message});else res.end();}
    });
    await new Promise((done,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',done);});origin=`http://127.0.0.1:${server.address().port}`;
    return {runtime,browser,page,server,origin,evidenceDir,async close(){await runtime.close();server.closeAllConnections();await new Promise(done=>server.close(done));if(!suppliedBrowser)await browser.close();}};
  }catch(e){if(runtime)await runtime.close();server?.close();if(!suppliedBrowser)await browser.close();throw e;}
}

export async function runRuntimeService() {
  const service=await startRuntime({targetUrl:process.env.TARGET_URL,cdpEndpoint:process.env.CDP_ENDPOINT,
    compilerBundle:process.env.COMPILER_BUNDLE,port:Number(process.env.RUNTIME_PORT??4317),
    evidenceDir:resolve(process.env.RUNTIME_DATA_DIR??'output/runtime'),
    operationTimeout:process.env.RUNTIME_OPERATION_TIMEOUT?Number(process.env.RUNTIME_OPERATION_TIMEOUT):undefined});
  console.log(`Runtime: ${service.origin}\nTarget: ${process.env.TARGET_URL}`);
  process.send?.({type:'ready',origin:service.origin,pid:process.pid});
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await service.close();process.exit(0);};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);process.on('message',message=>{if(message.type==='shutdown')void stop();});
  return service;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))await runRuntimeService();
