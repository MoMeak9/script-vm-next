# script-vm-next

[English](README.md) | **简体中文** | [Documentation / 文档导航](docs/README.md)

基于寄存器的 JavaScript 虚拟化编译器，将源代码转换为字节码和自包含的 JavaScript 解释器，提供 Node.js API、命令行工具和浏览器演示页。

ES2015（ES6）语言支持由门禁 Test262 基线验证：语言测试中选定的 ES2015 脚本用例在两种运行时模式下全部通过，范围外项目逐条列明（直接 `eval`、尾调用优化、宿主提供的内建库）。目标版本为 **`0.2.0-beta.1`**，尚不宣称已适用于所有生产场景。接入应用代码前，请阅读[兼容性矩阵（英文）](docs/compatibility.md)。

## 在线体验

演示页已通过 GitHub Actions 部署到 GitHub Pages：**[momeak9.github.io/script-vm-next](https://momeak9.github.io/script-vm-next/)**。可以编辑独立脚本、编译、查看生成代码和统计信息，并在带有日志上限和停止按钮的环境中运行。

演示页接受单文件 JavaScript，输出 IIFE。运行环境不提供 DOM、本地模块、`require` 或动态 `import()`。编译在浏览器本地 Worker 中完成；执行使用独立 Worker，位于具有不透明来源、禁止网络访问的沙箱 iframe 内。下载后的代码使用其执行宿主的全局对象：**编译产物本身不是安全沙箱**。

执行模型和 GitHub Pages 配置见[演示页使用与部署（英文）](docs/playground.md)。

## 安装

npm 包目前**尚未发布**，项目已采用 Apache-2.0，发布仍需配置 npm 发布权限并完成发布验收。待 `beta` 标签可用后，可通过以下命令安装：

```sh
npm install @momeak/script-vm-next@beta
```

npm 包统一由 `@momeak` scope 管理。安装后的 CLI 命令仍为 `script-vm-next`，仓库与 Pages 地址保持现有名称。Actions 支持首次 bootstrap 发布和后续免 token 的 Trusted Publishing，账号侧配置见[发布指南](docs/releasing.md)。

安装后的 Node.js 包要求 Node.js 20 或更新版本。仓库开发工具的最低版本要求更高，见下文。浏览器应用应通过打包工具导入 `@momeak/script-vm-next/core`。

在 npm 发布前，可以本地构建并验证安装包：

```sh
pnpm install --frozen-lockfile --ignore-scripts --registry=https://registry.npmjs.org
pnpm build
pnpm test:package
```

安装包验收会在独立目录安装真实 tarball，检查 CommonJS、ESM 命名导入、严格 TypeScript 使用方、两个 API 入口以及安装后的 CLI。验收通过的压缩包保存在 `artifacts/`；其他项目可使用 `npm install /absolute/path/to/script-vm-next/artifacts/momeak-script-vm-next-0.2.0-beta.1.tgz` 安装。

## 源码 API：Node.js 与浏览器打包工具

```ts
import { compileSource, CompileError } from '@momeak/script-vm-next/core'

try {
  const result = compileSource('console.log(6 * 7)', {
    filename: 'example.js',
    format: 'iife',
  })

  console.log(result.code)
  console.log(result.artifact.bytecode.length)
  console.log(result.artifact.functions.length)
} catch (error) {
  if (error instanceof CompileError) {
    console.error(error.code, error.filename, error.line, error.column, error.message)
  } else {
    throw error
  }
}
```

`compileSource(source, options?)` 是同步 API，不读写文件，也不执行输入代码。它接受独立脚本，拒绝模块语法和没有局部绑定的 CommonJS 全局变量，返回 `{ code, artifact }`。`filename` 只用于诊断信息，不会解析或读取对应文件；`debug: true` 可附带指令调试信息。诊断位置如可用，行号和列号均从 1 开始。

默认的 `runtime: 'auto'` 会在编译期分析所有已编译函数所需的指令和辅助函数，按需组装解释器。简单的 `console.log` 程序无需携带类、异步或生成器实现。排查问题时可使用 `runtime: 'full'` 保留完整解释器。两种模式使用相同字节码，并保持相同的受支持语言行为；调用方无需改写源码或配置额外构建步骤。依赖分析与边界说明见[运行时按需组装（英文）](docs/runtime-assembly.md)。

CommonJS 使用方可以写 `const { compileSource } = require('@momeak/script-vm-next/core')`。包中包含类型声明。根入口也导出 `compileSource`，但浏览器打包工具应使用专门的 `core` 入口，避免引入 Node 文件系统依赖。

## 文件 API：Node.js

```ts
import { compile, transform } from '@momeak/script-vm-next'

// 读取入口文件，打包受支持的本地模块，并写入输出文件。
const result = compile('./input.js', './output.vm.js', { format: 'iife' })

// 读取并编译文件，不写入输出文件。
const inMemory = compile('./input.js', null, { format: 'iife' })
const code = transform('./input.js', { format: 'iife' })
```

`compile(inputPath, outputPath?, options?)` 和 `transform(inputPath, options?)` 都以文件路径作为输入。`transform` 返回生成代码字符串；`compile` 返回与源码 API 相同的 `{ code, artifact }` 结构。省略 `outputPath` 时，会根据最终格式在输入文件旁写入 `.vm.js`、`.vm.mjs` 或 `.vm.cjs` 文件；传入 `null` 则不写文件。

文件 API 支持 `format: 'auto' | 'iife' | 'esm' | 'cjs'`、`runtime: 'auto' | 'full'`（默认为 `auto`）、`bundle`（默认为 `true`）、`external: string[]`、`debug` 和 `sourcemap`。自动格式检测会结合文件扩展名与模块语法。模块加载和输出格式的当前边界见[兼容性矩阵（英文）](docs/compatibility.md)。预留的 `obfuscate` 选项尚未实现，传入后会被拒绝。

传入 `sourcemap: true` 时，返回值的 `map` 中带有 source map v3。映射覆盖序列化程序中每条字节码指令的起点：每个起点都对应它所编译自的语句或表达式在原文件中的行列，覆盖入口和所有被内联的模块。解释器与包装代码不参与映射，因此调试器无法按原始源码单步执行。写出输出文件时，map 以 `<output>.map` 写在旁边，sources 使用相对路径，输出末尾附 `sourceMappingURL` 注释。`compileSource` 和 `compileModule` 也接受 `sourcemap` 选项，以 `filename` 作为来源。VM 抛出的异常栈暂不报告原始位置。

`compile` 的返回值还包含 `watchFiles`：入口、所有被内联的依赖、已读取其模块类型的原生 `file:` 依赖，以及决定模块格式或包解析结果的 `package.json`，均为绝对真实路径。构建工具把这些文件注册到自己的 watcher。因文件“不存在”而影响解析的路径（例如之后新建的更近一层 `node_modules` 包）不会列出。

## 模块源码 API：Node.js

```ts
import { compileModule } from '@momeak/script-vm-next'

const { code } = compileModule(
  "import { rate } from './rate.js'\nexport let total = 0\nexport function add(n) { total += n * rate }",
  { filename: 'src/cart.js' },
)
```

`compileModule(source, options?)` 把以字符串给出的单个 ES 模块虚拟化，返回 ESM 格式的 `{ code, artifact }`。它不读文件、不运行解析器，也不执行输入；`filename` 只用于诊断，可以不存在。所有依赖都保留为原生 import，原始 specifier（含相对路径、alias 和 query）和源码顺序不变，包括副作用导入，由构建工具的解析器链接（`externalizeAll`，也是唯一模式）。`export * from` 和对导入绑定的再导出由宿主原生链接。本地导出是 VM 模块的实时绑定；缺失的命名导入仍是原生链接期 `SyntaxError`。

原生模块与虚拟化模块形成循环时，结果遵循原生 ESM 的实例化语义：导出的函数声明可以在模块求值前调用（首次调用时实例化 VM 模块），`export var` 读到 `undefined`，其他导出在未初始化时抛出 `ReferenceError`。在首次调用前取得的导出函数是转发包装，而不是 VM 函数本身。VM 模块体仍在求值期间，原生模块回调读取它的 `let`、`const`、`class` 和 `var` 导出会得到 `undefined`，直到模块体执行完毕。选项为 `filename`、`runtime: 'auto' | 'full'`、`debug`、`sourcemap` 和 `externalizeAll: true`。不支持 import attributes、`import.meta` 和顶层 `await`。

默认情况下每个产物各自内嵌一份解释器。同一构建中的模块也可以共享一份解释器：

```ts
import { compileModule, createSharedRuntime } from '@momeak/script-vm-next'

const options = { sharedRuntime: 'import', runtimeImport: './script-vm-runtime.js' } as const
const cart = compileModule(cartSource, { ...options, filename: 'src/cart.js' })
const feed = compileModule(feedSource, { ...options, filename: 'src/feed.js' })
// 把 runtime.code 写到模块旁的 script-vm-runtime.js。
const runtime = createSharedRuntime({
  runtime: 'auto',
  requirements: [cart.artifact.runtimeRequirements!, feed.artifact.runtimeRequirements!],
})
```

传入 `sharedRuntime: 'import'` 时，模块从 `runtimeImport`（原样保留）导入 `__scriptvmRun`，不再内嵌解释器；每个模块仍保留自己的字节码、作用域和导出回调。`createSharedRuntime({ runtime: 'full' })` 以 ES 模块形式返回完整解释器；`runtime: 'auto'` 按传入的 `artifact.runtimeRequirements` 并集组装（也可用 `mergeRuntimeRequirements()` 计算），需要传入所有导入它的模块的需求。若某个模块需要共享运行时缺少的能力，会在其代码执行前抛错并指出缺少的能力。这一 API 是计划中逐模块构建模式的基础，见[构建工具插件规划](docs/build-tool-plugins.md)。

## Vite 插件：受保护入口

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

`scriptVmNext({ entries, runtime?, external?, debug?, sourcemap? })` 按 Vite root 解析所列的磁盘入口，并在 Vite 加载这些入口时接管它们：调用 `compile(entry, null, { format: 'esm', runtime, external, debug, sourcemap })`，把返回的 ESM 代码作为该模块交给 Vite，不会在源码旁写入任何文件。每个入口连同文件 API 内联的依赖一起虚拟化；`watchFiles` 中的每个路径都会注册到宿主 watcher，因此在 `vite build --watch` 中，被内联的依赖或相关 `package.json` 变化时入口会自动重建。同一构建进程内，只有 `watchFiles` 中某个文件的内容变化时才会重新编译该入口。构建中的其他模块保持不变。

首个版本只提供 `mode: 'entry'`，适用范围如下：

- 受保护入口内部的 import 沿用文件 API 的 Node 解析规则，而不是宿主的解析。Vite `resolve.alias`、虚拟模块，以及转换源码的插件或 loader（TypeScript、JSX、CSS 导入等）不作用于入口及其内联依赖。
- CommonJS 文件、`node:` 内置模块和 `external` 指定的模块保留为原生 import，由宿主解析和打包。
- 插件把编译器的 source map 交给 Vite（选项 `sourcemap`，默认 `true`），开启 `build.sourcemap` 时产物 map 可把字节码指令映射回入口及其内联依赖。
- 已用同一 fixture 对比开启与关闭插件的产物，验证 Vite 生产构建与 `vite build --watch`。Rollup、webpack、esbuild、Rspack、Babel 适配、逐模块虚拟化和开发服务器 HMR 见[构建工具插件规划](docs/build-tool-plugins.md)。
- 插件依赖 [unplugin](https://github.com/unjs/unplugin)，需要 Node.js ^20.19 或 >=22.12，与 Vite 7 及以上版本一致。

## 命令行

安装后可以运行：

```sh
npx @momeak/script-vm-next input.js --output output.vm.js --format iife
node output.vm.js
npx @momeak/script-vm-next --help
```

也支持 `transform` 子命令。选项包括 `--format auto|iife|esm|cjs`、`--runtime auto|full`（默认为 `auto`）、`--no-bundle`、`--external module-a,module-b`、`--debug` 和 `--sourcemap`（写出 `<output>.map`）。编译失败时返回非零退出码，并输出诊断代码；可获取源代码位置时，也会一并报告。

## 语言支持边界

直接将普通 JavaScript 传给源码 API、文件 API 或 CLI 即可。已支持功能的兼容处理默认由编译器和运行时内部完成，调用方无需配置 Babel、额外增加转译步骤或改写源代码。剩余缺口属于编译器和运行时需要继续补齐的工作，统一记录在[兼容性矩阵（英文）](docs/compatibility.md)。

ES6 指 ES2015。[Test262 基线](docs/test262.md)以门禁方式覆盖 10,854 个 ES2015 语言测试文件；模块审计中 294 个 ES2015 模块用例通过 289 个，其余 5 个在 Node 原生执行时就失败。`with` 语句与脚本全局声明遵循规范。直接 `eval` 在编译期被拒绝，间接 `eval` 与 `Function` 构造器在宿主全局作用域中执行；尾调用优化不在范围内。后续版本（异步函数、类字段、可选链等）的覆盖范围单独记录，且较窄。生成程序使用宿主提供的 `Promise`、`Map`、`Symbol` 等内置对象；当前包不提供 polyfill 层。

## 开发与验证

使用 pnpm **10.34.6**，以及 Node.js **20.19+**、**22.13+** 或 **24**，以满足开发工具要求：

```sh
pnpm install --frozen-lockfile --ignore-scripts --registry=https://registry.npmjs.org
pnpm build
pnpm lint
pnpm typecheck
pnpm test:unit
pnpm test:package
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm test` 会先构建，再运行编译器测试。已有构建产物时，可以使用 `pnpm test:unit` 避免重复构建。`pnpm test:e2e` 会构建演示页、启动预览服务并在 Chromium 中测试。Linux 环境可能需要运行 `pnpm exec playwright install --with-deps chromium`，同时安装浏览器依赖的系统库。

开发演示页：

```sh
pnpm demo:dev
```

查看生产构建：

```sh
pnpm demo:build
pnpm demo:preview
```

[CI 工作流](.github/workflows/ci.yml) 在 Node.js 20、22、24 上验证编译器；Node.js 24 还会运行 lint、类型检查、独立安装包验收和浏览器测试。Pages 与 npm 发布工作流使用相同的验收门槛，并部署该次验收产出的文件。剩余维护者配置和发布步骤见[发布指南（英文）](docs/releasing.md)。

## 集成案例与外部反馈

[订单计价集成参考案例](examples/order-pricing/README.md)展示独立项目安装 tarball 后，通过文件 API 和 CLI 验证业务模块的完整流程。浏览器接入可参考项目自身的 [Playground](docs/playground.md)。这些案例是仓库内验证，目前尚未收录经核实的外部生产采用。

Apache-2.0 授权已补齐，接下来按“Beta 发布与干净安装验证 → 真实项目试用 → 公开可复现反馈”的顺序推进。报告接入结果请使用 [Beta 集成反馈](https://github.com/MoMeak9/script-vm-next/issues/new/choose)；证据范围、反馈要求与案例收录规则见[集成与反馈说明](docs/integrations.md)。

## 架构与后续工作

源代码 → 可选的 Node 模块打包 → Babel 解析与规范化 → 寄存器式 IR → 字节码与运行时需求 → 编译期按需组装运行时 → 输出包装。

从[文档导航](docs/README.md)开始阅读，索引会标明每份文档的语言。[架构概览](docs/01-architecture-overview.md)与[系列教程](docs/00-tutorial-guide.md)目前为简体中文，[兼容性矩阵](docs/compatibility.md)目前为英文。目前已接入[固定版本的 Test262 基线](docs/test262.md)，在 Node.js 20、22、24 上执行语言测试中的 ES2015 脚本子集，共 10,854 个测试文件（20,463 个执行变体）。后续工作包括覆盖后续语言版本、增加原生 JavaScript 与 VM 的差分回归测试，以及验证实际应用代码。稳定版需要足以支撑其语言支持范围的验证证据，打包与演示页本身不能证明语言语义完整。

## 许可证

项目采用 [Apache-2.0](LICENSE)，归属说明见 [NOTICE](NOTICE)。第三方代码保留各自许可证，包括 [Test262 测试集](vendor/test262/LICENSE)。
