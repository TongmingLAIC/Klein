# Edge Side Panel 与当前 Runtime

仓库只保留一套侧栏：[扩展](../runtime/extension/manifest.json)位于 `runtime/extension/`，[桥接](../runtime/bridge.mjs)位于 `runtime/bridge.mjs`。示例、OpenClaw 插件和手动配对连接同一个 server / GraphRuntime。旧的侧栏目录和网页控制台已删除。

```mermaid
flowchart LR
  P[Edge Side Panel] <--> W[扩展后台]
  W <-->|本地配对 WebSocket| B[Runtime bridge]
  B <-->|动作与状态| R[Runtime server / engine]
  R <-->|限定标签页的 CDP| B
  W <-->|chrome.debugger| A[原网站标签页]
```

原网站源码、布局和业务逻辑不修改。Runtime 在当前页面临时注入事件监听、表单绑定及输入遮罩，接管时隐藏遮罩。完成时移除遮罩并解除 debugger 附加；未知结果停止自动执行，页面以不拦截输入的提示条交还人工核实。

## 运行示例

按各 example 准备原网站和私有登录配置后运行：

```sh
npm run demo:gitea
npm run demo:docmost
npm run demo:plane
```

有头交互默认 Microsoft Edge，`BROWSER_CHANNEL=chromium` 可选择已安装的 Playwright Chromium。启动器自动配对并打开原生侧栏；无头测试使用同一扩展的标签页界面。JSON 编辑器折叠在高级选项中，任务卡显示已知参数。只传用户已经提供的信息，执行到缺信息的节点才请求接管；已填值和前序结果保留。

点击“开始接管网页”后在原表单补充，再点击交还；自行保存后交还只核验，不重复提交。合法空值需明确确认。未完成任务不能通过结束连接跳过接管核验；异常停止后可先核实实际保存结果再结束连接。

## 连接已经打开的网页

1. 在 `edge://extensions` 开启开发人员模式，加载解压缩扩展目录 `runtime/extension`。
2. 打开并登录已适配的原网站，停在任务开始页面。
3. 明确提供 bundle 和该页面完整 URL，启动同一个桥接：

   ```sh
   npm run edge -- examples/gitea/package/bundle.json http://127.0.0.1:3468/runtime-demo/runtime-handoff-evaluation/issues/new
   ```

4. 点击扩展图标，在侧栏输入终端给出的配对码。

桥接固定使用 `127.0.0.1:4319`，同机只支持一个活动会话。只附加配对时选中的 tab，URL 必须精确匹配，没有开放浏览器远程调试端口。配对码不写入桥接连接记录。断线不自动重连或重放，关闭并重开面板可恢复本次草稿与状态。

## 验证

```sh
npm test
npm run test:edge
node examples/gitea/verify-edge.mjs output/edge-gitea
node examples/gitea/audit.mjs output/edge-gitea
```

`test:edge` 实际打开 Edge 并操作原生侧栏，覆盖补齐交还、人工保存交还、重载与断线停止；无头扩展测试在 `tests/launcher.test.mjs`。真实网站验收与 fixture 分开记录，结果与局限见 [验收记录](VALIDATION.md)。

下图为真实 Gitea 窗口的验收截图：第一个 Issue 已保存，第二个标题已填，缺正文时等待接管。对应 [运行记录](verification/edge-preview-2026-11-21.json)。

![Gitea 原网页与原生侧栏历史截图](verification/edge-gitea-handoff-2026-11-21.png)
