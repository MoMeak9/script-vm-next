---
doc-kind: method
authority: primary
authority-id: method.build-tool-plugins
---

# 构建工具插件规划 / Build-tool plugin roadmap

本页是**设计与路线图**,跟踪 [issue #48](https://github.com/MoMeak9/script-vm-next/issues/48)。已交付:Phase 1(Vite、Rollup、webpack、esbuild、Rspack 五个宿主的 `mode: 'entry'`,以及文件 API 返回的 `watchFiles`)、Phase 0 全部三项(字符串级模块 API `compileModule()`、source map v3、共享运行时);它们的权威用法与适用范围见[项目 README](../README.md#build-tool-plugins-protected-entries)。、Phase 2(逐模块模式与 Vite dev HMR)以及 Phase 3(Babel 插件)。全部阶段均已交付。

目标:让 `@momeak/script-vm-next` 以插件形式进入主流构建流(Vite、webpack、Rollup、esbuild、Rspack、Babel),在构建期把选定的 JavaScript 模块虚拟化为字节码 + 运行时产物,而不要求使用方手写编译脚本。

## 架构错配:为什么不能直接套一层插件

当前编译器是**整程序虚拟化器**,它自己完成模块职责:

- `src/compiler/bundler.ts` 解析 ESM/CJS、拓扑排序、检测环依赖,并经 `src/compiler/module-resolution.ts` 用 `execFileSync` 拉起 Node 解析器读盘;
- `compile()`(`src/compiler/pipeline.ts`)从磁盘读入口、自行打包整张依赖图、产出一个自包含产物。

而 Vite/webpack/Rollup 插件的工作模型是**逐模块 transform**:宿主负责模块图与解析,插件只处理单个文件的源码字符串。两者职责重叠,直接把现有 `compile()` 塞进插件会出现双重模块图。因此必须先在包内提供与宿主协作的 API,再写插件外壳。

## 两种集成模型

| | 模型 A:整程序作为构建步骤 | 模型 B:逐模块虚拟化并入宿主图 |
| --- | --- | --- |
| 做法 | 插件对指定入口调用现有 `compile()`,产物作为不透明 chunk/asset 交回宿主 | 插件 hook 每个命中模块的 `transform`,只虚拟化模块体,import/export 保留为原生语法交宿主解析 |
| 复用现状 | 几乎零改动 | 需新增字符串级模块 API 并改造 `pack.ts`/`emit.ts` |
| 适用场景 | 保护少数敏感入口、产出一个受保护 bundle | 一批/全部业务模块虚拟化,正常参与 tree-shaking 与 HMR |
| 运行时开销 | 单份运行时 | 每模块一份运行时(`full` 约 80KB,`auto` 裁剪后仍可观)——必须解决共享 |

**模型 B 的现成桥梁**:ESM 格式(`src/compiler/pack.ts`)已支持把 import 标记为 `external` 后发为原生 `import * as __vm_import_N`,并经 `hostExports` 发原生 `export`。即「把一个模块的全部依赖 externalize + 输出 esm」可得到「原生 import 依赖 + 虚拟化模块体 + 原生 export」的单模块产物,天然能嵌进宿主图。模型 B 并非从零,但仍需补齐下述基础设施。

决策(2026-12-06):**先 A 后 B**。模型 A 风险低、改动小,先交付「受保护整程序」场景;模型 B 作为后续能力演进,前置依赖 Phase 0。

- 五个打包器共用 [unplugin](https://github.com/unjs/unplugin) 内核。先跑通 Vite production build,再用同一套 fixture 接入 Rollup、webpack、esbuild、Rspack;Babel 最后做薄封装。
- 首个 PR 交付 `mode: 'entry'` 的 Vite 构建和 watch 回归,单入口使用内嵌运行时。Phase 0 的三项基础设施可并行开发,逐模块模式发布前须完成验证。
- 模型 B 复用 ESM 产物已有的原生 import 与再导出桥接,同时保留宿主的模块标识符、声明顺序和导出绑定语义。

## 必须先补的三个基础设施缺口

列为 P0。模型 B 的发布依赖全部三项;模型 A 的首版(单入口、内嵌运行时)不依赖它们先落地,但五个宿主的入口模式统一 `sourcemap` 前须完成第 1 项。

1. **无 Source Map。** `src/compiler/emit.ts` 与 `src/compiler/pack.ts` 全程不产 map,构建工具调试体验无法保证。需在发射阶段记录指令→源码位置,`pack.ts` 串接出 source map v3。
2. **运行时重复。** `auto` 模式按程序裁剪(见 [运行时按需组装](runtime-assembly.md)),每个产物内嵌一份运行时;多模块虚拟化会把运行时乘以模块数塞进 bundle。需支持:产出一份共享运行时 chunk 由各产物 `import`,或对一批模块计算 opcode 并集生成单份运行时。
3. **缺字符串级模块 API。** `compileSource()` 仅支持 IIFE 且拒绝模块语法(`src/core.ts` 的 `rejectModules`)。插件拿到的是宿主给的源码字符串,不应再读盘。需新增 `compileModule(source, options)`:纯字符串输入、`esm` 输出、`externalizeAll` 把全部 import 转 `hostImports`、全部 export 转 `hostExports`,不触发 `bundler.ts` 的 fs 解析。

## 分阶段计划

### Phase 1 首个 PR — Vite 入口模式(模型 A,已交付)

- 插件内核 `src/plugin/unplugin.ts`,Vite 入口 `src/plugin/vite.ts`,包导出 `./vite`(ESM 由 `scripts/build.mjs` 经 esbuild 生成 `dist/vite.mjs` 并链接包自身的 `index.mjs`;CJS 为 `dist/cjs/plugin/vite.js`)。
- `entries` 中的磁盘 JS 入口在宿主 `load` 时调用 `compile(entry, null, { format: 'esm' })`,返回代码交宿主生成 chunk,不在源码目录写 `.vm.*`。沿用文件 API 的解析规则:宿主 alias、虚拟模块与上游 loader 不作用于入口及其内联依赖;CommonJS、`node:` 与 `external` 保留为原生 import 交宿主。
- `compile()` 返回 `watchFiles`(入口、内联依赖、被读取类型的原生 `file:` 依赖、影响格式或包解析的 `package.json`),插件逐一 `addWatchFile`;按全部输入的内容 hash 缓存,`watchChange` 时失效。
- 验收(`src/__tests__/vite-plugin.test.ts`):同一 fixture 开/关插件,比较默认导出、命名导出与副作用顺序;`vite build --watch` 只改叶子,入口自动重建,结果 `2 → 7`,源目录无额外文件;内联依赖编译失败后,在 watch 中修复即自动重建(Vite 8 保留上一次构建的 watch 文件);CommonJS 依赖经宿主打包后行为与原生一致。去掉 `addWatchFile` 后 watch 用例超时,证明用例依赖该注册。`pnpm test:package` 从实际 tarball 以 ESM `import` 与 CJS `require` 加载 `./vite`。

### Phase 0 — 编译器基础设施(与首个 PR 并行)

- **字符串级模块 API(已交付)**:新增 `compileModule(source, options)`,从 bundler 提取无文件系统依赖的模块改写,复用 `compileProgram()`。`externalizeAll` 保留原始 specifier(含相对路径、alias、query)和副作用导入顺序,`export * from` 交宿主链接。验收:用不存在于磁盘的 `filename` 编译,对照原生 ESM 验证缺失命名导出的链接错误、`export let` 更新、再导出和原生/VM 循环依赖(含初始化期间调用导出函数和读取未初始化绑定)。
  - 实现:`bundler.ts` 的 `bundleModuleSource()` 为单个源码模块构造模块图,所有 specifier 原样作为 external,复用 `collectModuleExports()`/`transformModule()`;`export * from` 收集为 `hostStarExports` 由 ESM 包装发出原生 `export *`。模块体放入生成器,VM 返回 `{ namespace, evaluate }`;`pack.ts` 的实例化包装让导出函数声明在实例化期即为可调用的提升函数(首次调用实例化 VM 后重绑定为 VM 函数),`export var` 为 `var`,其余导出保持 TDZ。
  - 验收(`src/__tests__/compile-module.test.ts`,同一模块图分别以原生源码与 `compileModule` 产物运行并比较):缺失命名导出的 `SyntaxError`、`export let`/`var`/默认函数/异步更新、再导出与 `export *` 遮蔽和实时绑定、副作用导入与带 query 的 specifier 顺序、原生先求值与 VM 先求值两种循环、动态 `import()`。关闭导出函数蹦床后循环用例失败。
  - 已知差异:首次调用前被取走的导出函数是转发包装;VM 模块体求值期间原生回调读到其 `let`/`const`/`class`/`var` 导出为 `undefined`;不支持 import attributes、顶层 `await`(`import.meta` 与可分析的字面量动态 `import()` 已在 Phase 2 支持)。
- **Source map v3(已交付)**:模块改写保留原文件行列,位置贯穿 IR、字节码指令起点与最终 JS 生成位置;API 暴露 `sourcemap` 并返回 `map`,CLI 提供 `--sourcemap`,插件向宿主传递 map。验收:用 source-map consumer 从最终产物反查入口与依赖中的已知位置;若提供 VM 异常栈定位,另用抛错指令的 PC 验证。
  - 实现:lowering 为每条 IR 指令记录所在语句/表达式的位置(`ir.ts` 的 `loc`),`emit.ts` 产出 `[pc, line, column]` 表(不进入产物);bundler 以 `@babel/generator` 为每个改写后的模块生成 map,`MappedConcat` 按行拼接出整包 map;`sourcemap.ts` 在打包后定位序列化 `bytecode` 数组中每条指令起点的生成列,经整包 map 回到原文件。`compile`/`compileModule`/`compileSource` 的 `sourcemap` 返回 `map`,写文件时附 `<output>.map` 与 `sourceMappingURL`;CLI `--sourcemap`;Vite 插件默认把 map 交给宿主。
  - 验收(`src/__tests__/sourcemap.test.ts`、`cli.test.ts`、`vite-plugin.test.ts`):用 trace-mapping consumer 从最终产物反查入口与依赖中的已知位置,确认落在 bytecode 数组的指令起点并能原样映射回去,覆盖 ESM 整包、CommonJS 整包、未打包脚本、`compileModule`、`compileSource`、写文件后的相对 sources;Vite `build.sourcemap` 产物的 map 含入口与内联依赖。
  - 边界:只映射指令起点,解释器与包装代码不映射,调试器不能按原始源码单步;VM 异常栈尚不报告原始位置(未提供 PC 定位)。
- **共享运行时(已交付)**:`sharedRuntime: 'import'`,同一构建的模块导入一份解释器,每个模块保留自己的字节码、作用域和导出回调。先验证共享 `full`,再按整批产物 `RuntimeRequirements` 的并集生成 `auto`。验收:普通算术与异步生成器两个模块,检查解释器份数、运行结果和模块状态隔离。
  - 实现:`createSharedRuntime({ runtime: 'full' | 'auto', requirements })`(`shared-runtime.ts`)把自包含的 `__scriptvmRun` 输出为 ES 模块,`auto` 用 `mergeRuntimeRequirements()` 的并集经 `assembleRuntimeSource()` 裁剪;两个导出都是函数声明,循环实例化期间可用。`compileModule` 的 `sharedRuntime: 'import'` + `runtimeImport` 让 `pack.ts` 不内嵌解释器,首个 import 请求共享运行时,执行前校验其能力覆盖本模块需求,缺失时抛错指出缺少项。
  - 验收(`src/__tests__/shared-runtime.test.ts`):两个顶层同名状态的模块(算术、异步生成器)共享 `full` 与并集 `auto` 运行时,结果与原生一致、各自状态隔离、所有文件合计 1 份解释器;Vite 打包三者后产物仍只有 1 份解释器且结果一致;只按算术模块需求生成的 `auto` 运行时会让生成器模块在执行前报出缺少 `functionKinds:async-generator`。

### Phase 1 后续 — 五个打包器的入口模式(已交付)

- 暴露 Vite / Rollup / webpack / esbuild / Rspack 适配入口与类型声明,统一 `include`、`exclude`、`runtime` 和 `sourcemap`;缓存按入口依赖、编译选项及编译器版本失效;esbuild 通过原生 `watchFiles` 接入隐藏依赖(见 [unplugin 宿主能力表](https://unplugin.unjs.io/guide/#supported-context))。
- 每个宿主提供最小配置,共用一套业务 fixture;从实际 npm tarball 安装插件,构建并执行产物,对比原生/VM 的导出和副作用,记录产物字节数与构建耗时。外部共享依赖的用例另验单例状态和产物搬迁后的解析。
- 实现:`src/plugin/{vite,rollup,webpack,esbuild,rspack}.ts` 共用 `unplugin.ts` 内核,`scripts/build.mjs` 以 esbuild 拆出共享 chunk 生成各 ESM 入口,包导出 `./vite`、`./rollup`、`./webpack`、`./esbuild`、`./rspack`。`entries` 之外新增 `include`/`exclude`(相对 root 的 glob 或匹配绝对路径的正则);`loadInclude` 让 webpack/Rspack 只把命中模块交给插件 loader;缓存为进程级,键含编译器版本与选项,并按全部输入内容 hash 校验。新增编译选项 `preserveExternals`,插件开启后 `external` 中的 specifier 原样保留、编译期不解析,宿主可将其保持 external 并与普通模块共享实例,产物也可搬迁。
- 验收:`pnpm test:plugins`(`scripts/test-plugins.mjs` + `scripts/plugin-hosts/run.mjs`,CI 的 Node.js 24 job 运行并上传 `artifacts/plugin-hosts.json`)在独立目录安装实际 tarball 与 Vite 8.3.2、Rollup 4.68.8、webpack 5.113.0、Rspack 2.3.3、esbuild 0.28.2,每个宿主在独立进程中开/关插件构建同一业务 fixture(受保护入口内联计价模块并使用 external `shared-state`,普通模块也使用它),比较导出与副作用、确认 external 单例(两侧的调用记录在同一实例)、删除原依赖后从另一目录运行搬迁后的产物、记录字节数与耗时,并用 esbuild `context().watch()` 验证修改内联依赖后自动重建。关闭 `preserveExternals` 后 Vite 用例即与原生结果不一致。单元测试另验 `include`/`exclude`/正则选择与 `preserveExternals` 不解析 external。
- 2026-12-06 本地一次运行(Node.js 22,单次构建,冷进程,仅作量级参考):产物 Vite 632 B → 33,580 B、Rollup 541 B → 26,889 B、webpack 1,155 B → 30,570 B、Rspack 1,623 B → 30,044 B、esbuild 784 B → 29,487 B(增量主要是按需组装的解释器);构建耗时在 25–840 ms 之间,受宿主冷启动影响大,以 CI 产物中的报告为准。

### Phase 2 — 逐模块模式(模型 B)与 Vite HMR(已交付)

- `mode: 'per-module'` 只对过滤命中的模块调用 `compileModule()`,宿主负责解析依赖;缓存键包含宿主模块 ID、源码 hash 及编译选项。验证命中与排除的模块可以互相导入,并保留宿主可分析的字面量动态 `import()`。
- Vite dev 中让普通模块接受受保护子模块的更新:只改该子模块,断言页面显示新值、其他未改模块复用缓存;另测受保护模块自身声明 `import.meta.hot.accept`。
- 实现:插件 `mode: 'per-module'` 以 `enforce: 'post'` 在宿主自身转换之后用 `compileModule()` 处理命中模块(`transformInclude` 让 webpack/Rspack 只处理命中模块),缓存键为编译器版本、选项、宿主模块 ID 与源码 hash;默认所有受保护模块从裸 specifier `script-vm-next-shared-runtime` 导入同一份共享 full 运行时(插件 `resolveId`/`load` 提供虚拟模块,`sharedRuntime: false` 改为各自内嵌)。`compileModule` 新增:`import.meta` 经私有桥接读取宿主模块自身的 `import.meta`;字面量动态 `import()` 在包装中写成原生 `switch` 分支 `import("…")`,宿主可分析、拆 chunk 并重写路径;动态导入钩子改为每个模块作用域私有(此前写在全局对象上,多个 VM 模块会互相覆盖);源码中的 `import.meta.hot.accept(...)` 以永不执行的 `if (false) { import.meta.hot.accept("dep") }` 标记重述,供 Vite 的词法 HMR 分析识别接受关系并注入 hot 上下文。
- 验收:`vite-plugin.test.ts` 以 Vite 构建验证受保护/普通模块互相导入、副作用顺序、整包 1 份解释器、字面量动态 `import()` 生成独立 chunk 并被重写,以及未改模块不重新编译、改动后只重编该模块;`compile-module.test.ts` 对照原生验证 `import.meta.url`/`resolve`,并检查静态 `import()` 与 hot 标记;`pnpm test:plugins` 中五个宿主都以逐模块模式构建同一 fixture 并与原生一致(1 份解释器、2 个虚拟化模块);`demo/e2e/plugin-hmr.spec.ts` 用 Playwright 驱动 Vite dev:只改受保护子模块后页面显示新值、页面未整页刷新、未改的受保护兄弟模块既未重新执行也未重新编译,受保护模块自身 `import.meta.hot.accept()` 后热更新生效。去掉 hot 标记后该用例因整页刷新失败。
- 2026-12-07 本地一次运行(Node.js 22,单次冷进程构建,仅作量级参考):逐模块模式产物 Vite 98,900 B、Rollup 101,562 B、webpack 105,162 B、Rspack 105,194 B、esbuild 102,879 B,主要是共享的完整解释器(约 85 KB,只计一次)。
- 边界:共享运行时固定为 full(逐模块构建无法在加载运行时前得知所有模块需求);`external` 仅用于入口模式;HMR 只在 Vite dev 中验证。

### Phase 3 — Babel 插件(已交付)

- 提供 `@momeak/script-vm-next/babel`,基于 Babel 本轮输入调用字符串模块编译能力;验证转换顺序、执行结果和上游 source map 的衔接。
- 实现:`src/plugin/babel.ts` 是 Babel 7 插件(`@babel/core` 为可选 peer 依赖),在 `Program` 退出钩子中用 `@babel/generator` 生成当前已被前置插件/preset 改写后的模块源码,交给 `compileModule()`,再把产物解析后替换整个 program(以 per-file Symbol 标记避免二次访问)。选项 `runtime`/`debug`/`runtimeImport`。
- 验收(`src/__tests__/babel-plugin.test.ts`):虚拟化后 import/export 仍为原生且执行结果正确;前置改名插件先运行(在 `Program` 退出时看到的是改写后的 AST,把读 `file.code` 的实现换成读原始源码则该用例失败);`runtimeImport` 导入共享运行时后执行正确;两轮 Babel(第一轮产出输入 map)后,最终 map 版本为 3、sources 为原文件,且每个被映射的生成位置都回溯到原文件。`pnpm test:package` 从 tarball 以 ESM/CJS 加载 `./babel` 并用真实 `@babel/core` 转换。
- 边界:Babel 是整文件虚拟化,产物 map 回溯到原文件为行粒度(非字节码指令级);插件不提供 `include`/`exclude`,用 Babel 的 `overrides`/`test` 限定。

## 验收与边界

- 每个插件交付时附带:最小集成示例、原生执行与 VM 执行的输出对比、产物字节数与编译耗时,纳入自动化检查;参照 [集成与外部反馈](integrations.md) 的证据规则,不把试用反馈写成生产背书。各宿主的最小示例及自动化验收通过后,再将对应集成标记为已支持。
- 虚拟化不是安全沙箱:产物仍使用宿主全局对象,沿用现有执行权限(见 `compileSource` 文档约定),插件不改变这一点。
- 本页随实现推进更新;任一阶段落地后,把对应能力的权威说明放到其所属文档(API 到 README、运行时到运行时组装页),本页只保留路线与跨阶段决策。

## 相关文档

- [项目 README](../README.md) — `compile` / `transform` / `compileSource` / `compileModule` API、`watchFiles`、构建工具插件与 CLI
- [运行时按需组装](runtime-assembly.md) — `auto`/`full` 模式与运行时裁剪,决定运行时共享策略
- [静态 ES 模块链接](static-module-linking.md) — 现有 `external` 与 host import/export 桥接,模型 B 的基础
- [集成与外部反馈](integrations.md) — 可复现案例与证据收录规则
