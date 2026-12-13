---
doc-kind: reference
authority: supporting
---

# 编译期按需组装运行时

**简体中文** · [English](runtime-assembly.md) · [在线体验](https://script-vm-next.vercel.app/)

默认情况下，每个程序携带一份解释器。`runtime: 'auto'` 会分析所有编译过的函数，仅打包需要的指令、执行循环和辅助函数。一个只调用 `console.log` 的脚本无需包含类和生成器的实现。使用者照常编写 JavaScript，编译器会自动完成分析和组装，不需要额外的 Babel 配置。

## 选择模式

```ts
import { compileSource } from '@momeak/script-vm-next/core'
import { compile, transform } from '@momeak/script-vm-next'

const output = compileSource('console.log("hello")')
const full = compileSource('console.log("hello")', { runtime: 'full' })

compile('./entry.js', './entry.vm.js', { runtime: 'auto' })
transform('./entry.js', { runtime: 'full' })

console.log(output.artifact.runtimeRequirements)
console.log(output.code.length, full.code.length)
```

```sh
script-vm-next entry.js --runtime auto
script-vm-next transform entry.js --runtime full --output entry.full.vm.js
```

| 模式 | 用途 |
| --- | --- |
| `auto`（默认） | 根据编译产物保留必需能力，减少输出体积 |
| `full` | 保留完整解释器，用于定位故障和对照验证 |

两种模式共用相同的字节码、函数元数据和常量池。非法选项返回 `INVALID_OPTION`。IIFE、CommonJS 和 ESM 都可以选择模式，源码 API 仍只接收独立脚本。

[部署目标](../README.zh-CN.md#部署目标) `target` 默认为 `es2022`，会检查最终解释器的语法要求。`auto` 根据实际保留的能力判断。例如异步函数至少要求 ES2017，异步生成器要求 ES2018。`full` 最低要求 ES2018。目标版本过低时，打包阶段会报 `UNSUPPORTED_FEATURE` 并指出相关语法。

## 在模块之间共享解释器

[逐模块插件](../README.zh-CN.md#逐模块模式)默认通过一个虚拟模块共享 `full` 解释器。打包器可能在所有受保护模块编译前就请求运行时。若希望各模块自行内嵌 `auto` 或 `full`，设置 `sharedRuntime: false`。

已知整批模块时，可在 `compileModule()` 中指定 `sharedRuntime: 'import'`，让 `runtimeImport` 指向 `createSharedRuntime()` 生成的模块。默认使用 `full`。选择 `auto` 时，收集全部引用模块的 `artifact.runtimeRequirements`，需求并集变化后重新生成共享文件。使用和模块一致的 `target`，共享解释器会单独检查语法。缺少能力时，相应模块会在执行主体前报错。

[共享运行时测试](../src/__tests__/shared-runtime.test.ts)覆盖算术模块和异步生成器共用解释器、状态隔离及需求缺失。

## 如何选择依赖

1. 按指令边界解析所有已编译函数，包括尚未调用的函数，记录操作码、一元和二元操作符、内部引用和执行方式。
2. 读取函数元数据。例如，词法 `arguments` 可能通过槽位访问，生成器初始化参数时可能需要同步执行器。
3. 在运行时语法树中保留指令与运算分支，选出执行循环，递归解析所需的辅助函数。其他功能还在使用的共享依赖会保留。
4. 将选定的运行时、原有字节码和指定格式的包装代码一起输出。仅在编译后的代码引用旧动态导入桥接逻辑时才生成它。

分析包含打包进来的静态依赖，不执行输入，也不会根据某次运行路径删除回调或导出。可以检查 `artifact.runtimeRequirements`。打包时会重新分析字节码，避免依赖过期清单。清单仅描述解释器需求，无法检测宿主实际能力。

## 使用边界和验证

优化针对生成的程序，已安装的编译器和浏览器编译器包保留完整能力。共享栈帧、异常处理等逻辑仍可能存在。切换到 `full` 无法补齐不支持的语法。宿主需要提供内建对象，运行时不提供 polyfill 或安全沙箱。源码 API 拒绝动态 `import()`，文件 API 的加载限制见[兼容性指南](compatibility.zh-CN.md)。

回归测试在两种模式下执行回调、生成器、异步函数、类、私有辅助逻辑和模块。体积测试检查原始与压缩输出，结构测试验证简单脚本没有携带多余执行循环和辅助函数。两种模式还会分别运行单元测试和[固定范围的 Test262](test262.md)。
