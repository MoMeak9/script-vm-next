---
doc-kind: reference
authority: primary
authority-id: reference.integrations
---

# 集成案例与 Beta 外部反馈

本页区分仓库内验证与外部采用证据。当前尚未收录经核实的外部项目集成、用户评价或生产运行数据；不能据此宣称已有生产用户、完整 JavaScript 兼容性或生产稳定性。

## 已有可复现案例

| 场景 | 可检查的实现与验证 | 证据范围 |
| --- | --- | --- |
| Node.js 订单计价模块接入 | [独立消费者案例](../examples/order-pricing/README.md)：安装 tarball，编译 ESM，CLI 打包本地模块，对比原生执行及固定预期 | 仓库维护的业务场景参考，覆盖 auto/full；不是外部生产案例 |
| 浏览器本地编译与运行 | [Playground](playground.md)、[应用源码](../demo/src/)、[浏览器测试](../demo/e2e/) | 项目自身集成 `core` API 的实际应用；覆盖交互、诊断、停止与部分隔离边界 |
| 保护磁盘入口 | [五个打包器的配置和断言](../scripts/plugin-hosts/run.mjs)、[Vite 构建回归](../src/__tests__/vite-plugin.test.ts) | Vite、Rollup、webpack、Rspack 和 esbuild 从 tarball 安装后构建同一计价案例，对比导出与副作用，验证外部依赖单例和产物搬迁。Vite 和 esbuild 另测 watch 重建 |
| 逐模块虚拟化与热更新 | [五个打包器的验收脚本](../scripts/test-plugins.mjs)、[Vite HMR 测试](../demo/e2e/plugin-hmr.spec.ts) | 同一案例中两个受保护模块共享一份解释器。Vite 开发服务器另测普通父模块接受更新、受保护模块自行接受更新，以及未改模块的复用 |
| Babel 7 转换 | [Babel 插件测试](../src/__tests__/babel-plugin.test.ts)、[插件集成指南](build-tool-plugins.md) | 验证前置转换、执行结果、共享运行时和上游 source map 衔接 |
| npm 包在独立项目中的使用 | [安装包验收脚本](../scripts/test-package.mjs) | tarball 安装、ESM/CJS、类型声明及 CLI 验收；不等同于 npm 已发布 |

## 推进顺序

2026-10-28 的仓库内验证：Node.js 24.19.0，安装 `0.2.0-beta.1` tarball；`auto`/`full` 各通过 5 组计价、4 组异常及 1 次 CLI 本地模块打包执行。该案例已纳入 `pnpm test:package`，后续 CI 会随安装包验收重跑。此记录不是 npm 发布或外部复测证明。

1. 已按维护者选择补齐 Apache-2.0 `LICENSE`、`NOTICE` 与包元数据；保留第三方许可证。发布时检查 tarball 中的授权文件。
2. 按[发布指南](releasing.md)完成验证，以 `beta` dist-tag 发布并核对明确版本、完整性与干净安装；发布前不要将注册表安装写成已可用。
3. 邀请真实项目维护者尝试独立业务模块，先对比原生与 VM 行为，再逐步扩大输入范围。记录失败、限制和性能开销，不只展示成功截图。
4. 取得报告者同意后收录可核实案例，链接公开 issue、复现代码和已测试版本。发布修复后请原报告者复测；未复测时保持“待外部确认”。

## 如何反馈

在 [GitHub Issues](https://github.com/MoMeak9/script-vm-next/issues/new/choose) 选择“Beta 集成反馈”。提供明确包版本与来源（npm/tarball/提交）、Node 或浏览器版本、操作系统、打包工具、API/CLI 入口、输出格式与运行时模式。附可运行的最小脱敏输入、原生预期、VM 实际行为和复现命令。

性能反馈请分别记录编译耗时、产物字节数与执行耗时，并说明输入规模、重复次数及原生基线。单次耗时或不同环境的数字不能直接作为性能结论。请勿上传密钥、真实订单、客户数据或无权公开的源码；可以用保持同一失败行为的合成数据替换。

## 外部案例收录规则

收录时记录：项目公开链接、报告者与公开授权范围、使用场景、确切版本或提交、宿主与工具链、安装及复现命令、通过与失败的检查、已知限制、反馈 issue 和最后复测日期。分别标注“外部报告，未复现”“维护者已复现”“修复后待外部复测”或“外部已复测”。只有经用户明确允许公开的项目名称、描述及评价才可引用，不将试用反馈改写为生产背书。

目前外部案例列表为空；收到可核实证据后再新增记录。
