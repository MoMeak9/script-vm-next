---
doc-kind: method
authority: supporting
---

# ADR · 统一语义 Lowering 与渐进式编译

2026-12-13 采纳 [#68](https://github.com/MoMeak9/script-vm-next/issues/68) 的修订方案。本文记录实现决策，已验证范围以[兼容矩阵](compatibility.md)为准。

## 决策

选中保护的静态业务逻辑必须编入 VM 字节码。编译器可以用多种方式表达同一语义，但每种方式都要保留求值顺序、求值次数、接收者、结果和异常。遇到已识别且无法保真的输入，编译器应在丢失上下文前报错。禁止遇错后重试另一条编译路径、静默缩小保护范围，或把原始业务体交给宿主执行。

宿主负责内建对象、原生模块链接和通用运行时操作。通用 helper 可以调用宿主能力，也可以通过闭包桥接回 VM。私有绑定和捕获的 intrinsic 防止用户同名变量替换实现依赖。用户自行创建的动态代码、显式 external 和由宿主加载的未选中模块仍受宿主控制。文件 API 保留的动态导入不会自动保护目标文件，需要保护的分块应纳入逐模块编译。这里不提供沙箱保证。

公共 API 不新增 `syntax` 选项。`runtime: 'auto' | 'full'` 只控制[解释器装配](runtime-assembly.md)。`target` 校验部署环境，`environment` 报告需求。两者均不触发语法降级重试。

## 各阶段的责任

| 阶段 | 检查或保留的语义 | 实现入口 |
| --- | --- | --- |
| 解析和验证 | 保留原始模块、作用域和节点位置。在改写前识别直接 `eval`、资源声明和目标不兼容的正则表达式 | [parseBundleInput](../src/compiler/bundler.ts)、[compileProgram](../src/compiler/core-pipeline.ts) |
| AST 规范化 | 处理可等价展开的语法，维护临时绑定卫生、源码位置和可选链边界 | [normalizeAst](../src/compiler/frontend.ts) |
| 生成 IR | 确定何时读取引用、何时调用或写回，控制分支和求值次数 | [lowerToIR](../src/compiler/lowering.ts) |
| 运行时 | 用捕获的内建操作完成属性访问、调用和构造，执行 VM 回调 | [解释器](../src/compiler/runtime-gen.ts)、[内建操作](runtime-intrinsics.md) |
| 校验和装配 | 检查字节码操作数、跳转和能力依赖，覆盖嵌套函数及共享解释器。复用目标、源码映射和元数据校验 | [能力分析](../src/compiler/runtime-requirements.ts)、[部署检查](../src/compiler/target.ts)、[消费验收](acceptance.md) |

这些职责可以共享已有遍历。兼容矩阵链接测试和诊断，编译器无需读取单独的能力决策表。

## 从 `order?.total ?? 0` 跟踪一次求值

1. [前端](../src/compiler/frontend.ts) 的 `desugarOptionalChain` 把 `order` 求值一次并保存在临时绑定中。`isNullish` 严格比较 `null` 与 `void 0`。命中时跳过属性访问，否则读取一次 `total`。getter 抛错会中止表达式。
2. [Lowering](../src/compiler/lowering.ts) 的 `compileShortCircuit` 保留左操作数的计算结果，发出已有的 `jump_if_not_nullish`。仅空值执行右侧分支。`false`、空字符串、零和浏览器的 `document.all` 都保留原值。
3. `&&`、`||`、`??` 及其逻辑赋值共用该分支生成逻辑。赋值先读取绑定，或保留对象与计算键的寄存器。只有进入右侧分支才计算右值并写回。若右侧抛错，写回不会发生。
4. 可选调用沿用 `callReference` 和 `applyCall`，在读取函数时保存接收者，避免访问用户的 `.call` 和 `.apply`。`(order?.f)(arg())` 在短路后仍求值实参并尝试调用，`order?.f(arg())` 会跳过实参。`delete order?.total` 在短路时返回 `true`，否则删除最终引用，避免触发末端 getter。

[前端差分测试](../src/__tests__/frontend-p0.test.ts) 复用 #61 和 #62 的嵌套、括号、删除、遮蔽绑定、计算键和接收者用例。混合表达式还通过源代码、文件、模块及 Babel 入口检查执行结果和源码映射。[类构造复核](class-lexical-semantics.md#proxy-construction) 展示了复用已有构造路径的另一种情况。

## 诊断和反例

诊断保留原始文件与从 1 开始的行列。语法错误使用 `SYNTAX_ERROR / parse`。合法但未支持的 `using`、`await using` 使用 `UNSUPPORTED_FEATURE / normalize`，直接 `eval` 使用 `UNSUPPORTED_FEATURE / validate`。部署要求不满足时沿用 [#70 的目标检查](compatibility.md#deployment-target)，在 `validate` 或 `pack` 报告不兼容特性和目标版本。解析器意外抛出的非语法故障保留 `cause`，使用 `COMPILATION_ERROR / parse`。运行时才出现的 Proxy 组合不能承诺静态拒绝。

本轮在 [#59](https://github.com/MoMeak9/script-vm-next/issues/59) 的 #68 范围内记录以下基线反例。

- **宿主对象**。`document.all.x ??= 1` 和 `delete document.all?.x` 在 Chromium 原生执行成功，基线两种 VM 装配均抛出 `TypeError`。属性写入、删除和非严格函数的接收者转换曾使用宽松空值比较。[浏览器回归](../demo/e2e/nullish.spec.ts) 覆盖三处严格比较。
- **模块诊断**。`compileModule('export function f(){\n  eval("x")\n}')` 曾定位到生成代码第 12 行，正确位置是原文件第 2 行第 3 列。`compileModule('export const x = ;')` 曾报打包错误。现在单模块和被打包的 ESM、CJS 依赖均在原始 AST 上检查。

## 取舍与迁移

放弃“直编优先 + 可选仅直编”的方案。公开语法路径会让调用方承担实现选择，还会引入额外的兼容组合。一次性重写或另建平行 IR 会重复现有寄存器、控制流和校验机制。把业务源码作为失败兜底则破坏保护契约。

后续先固定可复现的差分用例和环境，再复用正确的公共机制。出现真实重复时提取最小公共操作。现有 IR 无法保真或有实测收益时，才考虑新指令，并同步验证装配依赖、产物大小和性能。只有存在两种真实实现时才考虑内部差分开关。本决策不承诺完整 ECMAScript、所有宿主 API 的静态识别或永久稳定的字节码 ABI，也不要求重写所有绑定、迭代器和模块逻辑。

## 复核记录

基线为 `aa2153bac78101769148db60a5ef3a569aba509e`。实现与回归固定在 `cd5ead1bc311bbac17f7d55c1024606861be8e9e`，使用 Node 22.22.3、V8 12.4.254.21-node.56、pnpm 10.34.6。后续文档提交不改变编译器。

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm test:unit:runtimes --maxWorkers=3 --minWorkers=1
pnpm test:e2e
pnpm test:package
pnpm test:plugins
pnpm test:test262
pnpm test:test262:modules
pnpm test:acceptance -- --browsers=chromium,firefox,webkit --require-gates
```

- 类型检查和 lint 通过。auto 和 full 各通过 44 个文件、1,122 项测试。Chromium 端到端测试通过 30 项，另用 Firefox、WebKit 复跑了 `nullish.spec.ts`。
- 安装包测试通过。订单样本在两种装配下各通过 5 个计价用例、4 个拒绝用例和 CLI 执行。Vite、Rollup、webpack、Rspack、esbuild 均通过入口和逐模块构建验证。
- 用 `compile('examples/acceptance-app/src/main.mjs', null, { format: 'esm', runtime, sourcemap: runtime === 'auto' })` 对比两个提交。两种装配的 `artifact.bytecode` 均保留相同的 5,378 个数值。按 `Buffer.byteLength(output.code)` 计，auto 从 94,049 增至 94,102 字节，full 从 134,463 增至 134,618 字节。该比较不含写文件时追加的 source map 链接。
- 固定 Test262 修订 `7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd`。执行器自测 32 项通过。脚本及异步脚本每种装配通过 28,839 次，共 57,678 次。289 个模块用例共通过 2,021 次求值，其中原生 289 次、打包 578 次、混合 578 次、逐模块图 576 次。两份报告均无过滤、失败、跳过或超时。
- 综合验收使用全新 npm 缓存安装发布包，核对上述两份报告后通过全部 12 项预算。文件 API 两种装配的字节码一致，未检出样本业务源码透传。共享解释器只有一份，覆盖 7 个模块。三种浏览器及 Chromium 上的 Vite HMR 均通过。文件编译中位数 125.437 ms，VM 冷启动中位数 48.223 ms，热执行中位数每次 0.052 ms。文件产物 94,173 字节，gzip 后 15,679 字节。这些时间只描述本次运行。
