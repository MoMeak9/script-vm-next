# Documentation / 文档导航

[English README](../README.md) · [中文 README](../README.zh-CN.md) · [English playground](https://script-vm-next.vercel.app/en/) · [中文演示页](https://script-vm-next.vercel.app/)

Choose a document by topic and language below. The README, playground, runtime assembly and plugin guides are available in English and Simplified Chinese. The Chinese compatibility guide summarizes the full English matrix. Other references and tutorials are labeled by language.

请按主题和语言选择文档。项目 README、演示页、运行时及插件指南提供中英文版。中文兼容性指南汇总英文矩阵的主要结论。其余专题文档和教程按实际语言标注。

This page is also the documentation map. A primary page (the one page that owns a question) carries its `authority-id`; a supporting page declares typed `relations` (`supports`, `derived-from`, `supersedes`) to the page it supports. Each page's front matter records its `doc-kind` and `authority`. Add a new page here in the same change that creates it.

本页同时是文档地图：primary 页面（独占回答一个问题的页面）标注 `authority-id`，supporting 页面用类型化的 `relations` 指向它所补充的页面；各页面的 front matter 记录 `doc-kind` 与 `authority`。新增文档时请在同一次变更中登记到这里。

The playground runs on Vercel and GitHub Pages. The project uses Apache-2.0; npm publication still requires publishing access and release validation. For supported language features, compatibility handling is part of the compiler and runtime; consumers do not need to configure Babel or rewrite their JavaScript. The compatibility matrix records the remaining limits.

演示页已部署到 Vercel 和 GitHub Pages。项目已采用 Apache-2.0；npm 发布仍需配置发布权限并完成发布验收。已支持语言功能的兼容处理由编译器和运行时承担，使用方无需配置 Babel 或改写 JavaScript；剩余边界见兼容性矩阵。

## Using and maintaining the package / 使用与维护

- [Project README](../README.md) — English — Installation, APIs, CLI, validation / 安装、API、CLI、验证\
  `authority-id: reference.project-readme`
- [项目 README](../README.zh-CN.md) — 简体中文 — 安装、API、CLI、验证 / Installation, APIs, CLI, validation\
  `relations: derived-from: reference.project-readme;`
- [JavaScript compatibility / JavaScript 兼容性](compatibility.md) — English — Verified cases and remaining semantic boundaries / 已验证场景与剩余语义边界\
  `authority-id: reference.compatibility`
- [JavaScript 兼容性指南](compatibility.zh-CN.md) — 简体中文\
  `relations: derived-from: reference.compatibility;`
- [统一语义 Lowering 决策 / Semantic lowering ADR](semantic-lowering.md) — 简体中文 — 编译职责、宿主边界、诊断与迁移准则 / Compiler responsibilities, host boundary, diagnostics and migration criteria\
  `relations: supports: reference.compatibility;`
- [ES2015 boundary audit / ES2015 边界审计](es2015-boundaries.md) — English — Dynamic source, tail calls, script globals, reflection and built-in decisions / 动态源码、尾调用、脚本全局环境、反射与内建库的决策记录\
  `relations: supports: reference.compatibility;`
- [Class evaluation compatibility / 类求值兼容性](class-lexical-semantics.md) — English — Class lexical scope, heritage and `super()` resolution / 类词法作用域、继承表达式与 `super()` 解析\
  `relations: supports: reference.compatibility;`
- [Enhanced object literal compatibility / 增强对象字面量兼容性](es2015-object-semantics.md) — English — Object literal normalization / 对象字面量规范化\
  `relations: supports: reference.compatibility;`
- [Function environments and arguments / 函数环境与 arguments](function-environments.md) — English — Named function-expression bindings and `arguments` / 具名函数表达式绑定与 `arguments`\
  `relations: supports: reference.compatibility;`
- [Runtime property mutations and generator completions / 属性变更与生成器完成值](runtime-completions.md) — English — Property operations and generator completion semantics / 属性操作与生成器完成语义\
  `relations: supports: reference.compatibility;`
- [Stable intrinsics / 稳定内建操作](runtime-intrinsics.md) — English — Host operations captured before user code runs / 用户代码运行前捕获的宿主操作\
  `relations: supports: reference.compatibility;`
- [Static ES module linking / 静态 ES 模块链接](static-module-linking.md) — English — Bundling static package imports and re-exports / 静态包导入与再导出的打包\
  `relations: supports: reference.compatibility;`
- [Runtime assembly / 运行时按需组装](runtime-assembly.md) — English — Compile-time interpreter selection, modes and limits / 编译期解释器裁剪、模式与边界\
  `authority-id: reference.runtime-assembly`
- [运行时按需组装](runtime-assembly.zh-CN.md) — 简体中文\
  `relations: derived-from: reference.runtime-assembly;`
- [Release metadata and AI usage declarations / 发布元数据和 AI 使用声明](ai-usage-notice.md) — English — Metadata, source maps, licenses and file measurements / 元数据裁减、源码映射、许可证与发布文件实测\
  `authority-id: reference.ai-usage-notice`
- [Test262 baseline / Test262 基线](test262.md) — English — Pinned upstream tests, runner, scope and known exclusions / 固定上游版本、执行器、范围与已知排除项\
  `authority-id: testing.test262`
- [Production acceptance / 生产验收](acceptance.md) — English — Packed tarball, entry points, deployment behaviors, browsers and regression budgets / 安装包入口、部署行为、浏览器与回归预算\
  `authority-id: testing.acceptance`
- [Browser playground / 浏览器演示页](playground.md) — English — Usage, execution isolation, Pages deployment / 使用、执行隔离、Pages 部署\
  `authority-id: reference.playground`
- [浏览器演示页](playground.zh-CN.md) — 简体中文\
  `relations: derived-from: reference.playground;`
- [Release guide / 发布指南](releasing.md) — English — Package validation, license and npm publishing setup / 安装包验收、许可证与 npm 发布配置\
  `authority-id: method.releasing`
- [集成与外部反馈 / Integrations and feedback](integrations.md) — 简体中文 — 可复现案例、证据范围、Beta 反馈与案例收录规则\
  `authority-id: reference.integrations`
- [构建工具插件集成 / Build-tool plugin integration](build-tool-plugins.md) — 简体中文 — 五个打包器的入口与逐模块模式、Vite 热更新、Babel 7 插件及各阶段验收方法\
  `authority-id: method.build-tool-plugins`
- [Build tool integration](build-tool-plugins.en.md) — English\
  `relations: derived-from: method.build-tool-plugins;`

## Architecture tutorials / 架构教程

All documents in this section are in **Simplified Chinese**. Examples illustrate the teaching model; use the compatibility matrix for the package's current supported behavior.

本节文档均为**简体中文**。示例用于讲解教学模型；实际包的当前支持范围以兼容性矩阵为准。

- [00 · 教程导读 / Tutorial guide](00-tutorial-guide.md)\
  `authority-id: method.architecture-tutorial`
- [01 · 架构概览 / Architecture overview](01-architecture-overview.md)\
  `relations: supports: method.architecture-tutorial;`
- [02 · 指令集设计 / Instruction-set design](02-instruction-set-design.md)\
  `relations: supports: method.architecture-tutorial, derived-from: 01-architecture-overview.md;`
- [03 · AST 到 IR 编译 / AST-to-IR compilation](03-compiler-ast-to-ir.md)\
  `relations: supports: method.architecture-tutorial, derived-from: 02-instruction-set-design.md;`
- [04 · 字节码发射与运行时 / Bytecode emission and runtime](04-emit-and-runtime.md)\
  `relations: supports: method.architecture-tutorial, derived-from: 03-compiler-ast-to-ir.md;`
- [05 · ES5 核心功能 / ES5 core features](05-es5-core-features.md)\
  `relations: supports: method.architecture-tutorial, derived-from: 04-emit-and-runtime.md;`
- [06 · 测试与调试 / Testing and debugging](06-testing-and-debugging.md)\
  `relations: supports: method.architecture-tutorial, derived-from: 05-es5-core-features.md;`

Runnable examples for chapters 01–06 / 配合 01–06 章的可运行示例：[examples/](examples/)。

## Build a VM from zero / 从零构建 VM

This separate, twelve-part tutorial is also in **Simplified Chinese**. Start with its reading guide, the first entry below.

这套独立的十二篇教程同样为**简体中文**，建议先阅读下方第一项系列说明。

- [系列说明 / Reading guide](from-zero-jsvm/README.md)\
  `authority-id: method.from-zero-jsvm`
- [01 · 第一台最小 VM / Your first VM](from-zero-jsvm/01-build-first-jsvm.md)\
  `relations: supports: method.from-zero-jsvm;`
- [02 · 字节码、指令与常量池 / Bytecode, opcodes, and constants](from-zero-jsvm/02-bytecode-opcode-constant-pool.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/01-build-first-jsvm.md;`
- [03 · 从栈式到寄存器式 VM / From stack to register VM](from-zero-jsvm/03-stack-to-register-vm.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/02-bytecode-opcode-constant-pool.md;`
- [04 · 变量、环境与暂时性死区 / Variables, environments, and TDZ](from-zero-jsvm/04-variables-environment-tdz.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/03-stack-to-register-vm.md;`
- [05 · AST 到 IR 编译器 / AST-to-IR compiler](from-zero-jsvm/05-ast-to-ir-compiler.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/04-variables-environment-tdz.md;`
- [06 · IR 到字节码 / IR-to-bytecode emission](from-zero-jsvm/06-ir-to-bytecode-emit.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/05-ast-to-ir-compiler.md;`
- [07 · 控制流与跳转 / Control flow and jumps](from-zero-jsvm/07-control-flow-jump.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/06-ir-to-bytecode-emit.md;`
- [08 · 函数、调用帧与返回 / Functions, call frames, and returns](from-zero-jsvm/08-functions-call-frame-return.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/07-control-flow-jump.md;`
- [09 · 闭包与作用域链 / Closures and scope chains](from-zero-jsvm/09-closures-scope-chain.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/08-functions-call-frame-return.md;`
- [10 · 对象、数组与属性 / Objects, arrays, and properties](from-zero-jsvm/10-objects-arrays-properties.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/09-closures-scope-chain.md;`
- [11 · 打包、模块、CLI 与调试 / Packaging, modules, CLI, and debugging](from-zero-jsvm/11-pack-modules-cli-debug.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/10-objects-arrays-properties.md;`
- [12 · 完整最小 JSVM 复盘 / Complete mini-JSVM review](from-zero-jsvm/12-complete-mini-jsvm-review.md)\
  `relations: supports: method.from-zero-jsvm, derived-from: from-zero-jsvm/11-pack-modules-cli-debug.md;`
