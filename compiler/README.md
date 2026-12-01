# Compiler

源码提取、任务图校验和最终打包都属于 Compiler。唯一 Runtime 构建入口是 `build-runtime.mjs`；输出数据包，由同一个 Runtime 执行器解释执行。

## 从源码提取工具

```sh
npm run setup
node compiler/cli.mjs extract-interfaces --source examples/docmost/source --out output/extraction
```

Python 解释器可用 `COMPILER_PYTHON` 指定。前端分析器提取接口、请求参数、schema、源码证据与依赖，不执行网站、不调用 LLM。模板类页面（HTML/PHP/ERB/EJS/HBS/Twig/JSP）中的内联脚本与表单声明、外置纯 JS 脚本的原生 DOM 绑定与 XMLHttpRequest 调用同样进入解析；JSP scriptlet/EL/JSTL 服务端孔洞按 `server_rendered` 保守建模，不进入模型输入。编码 Agent 据此对照需求和源码生成业务任务图、字段策略和官方回读规则。

提取结果可能不完整。Plane 1.4.3 的继承 `APIService` 调用尚不能完整解析，所选源码得到 64 项 partial、0 个可调用工具；全前端分析还触及默认 Node 堆上限。该示例使用 Agent 对照源码审查补齐的目录，再走相同的校验、Adaptation 和打包入口。工具目录的来源必须如实记录，不能把接入成功等同于静态 Compiler 完全支持该代码结构。

`frontend-contracts`、`runtime-contract` 等 CLI 是源码分析工具，其中表单报告标记为 `analysis_only`，不产生另一套可运行包。Compiler 内部的 MCP/规划研究工具也不作为项目 Runtime 的安装或启动入口。

## 构建和安装

拿到通过 Adaptation 校验的绑定后：

```sh
node compiler/build-runtime.mjs examples/docmost/workflow.json examples/docmost/catalog.json examples/docmost/bindings.json output/package
node compiler/install-runtime.mjs output/package
```

四个位置参数依次是任务图、工具目录、页面绑定和新输出目录。构建拒绝循环、未知节点/工具、未绑定参数、未验证字段及不受支持的配置，保留所有节点及参数引用。输出 `bundle.json` 与 `build.json`；不生成应用专用执行类。

安装到 `runtime/installed/<workflow-id>/`，默认拒绝覆盖。只有停止对应 Runtime 并审查替换内容后才使用 `--replace`。安装不等于业务验收；已安装路径通过 `COMPILER_BUNDLE` 交给 Runtime。

从 Docmost 源码重新提取并重放已保存的模型提案：`node examples/docmost/rebuild.mjs output/rebuilt`。此命令不调用新模型，也不冒充新现场验收。

测试：`npm run test:compiler` 检查源码提取和 Compiler 内部协议；`npm test` 检查最终打包、适配和 Runtime 链路。协议细节见 [完整 Workflow](../docs/WORKFLOW.md)。
