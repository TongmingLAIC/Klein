// Only the explicitly selected tab is attached. No content-script message bridge.
// Ported from an earlier internal Edge demo extension; the target
// URL check moved to the local bridge so this extension stays site-neutral.
let socket, tab, targetInfo, connection='disconnected', error='', state=null, connecting=false, released=false;
let nextId=0, heartbeat;
const requests=new Map(), sessions=new Set(), mainSession='runtime-tab';
const snapshot=()=>({connection,error,released,tab:tab&&{id:tab.id,url:tab.url,title:tab.title},state});
const publish=()=>chrome.runtime.sendMessage({type:'update',data:snapshot()}).catch(()=>{});
const send=value=>{if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(value));};
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}).catch(()=>{});
chrome.debugger.onEvent.addListener((source,method,params)=>{
  if(source.tabId!==tab?.id)return;
  if(method==='Target.attachedToTarget')sessions.add(params.sessionId);
  if(method==='Target.detachedFromTarget')sessions.delete(params.sessionId);
  send({type:'cdp-event',method,params,sessionId:source.sessionId||mainSession});
});
chrome.debugger.onDetach.addListener((source,reason)=>{
  if(source.tabId!==tab?.id||connection==='disconnecting'||released)return;
  error=`网页调试连接已断开（${reason}）。任务已停止；重新加载前请保留未保存内容。`;
  connection='disconnected';socket?.close();publish();
});
// A completed run never touches the page again: drop the debugger attach so
// the browser's "正在调试" bar disappears and the tab is fully the user's.
// State pushes keep flowing over the remaining socket; RECOVERY_REQUIRED and
// in-flight states deliberately keep the attach.
async function releaseOnCompletion(){
  if(released||!tab||state?.state!=='COMPLETED')return;
  released=true;sessions.clear();
  // Belt and braces next to the engine's own control() call: make sure the
  // page-side mask is gone before the debugger session drops.
  await chrome.debugger.sendCommand({tabId:tab.id},'Runtime.evaluate',{expression:'window.__externalControl?.({human:false,automation:false,state:"COMPLETED"})'}).catch(()=>{});
  await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});
  publish();
}
async function connect(token){
  if(connecting||socket||tab)throw new Error('请先结束当前连接。');
  connecting=true;error='';state=null;released=false;
  try{
    const [selected]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    if(!/^https?:/.test(selected?.url||''))throw new Error('请先打开需要协作的网页标签页。');
    if(!/^[a-f0-9]{64}$/.test(token))throw new Error('请输入启动服务时生成的配对码。');
    connection='connecting';tab=selected;publish();
    await chrome.debugger.attach({tabId:tab.id},'1.3');
    ({targetInfo}=await chrome.debugger.sendCommand({tabId:tab.id},'Target.getTargetInfo'));
    sessions.clear();await chrome.storage.session.set({pairingToken:token});
    socket=new WebSocket('ws://127.0.0.1:4319/extension');
    socket.onopen=()=>send({type:'hello',token,tab:{id:tab.id,url:tab.url,title:tab.title},targetInfo});
    socket.onmessage=event=>{void receive(JSON.parse(event.data));};
    socket.onerror=()=>{error='无法连接本地服务。请先启动 Runtime 启动器。';publish();};
    socket.onclose=async()=>{
      socket=null;clearInterval(heartbeat);
      for(const p of requests.values()){clearTimeout(p.timer);p.reject(new Error('连接已断开'));}requests.clear();
      if(connection!=='disconnecting'){
        connection='disconnected';
        // A completed run already handed the page back; transport loss after
        // it must not re-frame the finished task as stopped or recovering.
        if(!released)error||='本地服务已断开。Agent 已停止；页面已交还，请先核实未保存的修改，不要重复提交。';
        // On transport loss the runtime is gone for good, so the page goes to
        // the user with the recovery banner (no input blocking — control.js
        // treats RECOVERY_REQUIRED as human-operable); automation cannot write.
        if(tab&&!released){
          await chrome.debugger.sendCommand({tabId:tab.id},'Runtime.evaluate',{expression:'window.__externalControl?.({human:false,automation:false,state:"RECOVERY_REQUIRED"})'}).catch(()=>{});
          await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});
        }
      }
      tab=null;publish();
    };
    heartbeat=setInterval(()=>send({type:'ping'}),15000);
  }catch(e){
    if(tab)await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});
    tab=null;connection='disconnected';error=e.message;publish();throw e;
  }finally{connecting=false;}
}
async function receive(message){
  if(message.type==='command'){
    try{
      const {method,params={},sessionId}=message;
      if(['Target.createTarget','Target.closeTarget','Browser.close','Browser.crash'].includes(method))throw new Error('TAB_SCOPE_REJECTED');
      if(method==='Target.attachToTarget'&&params.targetId!==targetInfo.targetId)throw new Error('TAB_SCOPE_REJECTED');
      if(sessionId&&sessionId!==mainSession&&!sessions.has(sessionId))throw new Error('SESSION_SCOPE_REJECTED');
      const result=await chrome.debugger.sendCommand({tabId:tab.id,...(sessionId&&sessionId!==mainSession?{sessionId}:{})},method,params);
      if(method==='Target.attachToTarget'&&result.sessionId)sessions.add(result.sessionId);
      send({type:'command-result',id:message.id,result});
    }catch(e){send({type:'command-result',id:message.id,error:e.message});}
  }else if(message.type==='state'){state=message.state;connection='connected';publish();void releaseOnCompletion();}
  else if(message.type==='error'){error=message.error;publish();}
  else if(message.type==='result'){
    const p=requests.get(message.id);if(!p)return;clearTimeout(p.timer);requests.delete(message.id);
    if(message.error)p.reject(new Error(message.error));else p.resolve(message.result);
  }
}
async function command(action,args={}){
  if(connection!=='connected'||!socket)throw new Error('请先连接当前网页。');
  return new Promise((resolve,reject)=>{
    const id=++nextId,timer=setTimeout(()=>{requests.delete(id);reject(new Error('操作仍未返回，请查看当前状态；不要重复提交。'));},180000);
    requests.set(id,{resolve,reject,timer});send({type:'action',id,action,args});
  });
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(sender.id!==chrome.runtime.id||!sender.url?.startsWith(chrome.runtime.getURL('')))return;
  (async()=>{
    if(message.type==='snapshot')return snapshot();
    if(message.type==='connect')return connect(message.token);
    if(message.type==='focus'&&tab)return chrome.tabs.update(tab.id,{active:true});
    if(message.type==='action')return command(message.action,message.args);
    if(message.type==='disconnect'){
      await command('release');connection='disconnecting';
      // The debugger may already be detached after a completed run.
      await chrome.debugger.detach({tabId:tab.id}).catch(()=>{});socket.close();tab=null;state=null;error='';released=false;
      // onclose deliberately distinguishes an orderly release from transport loss.
      setTimeout(()=>{connection='disconnected';publish();},100);return;
    }
  })().then(data=>reply({ok:true,data}),e=>reply({ok:false,error:e.message}));return true;
});
