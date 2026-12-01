import {chromium} from 'playwright';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {startBridge,pairPanel,sidebarLaunchOptions,openNativeSidebar} from '../../runtime/bridge.mjs';
import {openPlane} from './session.mjs';
export async function launchPlane({headless=false,directory=resolve(`output/plane-${Date.now()}`),compilerBundle=process.env.COMPILER_BUNDLE??fileURLToPath(new URL('./package/bundle.json',import.meta.url))}={}){
 // Headless runs need the full browser (channel chromium = new headless);
 // the headless shell cannot load the sidebar extension.
 const channel=process.env.BROWSER_CHANNEL??(headless?'chromium':undefined);
 const context=await chromium.launchPersistentContext(resolve(directory,'browser'),{headless,...(channel?{channel}:{}),...sidebarLaunchOptions({headless})});
 let bridge;
 try {
  const page=context.pages()[0]??await context.newPage();await openPlane(page);
  bridge=await startBridge({directory:resolve(directory,'bridge'),targetUrl:page.url(),compilerBundle,operationTimeout:60000,env:{PLANE_CREDENTIALS_FILE:''},
    taskDisplay:{description:'在左侧 Plane 页面创建一个项目（默认可见性），再在其中创建第一个交付周期。周期缺少目标时会保留已填写的表单，等你补充后继续。',
      parameters:[{name:'project_name',label:'项目名称'},{name:'project_identifier',label:'项目标识'},{name:'project_description',label:'项目描述'},{name:'cycle_name',label:'周期名称'},{name:'cycle_description',label:'周期目标'}],
      done:'项目与交付周期已创建，官方回读核对通过。'}});
  let identifier='P'+randomUUID().replaceAll('-','').slice(0,8).toUpperCase();
  const panel=await pairPanel(context,bridge,page,{project_name:identifier+' Login recovery',project_identifier:identifier,project_description:'Preserve the destination after login.',cycle_name:'First delivery'});
  return {context,page,panel,bridge,async close(){await bridge.close();await context.close()}};
 }catch(e){await bridge?.close();await context.close();throw e;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
 const session=await launchPlane();const sidebar=await openNativeSidebar(session.panel);
 if(sidebar.opened)await session.panel.close();
 console.log(`Runtime: ${session.bridge.runtime.origin}\nApplication: ${session.page.url()}\n${sidebar.opened?'原生侧边栏已打开，任务说明与参数在右侧。':'面板页已打开，请点其中的“在侧边栏打开”进入侧栏（'+sidebar.error+'）。'}`);
 let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;await session.close();process.exit(0)};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
