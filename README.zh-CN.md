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

文件 API 支持 `format: 'auto' | 'iife' | 'esm' | 'cjs'`、`runtime: 'auto' | 'full'`（默认为 `auto`）、`bundle`（默认为 `true`）、`external: string[]`、`preserveExternals`（把 `external` 中的 ESM specifier 原样保留，而不解析为绝对文件 URL，交给宿主打包器处理）、`debug`、`sourcemap`、`stripMetadata` 和 `aiNotice`。自动格式检测会结合文件扩展名与模块语法。模块加载和输出格式的当前边界见[兼容性矩阵（英文）](docs/compatibility.md)。预留的 `obfuscate` 选项尚未实现，传入后会被拒绝。

发布时，文件 API、`compileSource` 和 `compileModule` 都可独立开启以下两个选项，默认均关闭。

- `stripMetadata: true` 从 JS 中移除编译器专用信息和部分局部绑定名，保留可观察的函数名、报错所需的名字及业务字符串。它与 `debug`、`sourcemap` 互斥。请使用干净的发布目录，勿分发包含完整元数据的 `artifact` 和路径列表 `watchFiles`。
- `aiNotice: true` 在 IIFE、ESM 和 CJS 文件头写入 AI 使用声明。`aiNotice: { publisher, text }` 可指定权利人或替换正文。第三方可以忽略或删除声明。使用 esbuild 压缩时请设置 `legalComments: 'inline'`，并检查最终文件。详见[发布元数据、声明及验收数据](docs/ai-usage-notice.md)。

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

原生模块与虚拟化模块形成循环时，结果遵循原生 ESM 的实例化语义：导出的函数声明可以在模块求值前调用（首次调用时实例化 VM 模块），`export var` 读到 `undefined`，其他导出在未初始化时抛出 `ReferenceError`。在首次调用前取得的导出函数是转发包装，而不是 VM 函数本身。VM 模块体仍在求值期间，原生模块回调读取它的 `let`、`const`、`class` 和 `var` 导出会得到 `undefined`，直到模块体执行完毕。选项为 `filename`、`runtime: 'auto' | 'full'`、`debug`、`sourcemap`、`stripMetadata`、`aiNotice` 和 `externalizeAll: true`。`import.meta` 就是宿主模块自身的对象（因此 `import.meta.url`、`import.meta.resolve` 和构建工具的 `import.meta.hot` 均可用）；字面量 `import('./x.js')` 会发出为原生 `import()` 表达式，打包器可以分析并拆分 chunk；每个模块各自持有动态导入钩子。不支持 import attributes 和顶层 `await`。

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

## 构建工具插件：受保护入口

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

每个宿主都有同一插件的入口：`@momeak/script-vm-next/vite`、`/rollup`、`/webpack`、`/esbuild` 和 `/rspack` 都导出 `scriptVmNext`（也是默认导出），放进宿主配置的 `plugins` 数组即可（webpack 与 Rspack 同样是配置里的 `plugins: [scriptVmNext(options)]`）。

`scriptVmNext({ entries?, include?, exclude?, runtime?, external?, debug?, sourcemap? })` 在宿主加载选中的磁盘入口时接管它们：调用 `compile(entry, null, { format: 'esm', runtime, external, debug, sourcemap })`，把返回的 ESM 代码作为该模块交给宿主，不会在源码旁写入任何文件。`entries` 列出相对宿主 root 的入口文件；`include` 额外选中所有匹配 glob（相对 root）或正则（匹配绝对路径）、且扩展名为 `.js`/`.mjs`/`.cjs`/`.ts` 等的已加载模块；`exclude` 排除匹配项，包括 `entries` 中列出的入口。每个入口连同文件 API 内联的依赖一起虚拟化，`watchFiles` 中的每个路径都会注册到宿主 watcher（esbuild 通过 `watchFiles` 接收），因此 watch 构建中被内联的依赖或相关 `package.json` 变化时入口会自动重建。编译结果在进程内按编译器版本、选项和输入内容缓存。构建中的其他模块保持不变。

`external` 中的 specifier 按源码原样保留为原生 import，由宿主解析：在宿主中把同名依赖也标为 external，即可与应用其余部分共享同一实例；也可以让宿主把它打包进来。插件会把编译器的 source map 交给宿主（选项 `sourcemap`，默认 `true`）。

### 逐模块模式

```js
scriptVmNext({ mode: 'per-module', include: ['src/secure/**/*.js'] })
```

`mode: 'per-module'` 在宿主的 transform 阶段、宿主自身的转换（TypeScript、JSX、define 替换）之后，用 `compileModule()` 逐个虚拟化选中的模块，所有 import 由宿主解析和链接：受保护模块与普通模块可以互相导入，字面量动态 `import()` 仍可被分析并生成 chunk，模块边界之间照常 tree-shaking。默认所有受保护模块从一个虚拟模块导入同一份完整解释器（`sharedRuntime: false` 则每个模块内嵌按需组装的解释器）。编译结果按宿主模块 ID、源码 hash 和选项缓存，未改动的模块不会重新编译。在 Vite 开发服务器中，受保护模块参与 HMR 的方式与普通模块相同：普通模块可以接受它的更新，受保护模块也可以自己调用 `import.meta.hot.accept()`。`external` 只适用于入口模式。

### 适用范围

入口模式的适用范围如下：

- 受保护入口内部的 import 沿用文件 API 的 Node 解析规则，而不是宿主的解析。宿主 alias、虚拟模块，以及转换源码的插件或 loader（TypeScript、JSX、CSS 导入等）不作用于入口及其内联依赖。
- CommonJS 文件和 `node:` 内置模块保留为原生 import，由宿主解析和打包。同一模块中，若宿主 external 出现在内联依赖的 import 之后，会因改变求值顺序而被拒绝；请把它放在前面导入。
- `pnpm test:plugins` 在独立项目中把打包出的 tarball 与 Vite 8.3.2、Rollup 4.68.8、webpack 5.113.0、Rspack 2.3.3、esbuild 0.28.2 一起安装，对每个宿主分别开启和关闭插件构建同一 fixture，比较导出与副作用；验证 external 依赖与普通模块共享同一实例、产物搬到其他目录后仍能运行，并把产物字节数与构建耗时记录到 `artifacts/plugin-hosts.json`；另验证 esbuild watch 重建。`vite build --watch` 由单元测试覆盖。每个宿主还以逐模块模式构建同一 fixture；Vite dev HMR 由 Playwright 在 Chromium 中验证。

## Babel 插件

```js
// babel.config.js
module.exports = { plugins: ['@momeak/script-vm-next/babel'] }
```

`@momeak/script-vm-next/babel` 是 Babel 7 插件（`@babel/core` 为可选 peer 依赖）。它在 `Program` 退出时运行，因此虚拟化的是同一轮中前置插件与 preset 处理后的结果：生成该模块源码，再用 `compileModule()` 的产物替换整个 program——import、再导出和字面量动态 import 仍保留为原生语法交给工具链其余部分。选项为 `runtime`、`debug` 和 `runtimeImport`（共享运行时模块的 specifier；省略时每个模块各自内嵌解释器）。Babel 会把自身 source map 与上游输入 map 合成，生成位置以行粒度回溯到原文件。它不接受 `include`/`exclude`，请用 Babel 自己的 `overrides`/`test` 限定范围。
- 插件依赖 [unplugin](https://github.com/unjs/unplugin)，需要 Node.js ^20.19 或 >=22.12。

## 命令行

安装后可以运行：

```sh
npx @momeak/script-vm-next input.js --output output.vm.js --format iife
node output.vm.js
npx @momeak/script-vm-next --help
```

也支持 `transform` 子命令。选项包括 `--format auto|iife|esm|cjs`、`--runtime auto|full`（默认为 `auto`）、`--no-bundle`、`--external module-a,module-b`、`--debug`、`--sourcemap`（写出 `<output>.map`）、`--strip-metadata`（裁减发布元数据）和 `--ai-notice [publisher]`（写入 AI 使用声明，可指定权利人）。编译失败时返回非零退出码，并输出诊断代码；可获取源代码位置时，也会一并报告。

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
pnpm test:plugins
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
