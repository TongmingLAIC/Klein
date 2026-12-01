# 第三方来源与许可证

本仓库自身的代码（Compiler、Adaptation、Runtime 以及 `plugins/` 下的两个插件）以 [Apache License 2.0](LICENSE) 发布，版权归北京通明湖信息技术应用创新中心所有，见 [NOTICE](NOTICE)。

`examples/*/source/` 下的是随仓库分发的第三方源码**快照**，只用于源码分析。它们与本仓库其余部分是相互独立的作品，不属于本仓库许可证的授权范围，各自沿用上游许可证，版权与许可声明原样保留。

| 快照 | 上游版本与提交 | 许可证 | 版权声明 |
| --- | --- | --- | --- |
| `examples/docmost/source/` | Docmost 0.97.0，`6d117f8c52e54e810d5931f153eb2d31c904efb3` | GNU Affero General Public License v3，全文见 [source/LICENSE](examples/docmost/source/LICENSE) | Docmost, Inc. |
| `examples/gitea/source/` | Gitea 1.24.6，`08c6ea6728ee35a16f9a39588e725044b7f389cd` | MIT，全文见 [source/LICENSE](examples/gitea/source/LICENSE)；源码文件中的其他原始版权说明保持不变，包含的第三方代码遵循其文件头授权 | The Gitea Authors / The Gogs Authors |
| `examples/plane/source/` | Plane CE 1.4.3，`37a15d99231042b3ff5a4401fed479fdbec9effe` | AGPL-3.0-only，全文与版权说明见 [source/LICENSE.txt](examples/plane/source/LICENSE.txt) 和 [source/COPYRIGHT.txt](examples/plane/source/COPYRIGHT.txt) | Plane Software, Inc. and contributors |

- 各快照的范围与规范化哈希记录在对应示例的 `source-manifest.json`。快照未修改上游业务逻辑，不包含完整应用或企业版；Docmost 的 `src/ee` 不在本仓库分发，它使用不同的许可证，不应因社区版许可证而重新发布。
- `compiler/tests/fixtures/runtime-contract/` 是 Docmost 社区版表单的缩减片段（AGPL v3），只用于静态分析器测试。
- 再分发这些快照时，须遵守对应许可证的全部条件，包括 AGPL 的源码提供义务。

npm 依赖通过根目录、`compiler/analyzer/` 与 `plugins/openclaw/klein/` 下的 lockfile 安装，遵循各依赖包自身许可证；本仓库不把 node_modules 或第三方浏览器二进制纳入 Git。Docmost、PostgreSQL、Redis 镜像也不存入 Git，Compose 明确列出版本。
