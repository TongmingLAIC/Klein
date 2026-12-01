import { chromium } from 'playwright';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridge,pairPanel,sidebarLaunchOptions,openNativeSidebar } from '../../runtime/bridge.mjs';
import { openDocmost } from './session.mjs';

export async function launchDocmost({headless=false,directory=resolve(`output/docmost-${Date.now()}`),compilerBundle=process.env.COMPILER_BUNDLE??fileURLToPath(new URL('./package/bundle.json',import.meta.url))}={}) {
  // Headless runs need the full browser (channel chromium = new headless);
  // the headless shell cannot load the sidebar extension.
  const channel=process.env.BROWSER_CHANNEL??(headless?'chromium':undefined);
  const context=await chromium.launchPersistentContext(resolve(directory,'browser'),{headless,...(channel?{channel}:{}),...sidebarLaunchOptions({headless})});
  let bridge;
  try {
    const page=context.pages()[0]??await context.newPage();await openDocmost(page);
    bridge=await startBridge({directory:resolve(directory,'bridge'),targetUrl:page.url(),compilerBundle,
      env:{DOCMOST_EMAIL:'',DOCMOST_PASSWORD:'',DOCMOST_CREDENTIALS_FILE:''},
      taskDisplay:{description:'在左侧 Docmost 页面依次创建两个空间，再回读第一个空间确认结果。缺少描述的空间会保留已填写的表单，等你补充后继续。',
        parameters:[{name:'first_name',label:'第一个空间名称'},{name:'first_description',label:'第一个空间描述'},{name:'second_name',label:'第二个空间名称'},{name:'second_description',label:'第二个空间描述'}],
        done:'两个空间已创建，第一个空间回读核对通过。'}});
    const suffix=randomUUID().slice(0,8);
    const panel=await pairPanel(context,bridge,page,{first_name:'first'+suffix,first_description:'Known description',second_name:'second'+suffix});
    return {context,page,panel,bridge,async close(){await bridge.close();await context.close();}};
  }catch(error){await bridge?.close();await context.close();throw error;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const session=await launchDocmost();const sidebar=await openNativeSidebar(session.panel);
  if(sidebar.opened)await session.panel.close();
  console.log(`Runtime: ${session.bridge.runtime.origin}\nApplication: ${session.page.url()}\n${sidebar.opened?'原生侧边栏已打开，任务说明与参数在右侧。':'面板页已打开，请点其中的“在侧边栏打开”进入侧栏（'+sidebar.error+'）。'}`);
  let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;await session.close();process.exit(0);};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
