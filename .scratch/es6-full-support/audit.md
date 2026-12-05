# ES2015 覆盖审计（2026-12-05）

本页是 `feat/es6-full-support` 规划的证据页：每个 `## F*` 小节对应 dp-driven 状态图中的一个 finding。
它记录的是**审计时刻**的观测，修复落地后以 `docs/compatibility.md` / `docs/test262.md` 为准。

## F0 探测方法与总量 {#f0}

- 编译器基线：`main@2f56d4f`（分支 `feat/es6-full-support` 切出点），`pnpm build` 产物，`runtime: 'auto'`。
- 语料：tc39/test262 `7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd`（与 `vendor/test262/manifest.json` 同一钉住版本），
  稀疏检出 `test/language` + `harness`，共 24,009 个文件。
- 选择规则（`probe/es2015-audit.mjs`）：
  - 只保留 `features` 全部属于 ES2015 及更早版本的用例（无 `features` 的 ES5 用例保留）；
  - 排除 `flags: module|async|CanBlock*`、`module-code/`、`import/`、`export/` 目录，以及引用 `$262` 的用例；
  - 复用仓库 `scripts/test262/{metadata,pool,execute}.mjs`，判定规则与提交的基线完全一致（native 先作为 oracle，再跑 VM）。
- 结果：**21,563 个执行变体**，20,496 通过，1,067 失败（0 skip，0 timeout 计入失败）。
  - 214 个失败发生在 **native oracle** 侧（Node 自身与 test262 期望不一致，主要是 `eval-code/direct` 和
    `compound-assignment` 的 `with` 用例），不是编译器缺陷，但这些用例不能进入门禁基线。
  - **853 个 VM 失败 / 611 个文件**，按依赖分类：

| 分类 | 变体 | 文件 | 说明 |
| --- | ---: | ---: | --- |
| core（不依赖 eval/with） | 403 | 217 | 真实可修缺陷，见 F1–F7 |
| direct/indirect `eval` | 246 | 192 | 见 F8 |
| `with` | 198 | 198 | 见 F8，当前 lowering 直接 `Unsupported statement type: WithStatement` |
| `Function` 构造器 | 6 | 4 | 依赖宿主动态求值访问 VM 环境 |

- 排除 native oracle 失败后的 VM 通过率：**96.00%**。现有提交基线只覆盖其中 219 个文件 / 428 变体。
- 逐文件失败明细：`probe/audit-failures.json`（按 `core / eval / with / Function-ctor` 分组）。

## F1 catch 参数解构完全失效 {#f1}

`try { throw {x:1} } catch ({x}) { x }` → VM 抛 `ReferenceError: x is not defined`；数组模式同样失败。
`statements/try/dstr/*` 约 150 个变体（`ary-*`、`obj-*`、`*-init-*`、`*-iter-close`、`fn-name-*`）全部由此产生。
这是 ES2015 常用语法的完全失效，不是边角语义。根因在 frontend 对 `CatchClause.param` 为 Pattern 的处理
（参数没有绑定进 catch 作用域，解构没有执行或执行在错误作用域）。

## F2 for 语句 init 中的解构声明（elision / 迭代器协议路径） {#f2}

简单的 `for (const [a, b] = [1, 2]; ;)` 正确；带 elision、空模式、迭代器步进错误或关闭的变体在运行时崩溃：
`TypeError: Cannot read properties of null (reading 'states' | 'slotKinds')`（44 变体），
另有 `*-init-null/undefined` 抛 `ReferenceError` 而非 `TypeError`（8 变体）、`*-step-err` 错误类型不对（4 变体）。
崩溃信息指向 runtime 帧/作用域元数据为 null：for-init 的 per-iteration 词法环境与解构临时绑定交互出错。

## F3 for-in / for-of 头部 TDZ 与作用域 {#f3}

`for (let x of [x])` 简单场景正确，但 `head-{let,const}-bound-names-fordecl-tdz`、`scope-head-lex-*`、
`scope-body-lex-open` 等 20+ 变体失败：头部表达式求值时应处在只含新绑定（未初始化）的 TDZ 环境，
闭包捕获的是该环境而非外层；`for-in/head-lhs-let.js` 触发栈溢出。

## F4 一元 `~` 运算符无法编译 {#f4}

`src/runtime/opcodes.ts` 的 `UNARY_OPS` 缺少 `'~'`，`emit.ts` 产出 `undefined` 操作数，
artifact 校验报 `Invalid program artifact: UNARY unary at N must be an integer >= 0`。
任何使用 `~` 的程序都编译失败（`bitwise-not` 26 变体、`delete/non-reference-return-true`、`punctuators/S7.7_A1`）。
这是 ES1 运算符，优先级最高、修复最小。

## F5 其他编译器/运行时正确性缺陷 {#f5}

| 现象 | 用例 | 变体 |
| --- | --- | ---: |
| 生成器 `prototype` 非对象时未回退到 `%GeneratorPrototype%` | `{statements,expressions}/generators/default-proto.js` | 4 |
| 参数名为 `arguments` 时编译崩溃 `Duplicate declaration "_arguments"` / `typeof arguments` 错误 | `*/arguments-with-arguments-{fn,lex}.js`（function / generators） | 8 |
| 数组字面量在 `Array.prototype` 有 setter 时调用 setter（应 CreateDataProperty），最小复现栈溢出 | `expressions/array/11.1.4_{4-5,5-6}-1.js` | 4 |
| 栈溢出 | `arguments-object/10.6-11-b-1.js` | 2 |
| catch 块/参数词法作用域内闭包 `Function.prototype.apply was called on undefined` | `statements/try/scope-catch-*-lex-open.js`、`types/object/S8.6.2_A5_T3.js` | 6 |
| 绑定模式默认值的 NamedEvaluation（`fn-name-*`） | `statements/try/dstr/*fn-name*`、`expressions/assignment/fn-name-lhs-cover.js`、既有 `pendingSemanticFixes` | 22+ |
| arguments 对象 `delete`/不可变性/`DontDelete` | `arguments-object/*`、`statements/function/S13_A11_T1.js` | 3 |

## F6 早期错误（Early Errors）缺失 {#f6}

- **RegExp 字面量模式校验**：Babel 不校验正则模式，58 个 parse-negative 变体（`invalid-braced-quantifier-*`、
  `early-err-pattern`、`invalid-optional-lookbehind` 等）编译成功。另有 1 个正则用例执行超时。
- `labeled-continue`（`continue` 指向非迭代标签）等少量语句级早期错误。
- `compileSource` 遇到 `import`/`export` 报 `UNSUPPORTED_FEATURE`，而脚本目标下应是 `SYNTAX_ERROR`（parse 阶段 SyntaxError）。
- 另有 71 个「期望 SyntaxError 却未抛」的运行时失败，全部经由 `eval` 构造源码，归 F8。

## F7 脚本全局环境语义 {#f7}

产物把用户程序包进 IIFE/VM 环境，顶层 `var`/函数声明不成为全局对象属性：
`global-code/decl-var.js`（`brandNew` 不是 own property）、`S10.4.1_A1_T1`、`statements/variable/S12.2_A9/A11`，
以及依赖「不可配置全局绑定」的 `delete` 语义（`delete x === false`）：`expressions/delete/*`、`types/reference/*`、
`statements/function/S13_A12_*`；`global-code/decl-lex-restricted-global.js`（`let undefined` 应抛 SyntaxError）。
约 25 变体。是否在 IIFE 产物中模拟 GlobalDeclarationInstantiation 是设计决策（影响 ESM/CJS 产物与隔离性）。

## F8 直接 eval / with / Function 构造器 {#f8}

450 个变体（246 eval、198 with、6 Function）。`docs/compatibility.md` 已把 direct `eval` 列为 Known gap、`with` 列为 Rejected。
二者都需要「宿主求值代码访问 VM 词法槽」或「对象环境记录」——前者与「不 `eval` 原始源码」的产品定位直接冲突。
**需要 Human 裁定**：(a) 声明为范围外并给出编译期诊断；(b) 实现 `with`（对象环境记录，VM 内可做）但 eval 仍范围外；
(c) 两者都实现（eval 需要在运行时内嵌编译器）。裁定前 F8 下游 ticket 保持阻塞。

**裁定（2026-12-05，Human）**：选 (b)。`with` 纳入范围，在 VM 内实现对象环境记录；
direct `eval`、`Function` 构造器、尾调用优化声明为范围外，编译期给出明确诊断（strict 下的 `with` 仍是 SyntaxError）。
依赖 `eval`/`Function` 的 test262 用例不进入门禁基线，作为范围外项在 `docs/test262.md` 中列出。
另外 214 个 native oracle 失败集中在这里，说明即便实现，基线也需要「规范 oracle」而非 Node oracle。

## F9 本次探测未覆盖的表面 {#f9}

- **模块**：`module-code/`、`import/`、`export/` 共 731 文件被排除；现有 runner 只走 `compileSource` 脚本 API，需要基于文件 API 的模块 harness。
- **`full` runtime**：探测只跑了 `auto`；提交基线要求两种 runtime 都通过。
- **VM 自有的内建表面**：生成器对象由运行时用宿主 `function*` 包装，`arguments` 用 Proxy 模拟，
  `Function.prototype.toString`、函数 `length`/`name` 描述符等由 VM 产生——`test/built-ins/{GeneratorPrototype,GeneratorFunction,Function}`
  中与 VM 函数相关的用例未覆盖。其余 `Map/Set/Promise/Proxy/Reflect/TypedArray` 由宿主提供，不属于编译器范围（见 G0）。
- **尾调用优化**（`tail-call-optimization`，34 文件）：ES2015 规范要求，但主流引擎（V8）都不实现，需要裁定是否范围外。
- **`$262` 宿主钩子**（13 文件）和 cross-realm 用例。
- **CI 成本**：本机 9 worker 跑 21,563 变体（单 runtime）用时 82s；CI 为 2 worker × 2 runtime × 3 Node 版本，
  全量纳入需要估算时长并考虑分片。

## G0 守则：内建库由宿主提供 {#g0}

`docs/compatibility.md`：`Map`、`Set`、`Promise`、`Symbol` 等标准库对象由执行宿主提供，编译器不做 polyfill。
「ES6 全面支持」指**语言语法与语义**在 VM 中与规范一致，不包括为旧宿主补齐内建库。

## G1 守则：基线零失败零跳过，不改上游期望 {#g1}

`docs/test262.md`：提交的基线没有允许的失败或跳过；不得把失败断言改成 skip，也不得修改上游用例。
扩大基线时，未修复的用例进入 `selection.pendingSemanticFixes` 并在文档中逐条列出，修复落地的同一评审中移出。
