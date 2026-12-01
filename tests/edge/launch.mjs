// Test-only headed Edge harness over the canonical bridge and extension.
import {chromium} from 'playwright';
import {resolve,join} from 'node:path';
import {startBridge,sidebarArgs,pairPanel,openNativeSidebar} from '../../runtime/bridge.mjs';
export async function launchSidePanel({compilerBundle,preparePage,initialInput={},directory}) {
 directory=resolve(directory);let context,bridge;
 try {
  context=await chromium.launchPersistentContext(join(directory,'browser'),{channel:'msedge',headless:false,viewport:null,args:[...sidebarArgs(),'--start-maximized']});
  const page=context.pages()[0];await preparePage(page);
  bridge=await startBridge({directory:join(directory,'bridge'),compilerBundle,targetUrl:page.url()});
  const panel=await pairPanel(context,bridge,page,initialInput);
  const sidebar=await openNativeSidebar(panel);if(!sidebar.opened)throw Error(sidebar.error);
  await panel.close();
  return {context,page,bridge,directory,async close(){await bridge.close();await context.close()}};
 }catch(error){await bridge?.close();await context?.close();throw error;}
}
