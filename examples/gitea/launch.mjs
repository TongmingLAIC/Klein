import {chromium} from 'playwright';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {startBridge,pairPanel,sidebarLaunchOptions,openNativeSidebar} from '../../runtime/bridge.mjs';
import {openGitea} from './session.mjs';
export async function launchGitea({headless=false,directory=resolve(`output/gitea-${Date.now()}`),compilerBundle=process.env.COMPILER_BUNDLE??fileURLToPath(new URL('./package/bundle.json',import.meta.url))}={}){
 // Headless runs need the full browser (channel chromium = new headless);
 // the headless shell cannot load the sidebar extension.
 const channel=process.env.BROWSER_CHANNEL??(headless?'chromium':undefined);
 const context=await chromium.launchPersistentContext(resolve(directory,'browser'),{headless,...(channel?{channel}:{}),...sidebarLaunchOptions({headless})});
 let bridge;
 try {
  const page=context.pages()[0]??await context.newPage();await openGitea(page);
  bridge=await startBridge({directory:resolve(directory,'bridge'),targetUrl:page.url(),compilerBundle,env:{GITEA_CREDENTIALS_FILE:''},
    taskDisplay:{description:'在左侧 Gitea 页面创建一个修复 issue 和一个回归验收 issue。缺少描述时保留已完成的内容，在原表单等你补充后继续。',
      parameters:[{name:'first_title',label:'修复 issue 标题'},{name:'first_content',label:'修复 issue 描述'},{name:'second_title',label:'回归 issue 标题'},{name:'second_content',label:'回归 issue 描述'}],
      done:'两个 issue 已创建，官方回读核对通过。'}});
  const marker=randomUUID().slice(0,8);
  const panel=await pairPanel(context,bridge,page,{first_title:`[${marker}] 修复登录后的跳转`,first_content:'保留原目标地址；登录成功后返回原目标页面。',second_title:`[${marker}] 回归验收登录跳转`});
  return {context,page,panel,bridge,async close(){await bridge.close();await context.close()}};
 }catch(e){await bridge?.close();await context.close();throw e;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
 const session=await launchGitea();const sidebar=await openNativeSidebar(session.panel);
 if(sidebar.opened)await session.panel.close();
 console.log(`Runtime: ${session.bridge.runtime.origin}\nApplication: ${session.page.url()}\n${sidebar.opened?'原生侧边栏已打开，任务说明与参数在右侧。':'面板页已打开，请点其中的“在侧边栏打开”进入侧栏（'+sidebar.error+'）。'}`);
 let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;await session.close();process.exit(0)};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
