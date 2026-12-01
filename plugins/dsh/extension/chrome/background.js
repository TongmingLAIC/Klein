// Only the explicitly selected tab is attached. No content-script message bridge.
let socket, tab, targetInfo, connection='disconnected', error='', state=null, definition=null, draft=null, connecting=false;
let nextId=0, heartbeat;
const requests=new Map(), sessions=new Set(), mainSession='runtime-tab';
const snapshot=()=>({connection,error,tab:tab&&{id:tab.id,url:tab.url,title:tab.title},state,definition,draft});
const publish=()=>chrome.runtime.sendMessage({type:'update',data:snapshot()}).catch(()=>{});
const send=value=>{if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(value));};
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}).catch(()=>{});
// sidePanel.open() from a CDP-dispatched click (how the dsh plugin docks the
// panel without a human) docks the panel AND spawns default_path as a stray
// tab. The docked panel is not a tab, so any sidepanel.html TAB is by
// definition the stray one: close it the instant it appears and give focus
// back to the site tab. Only armed while the plugin is docking (autoPair
// just written, not yet consumed) so a user who deliberately opens the panel
// in a tab later is left alone.
let sweepUntil=0;
chrome.storage.session.onChanged.addListener(ch=>{
  if(ch.autoPair?.newValue && !ch.autoPair.newValue.consumed) sweepUntil=Date.now()+30000;
});
chrome.tabs.onCreated.addListener(t=>{
  if(Date.now()>sweepUntil) return;
  if(!(t.url||t.pendingUrl||'').startsWith(chrome.runtime.getURL('sidepanel'))) return;
  chrome.tabs.remove(t.id).catch(()=>{});
  // The site tab is the only http(s) tab in this window; put it back in front.
  chrome.tabs.query({windowId:t.windowId}).then(ts=>{
    const site=ts.find(x=>/^https?:\/\//.test(x.url||''));
    if(site) return chrome.tabs.update(site.id,{active:true});
  }).catch(()=>{});
});
chrome.debugger.onEvent.addListener((source,method,params)=>{
  if(source.tabId!==tab?.id)return;
  if(method==='Target.attachedToTarget')sessions.add(params.sessionId);
  if(method==='Target.detachedFromTarget')sessions.delete(params.sessionId);
  send({type:'cdp-event',method,params,sessionId:source.sessionId||mainSession});
});
chrome.debugger.onDetach.addListener((source,reason)=>{
  if(source.tabId!==tab?.id||connection==='disconnecting')return;
  error=`网页调试连接已断开（${reason}）。任务已停止；重新加载前请保留未保存内容。`;
  connection='disconnected';socket?.close();publish();
});
async function connect(token,endpoint,explicitTabId){
  if(connecting||socket||tab)throw new Error('请先结束当前连接。');
  connecting=true;error='';state=null;draft=null;
  try{
    // explicitTabId: the dsh plugin's auto-launcher names the target tab so the
    // side panel does not have to be the active tab (it never is, when the
    // panel itself is driving). Falls back to the active tab for manual use.
    let selected;
    if(explicitTabId){ selected=(await chrome.tabs.get(explicitTabId)); }
    else {
      // Prefer the active tab, but never the side panel tab itself (it is the
      // active one whenever the panel drives the connect). Fall back to the
      // first http(s) tab in the same window, then anywhere.
      const [active]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
      if(active && /^https?:\/\//.test(active.url||'')) selected=active;
      else {
        const cands=(await chrome.tabs.query({})).filter(t=>/^https?:\/\//.test(t.url||''));
        selected=cands.find(t=>t.windowId===active?.windowId) ?? cands[0];
      }
    }
    if(!/^https?:\/\//.test(selected?.url||''))throw new Error('请先选中已登录的原网站标签页。');
    if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint)||!Number(new URL(endpoint).port))throw new Error('服务地址应为 ws://127.0.0.1:端口。');
    if(!/^[a-f0-9]{64}$/.test(token))throw new Error('请输入启动服务时生成的配对码。');
    connection='connecting';tab=selected;publish();
    await chrome.debugger.attach({tabId:tab.id},'1.3');
    ({targetInfo}=await chrome.debugger.sendCommand({tabId:tab.id},'Target.getTargetInfo'));
    // Site adapter (vendor-authored page adaptation, served by the dsh plugin).
    // Register for every future navigation FIRST, then evaluate once now: the
    // engine navigates between pages and must find the adapted <form> on
    // arrival. Failures are non-fatal (sites with real forms ship no adapter).
    await injectAdapter(tab.id);
    sessions.clear();await chrome.storage.session.set({pairingToken:token});    socket=new WebSocket(endpoint+'/extension');
    socket.onopen=()=>send({type:'hello',token,tab:{id:tab.id,url:tab.url,title:tab.title},targetInfo});
    socket.onmessage=event=>{try{void receive(JSON.parse(event.data));}catch{error='服务消息无效，连接已停止。';socket?.close();}};
    socket.onerror=()=>{error='无法连接本地服务，请确认 Runtime 已启动。';publish();};
    socket.onclose=async()=>{
      socket=null;clearInterval(heartbeat);
      for(const p of requests.values()){clearTimeout(p.timer);p.reject(new Error('连接已断开'));}requests.clear();
      if(connection!=='disconnecting'){
        connection='disconnected';error||='本地服务已断开。Agent 已停止，页面保持保护；请先保留未保存内容。';
        // Never unlock on transport loss: a submitted effect may still be unknown.
        if(tab){
          await chrome.debugger.sendCommand({tabId:tab.id},'Runtime.evaluate',{expression:'window.__graphOwner && window.__externalControl?.({human:false,automation:false,state:"RECOVERY_REQUIRED"})'}).catch(()=>{});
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
  }else if(message.type==='state'){
    const prev=state?.state;state=message.state;definition=message.definition;connection='connected';publish();
    // Page lock on RECOVERY_REQUIRED: the write outcome is unknown, and the
    // modal's submit button is still live. Inject a veil through the already-
    // attached debugger (more reliable than hoping the engine's __externalControl
    // call lands after the adapter installed its wrapper). Clears on any other state.
    if(tab && prev!==state.state){
      const lock=state.state==='RECOVERY_REQUIRED';
      const expr=lock
        ?`(()=>{if(document.getElementById('klein-lock-veil'))return;const v=document.createElement('div');v.id='klein-lock-veil';v.style.cssText='position:fixed;inset:0;z-index:2147483000;background:rgba(11,15,23,.55);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;color:#e6edf3;font:600 15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-align:center;cursor:not-allowed';v.innerHTML='<div><div style="font-size:40px;margin-bottom:10px">\u26a0\ufe0f</div>\u5de5\u4f5c\u6d41\u5df2\u505c\u6b62<br><span style="font-size:12px;font-weight:400;color:#8b949e">\u8fd9\u6b21\u64cd\u4f5c\u7684\u7ed3\u679c\u672a\u786e\u8ba4\uff0c\u9875\u9762\u5df2\u9501\u5b9a\u4ee5\u9632\u91cd\u590d\u63d0\u4ea4\u3002<br>\u8bf7\u56de\u5230\u53f3\u4fa7\u9762\u677f\u70b9\u300c\u7ed3\u675f\u8fd0\u884c\u300d\u540e\u91cd\u65b0\u5f00\u59cb\u3002</span></div>';document.body.appendChild(v)})()`
        :`(()=>{document.getElementById('klein-lock-veil')?.remove()})()`;
      await chrome.debugger.sendCommand({tabId:tab.id},'Runtime.evaluate',{expression:expr}).catch(()=>{});
    }
  }
  else if(message.type==='error'){error=message.error;publish();}
  else if(message.type==='result'){
    const p=requests.get(message.id);if(!p)return;clearTimeout(p.timer);requests.delete(message.id);
    if(message.error)p.reject(new Error(message.error));else p.resolve(message.result);
  }
}
async function command(action,args={}){
  if(connection!=='connected'||!socket)throw new Error('请先连接当前网页。');
  return new Promise((resolve,reject)=>{
    const id=++nextId,timer=setTimeout(()=>{requests.delete(id);reject(new Error('操作仍未返回，请查看当前状态；不要重复提交。'));},900000);
    requests.set(id,{resolve,reject,timer});send({type:'action',id,action,args});
  });
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(sender.id!==chrome.runtime.id||!sender.url?.startsWith(chrome.runtime.getURL('')))return;
  (async()=>{
    if(message.type==='snapshot')return snapshot();
    if(message.type==='draft'){if(typeof message.value!=='string'||message.value.length>65536)throw Error('INPUT_TOO_LARGE');draft=message.value;return;}
    if(message.type==='connect')return connect(message.token,message.endpoint,message.tabId);
    if(message.type==='focus'&&tab)return chrome.tabs.update(tab.id,{active:true});
    if(message.type==='action')return command(message.action,message.args);
    if(message.type==='disconnect'){
      await command('release');connection='disconnecting';
      await chrome.debugger.detach({tabId:tab.id});socket.close();tab=null;state=null;error='';
      // onclose deliberately distinguishes an orderly release from transport loss.
      setTimeout(()=>{connection='disconnected';publish();},100);return;
    }
  })().then(data=>reply({ok:true,data}),e=>reply({ok:false,error:e.message}));return true;
});

// Site adapter injection: fetched from the dsh plugin's /klein/adapter.js and
// injected into the selected tab's MAIN world via the already-attached
// debugger. Page.addScriptToEvaluateOnNewDocument keeps it alive across the
// engine's page navigations; a one-off Runtime.evaluate covers the current page.
async function injectAdapter(tabId){
  // The plugin origin is never hard-coded: the launcher writes `autoPair`
  // (which carries pluginOrigin) before the panel pairs, so it is already in
  // session storage when connect() runs. A plugin served on another port just
  // writes its own origin there.
  const {autoPair}=await chrome.storage.session.get('autoPair');
  const origin=autoPair?.pluginOrigin;
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin||''))return;
  const res=await fetch(origin+'/klein/adapter.js',{signal:AbortSignal.timeout(4000)});
  if(!res.ok)return; // no adapter shipped for this site
  const source=await res.text();
  if(!source.trim())return;
  await chrome.debugger.sendCommand({tabId},'Page.addScriptToEvaluateOnNewDocument',{source}).catch(()=>{});
  await chrome.debugger.sendCommand({tabId},'Runtime.evaluate',{expression:source}).catch(()=>{});
}