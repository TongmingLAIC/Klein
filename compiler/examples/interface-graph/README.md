# 单请求工具与依赖示例

`src/api.ts` 声明三个接口，`src/flow.ts` 演示返回 ID 如何被后续请求使用。编译器保留这个关系，不生成 `onboard` 工作流工具。

在 `compiler/` 目录下运行：

```bash
python -m fcompiler.cli extract-interfaces --source examples/interface-graph --out runs/interface-demo
```

运行本地 MCP/HTTP 验证（需要已安装 Chrome，可通过 `FCOMPILER_CHROME_BIN` 指定）：

```bash
python -m unittest tests.test_interface_compiler.InterfaceCompilerTest.test_stdio_tools_execute_one_request_each_and_chain_observed_ids -v
```

测试不调用模型，不需要 API Key。
