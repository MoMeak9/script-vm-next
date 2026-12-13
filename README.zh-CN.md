# script-vm-next

[English](README.md) | **简体中文** | [Documentation / 文档导航](docs/README.md)

基于寄存器的 JavaScript 虚拟化编译器，将源代码转换为字节码和自包含的 JavaScript 解释器，提供 Node.js API、命令行工具和浏览器演示页。

ES2015（ES6）语言支持由门禁 Test262 基线验证：语言测试中选定的 ES2015 脚本用例在两种运行时模式下全部通过，范围外项目逐条列明（直接 `eval`、尾调用优化、宿主提供的内建库）。目标版本为 **`0.2.0-beta.1`**，尚不宣称已适用于所有生产场景。接入应用代码前，请阅读[兼容性指南](docs/compatibility.zh-CN.md)。

## 在线体验

打开 **[中文演示页](https://script-vm-next.vercel.app/)** 或 **[English](https://script-vm-next.vercel.app/en/)**，也可访问 [GitHub Pages](https://momeak9.github.io/script-vm-next/)。可以编辑独立脚本、编译、查看生成代码和统计信息，并在带有日志上限和停止按钮的环境中运行。

演示页接受单文件 JavaScript，输出 IIFE。运行环境不提供 DOM、本地模块、`require` 或动态 `import()`。编译在浏览器本地 Worker 中完成；执行使用独立 Worker，位于具有不透明来源、禁止网络访问的沙箱 iframe 内。下载后的代码使用其执行宿主的全局对象：**编译产物本身不是安全沙箱**。

执行模型和 GitHub Pages 配置见[演示页使用与部署](docs/playground.zh-CN.md)。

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

`compileSource(source, options?)` 是同步 API，不读写文件，也不执行输入代码。它接受独立脚本，拒绝模块语法和没有局部绑定的 CommonJS 全局变量，返回 `{ code, artifact, environment }`。`filename` 只用于诊断信息，不会解析或读取对应文件；`debug: true` 可附带指令调试信息。诊断位置如可用，行号和列号均从 1 开始。

默认的 `runtime: 'auto'` 会在编译期分析所有已编译函数所需的指令和辅助函数，按需组装解释器。简单的 `console.log` 程序无需携带类、异步或生成器实现。排查问题时可使用 `runtime: 'full'` 保留完整解释器。两种模式使用相同字节码，并保持相同的受支持语言行为；调用方无需改写源码或配置额外构建步骤。依赖分析与边界说明见[运行时按需组装](docs/runtime-assembly.zh-CN.md)。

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

`compile(inputPath, outputPath?, options?)` 和 `transform(inputPath, options?)` 都以文件路径作为输入。`transform` 返回生成代码字符串；`compile` 返回与源码 API 相同的 `{ code, artifact, environment }` 结构。省略 `outputPath` 时，会根据最终格式在输入文件旁写入 `.vm.js`、`.vm.mjs` 或 `.vm.cjs` 文件；传入 `null` 则不写文件。

文件 API 支持 `format: 'auto' | 'iife' | 'esm' | 'cjs'`、`runtime: 'auto' | 'full'`（默认为 `auto`）、`target`（见[部署目标](#部署目标)）、`bundle`（默认为 `true`）、`external: string[]`、`preserveExternals`（把 `external` 中的 ESM specifier 原样保留，而不解析为绝对文件 URL，交给宿主打包器处理）、`debug`、`sourcemap`、`stripMetadata` 和 `aiNotice`。自动格式检测会结合文件扩展名与模块语法。模块加载和输出格式的当前边界见[兼容性指南](docs/compatibility.zh-CN.md)。预留的 `obfuscate` 选项尚未实现，传入后会被拒绝。

发布时，文件 API、`compileSource` 和 `compileModule` 都可独立开启以下两个选项，默认均关闭。

- `stripMetadata: true` 从 JS 中移除编译器专用信息和部分局部绑定名，保留可观察的函数名、报错所需的名字及业务字符串。它与 `debug`、`sourcemap` 互斥。请使用干净的发布目录，勿分发包含完整元数据的 `artifact` 和路径列表 `watchFiles`。
- `aiNotice: true` 在 IIFE、ESM 和 CJS 文件头写入 AI 使用声明。`aiNotice: { publisher, text }` 可指定权利人或替换正文。第三方可以忽略或删除声明。使用 esbuild 压缩时请设置 `legalComments: 'inline'`，并检查最终文件。详见[发布元数据、声明及验收数据](docs/ai-usage-notice.md)。

传入 `sourcemap: true` 时，返回值的 `map` 中带有 source map v3。映射覆盖序列化程序中每条字节码指令的起点：每个起点都对应它所编译自的语句或表达式在原文件中的行列，覆盖入口和所有被内联的模块。解释器与包装代码不参与映射，因此调试器无法按原始源码单步执行。写出输出文件时，map 以 `<output>.map` 写在旁边，sources 使用相对路径，输出末尾附 `sourceMappingURL` 注释。`compileSource` 和 `compileModule` 也接受 `sourcemap` 选项，以 `filename` 作为来源。VM 抛出的异常栈暂不报告原始位置。

`compile` 的返回值还包含 `watchFiles`：入口、所有被内联的依赖、已读取其模块类型的原生 `file:` 依赖，以及决定模块格式或包解析结果的 `package.json`，均为绝对真实路径。构建工具把这些文件注册到自己的 watcher。因文件“不存在”而影响解析的路径（例如之后新建的更近一层 `node_modules` 包）不会列出。

## 部署目标

`target` 声明生成文件允许要求的最旧 ECMAScript 版本。默认 `es2022`，可写 `es2015`–`es2025`、`es6`、`esnext`/`latest` 或数字版本。编译器根据实际生成的内容推导最低版本——内嵌解释器或共享运行时的语法、`**`、async 函数、async generator、动态 `import()`、`import.meta`、顶层 `await` 和任意模块导出名——并在写出结果前拒绝无法解析该结果的 target：

```ts
compileModule('export const total = await load()', { target: 'es2020' })
// CompileError [UNSUPPORTED_FEATURE]: Target es2020 cannot express
// top-level await (ES2022) ... Raise target to ES2022 or later.
```

业务源码始终是字节码：`target` 不会转译源码语法，也不改变支持的语言特性范围。它检查的是宿主必须解析的包装代码和解释器。正则字面量由宿主的 `RegExp` 引擎执行，因此其模式特性——`s`、`d`、`v` 标志、后行断言、命名捕获组、Unicode 属性转义和模式修饰符——会按原始源码位置单独检查。

每个结果都带有 `environment`，报告实际要求的最低语法版本、生成解释器可能读取的宿主内置对象静态基线（`Promise`、`BigInt`、`Symbol.asyncIterator` 及基础全局对象），以及模块加载器事实：外部 specifier、动态导入、`import.meta`、顶层 `await` 和导入属性。内置对象列表不是动态 API 探测器，不会发现业务代码在运行时调用的 API。这些是部署要求，不是 polyfill 契约：target 只说明宿主能解析什么语法，不保证它提供哪些内置对象。

`compileSource`、文件 API、`compileModule`、`createSharedRuntime()`、CLI（`--target`）、构建工具插件和 Babel 插件都接受 `target`。共享的 `auto` 运行时按自身需求校验；`full` 运行时要求 ES2018。

## 模块源码 API：Node.js

```ts
import { compileModule } from '@momeak/script-vm-next'

const { code } = compileModule(
  "import { rate } from './rate.js'\nexport let total = 0\nexport function add(n) { total += n * rate }",
  { filename: 'src/cart.js' },
)
```

`compileModule(source, options?)` 把以字符串给出的单个 ES 模块虚拟化，返回 ESM 格式的 `{ code, artifact, environment }`。它不读文件、不运行解析器，也不执行输入；`filename` 只用于诊断，可以不存在。所有依赖都保留为原生 import，原始 specifier（含相对路径、alias 和 query）和源码顺序不变，包括副作用导入，由构建工具的解析器链接（`externalizeAll`，也是唯一模式）。`export * from` 和对导入绑定的再导出由宿主原生链接。本地导出是 VM 模块的实时绑定；缺失的命名导入仍是原生链接期 `SyntaxError`。

原生模块与虚拟化模块形成循环时，回调能在每个导出完成初始化后立即读取其值。提前读取 `let`、`const` 或 `class` 会抛出 `ReferenceError`，`var` 的初始值为 `undefined`。普通函数声明可以在模块求值前取得或调用，初始化前后保持同一函数身份。提前读取函数元数据和异步函数、生成器的边界见[兼容性指南](docs/compatibility.zh-CN.md)。

选项包括 `filename`、`runtime: 'auto' | 'full'`、`target`、`debug`、`sourcemap`、`stripMetadata`、`aiNotice` 和 `externalizeAll: true`。宿主提供 `import.meta`，包括 `url`、`resolve` 和热更新钩子。字面量动态导入保留为打包器可分析的原生语法，各模块独立向宿主加载器转发动态导入参数。静态导入保留导入属性：只接受 `{ type: 'json' }`，JSON 模块在编译期解析并打包为默认导出。输出 `with { … }` 属性或动态导入选项参数需要 `target: 'es2025'`；更低的目标会拒绝这类输出。模块顶层 `await` 与顶层 `for await...of` 通过宿主包装器挂起求值，保持导出发布、拒绝传播和微任务顺序；CommonJS 和 IIFE 输出会拒绝这些语法。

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

传入 `sharedRuntime: 'import'` 时，各模块从 `runtimeImport` 导入解释器，分别保留自己的字节码、作用域和导出回调。`createSharedRuntime()` 默认生成 `full` 运行时。使用 `auto` 时，请传入**所有导入该运行时的模块**的需求。编译器按需求并集组装解释器，也可用 `mergeRuntimeRequirements()` 自行计算并集。若缺少所需能力，模块会在执行模块体之前报错并指出缺少项。请同时给 `createSharedRuntime()` 传入 `target`：共享文件必须能被所有加载它的宿主解析。[逐模块插件](#逐模块模式)默认自动管理一份共享的 `full` 运行时。

## 构建工具插件：受保护入口

Vite、Rollup、webpack、esbuild 和 Rspack 均支持两种模式。选择时先确定由谁解析依赖。

| 模式 | 适用场景 | 运行时 |
| --- | --- | --- |
| `entry`（默认） | 磁盘入口及其依赖可以沿用文件 API 的 Node 解析规则 | 每个受保护入口内嵌一份解释器，默认 `auto` |
| [`per-module`](#逐模块模式) | 依赖宿主解析别名、拆分动态导入，或需要 Vite 开发服务器热更新 | 默认共享一份 `full` 解释器 |

从 `@momeak/script-vm-next/vite`、`/rollup`、`/webpack`、`/esbuild` 或 `/rspack` 导入 `scriptVmNext`（具名或默认导出），放入宿主配置的 `plugins` 数组。五个适配器共用 [unplugin](https://github.com/unjs/unplugin)，需要 Node.js `^20.19.0 || >=22.12.0`。可参考[各宿主配置](scripts/plugin-hosts/run.mjs)和[插件集成指南](docs/build-tool-plugins.md)。

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

两种模式都至少要设置 `entries` 或 `include` 之一，也可以同时使用。它们从宿主已加载的文件中选择目标。相对路径和 glob 在 Vite 中以 `root` 为基准，在其他宿主中以当前工作目录为基准。`include` 匹配扩展名为 `.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts` 的文件。正则表达式匹配绝对路径。`exclude` 优先级最高，可以排除显式列出的入口。插件默认向宿主传递 source map（`sourcemap: false` 可关闭）。如需输出 map 文件，还要在宿主中开启相应选项。

### 入口模式

宿主加载入口时，插件调用 `compile(entry, null, …)` 并返回 ESM，源码目录中不会产生额外文件。编译器按[文件 API 的解析规则](docs/static-module-linking.md)内联依赖，宿主别名、虚拟模块和上游 loader 不作用于这部分代码。输入须为可直接编译的 JavaScript。即使某个文件被排除在入口选择之外，编译器仍可能将它作为依赖内联。

用 `external: ['shared-state']` 将完全匹配的导入路径原样交给宿主解析。在宿主中也将它标为外部依赖，搬迁产物后仍可与应用共享同一份包实例。CommonJS 依赖和 Node 内置模块也保留为原生导入。为保持求值顺序，请先导入宿主依赖，再导入内联依赖。

插件通过 `watchFiles` 将编译器输入注册到宿主的监听器。内联依赖或参与解析的 `package.json` 变化后，入口缓存失效。缓存还会检查编译器版本和选项。

### 逐模块模式

```js
scriptVmNext({
  mode: 'per-module',
  include: ['src/secure/**/*.js'],
  exclude: ['**/*.test.js'],
})
```

插件对每个选中模块调用 `compileModule()`。如有 TypeScript 或 JSX 语法，请先由宿主将其转换为 JavaScript。宿主负责链接受保护模块与普通模块之间的导入，也能分析 `import('./lazy.js')` 这样的字面量动态导入并拆分 chunk。外部依赖请在宿主中配置，向此模式的插件传入 `external` 会报错。

默认情况下，受保护模块从同一个虚拟模块导入完整解释器。若需要每个模块各自内嵌解释器，设置 `sharedRuntime: false`，再选择 `runtime: 'auto'`（默认）或 `'full'`。`target`（默认 `es2022`）同时作用于每个被编译模块和生成的共享运行时；缓存键包含宿主模块 ID、源码哈希、编译器版本和选项，因此修改 target 会重建受影响的模块。

Vite 开发服务器支持父模块接受受保护子模块的更新，也支持受保护模块通过 `import.meta.hot.accept()` 自行接受更新。[浏览器测试](demo/e2e/plugin-hmr.spec.ts)覆盖了这两种情况。[集成测试](scripts/test-plugins.mjs)在五个宿主上分别构建两种模式，并将产物字节数和构建耗时记录到 `artifacts/plugin-hosts.json`。watch 自动重建已在 Vite 和 esbuild 上验证。

## Babel 插件

```js
// babel.config.cjs
module.exports = {
  sourceMaps: true,
  overrides: [{ test: './src/protected.mjs', plugins: ['@momeak/script-vm-next/babel'] }],
}
```

`@momeak/script-vm-next/babel` 适用于 Babel 7（`@babel/core` 为可选 peer 依赖）。用 Babel 的 `overrides` 和 `test` 限定文件范围。插件在 `Program` 退出时编译当前模块，可以看到本轮中前置插件已完成的转换。导入、再导出和字面量动态导入保留为原生语法。插件选项为 `runtime`、`target`、`debug` 和 `runtimeImport`。通过 `runtimeImport` 导入 `createSharedRuntime()` 生成的解释器，省略时每个模块各自内嵌解释器。

开启 Babel 的 `sourceMaps: true` 后，可以从字节码指令起点经本轮转换和上游输入 map 回溯到原始源码。定位精度取决于各次转换保留的位置信息。解释器和包装代码不参与映射。

## 命令行

安装后可以运行：

```sh
npx @momeak/script-vm-next input.js --output output.vm.js --format iife
node output.vm.js
npx @momeak/script-vm-next --help
```

也支持 `transform` 子命令。选项包括 `--format auto|iife|esm|cjs`、`--runtime auto|full`（默认为 `auto`）、`--target es2015…es2025`（默认为 `es2022`）、`--no-bundle`、`--external module-a,module-b`、`--debug`、`--sourcemap`（写出 `<output>.map`）、`--strip-metadata`（裁减发布元数据）和 `--ai-notice [publisher]`（写入 AI 使用声明，可指定权利人）。编译失败时返回非零退出码，并输出诊断代码；可获取源代码位置时，也会一并报告。

## 语言支持边界

直接将普通 JavaScript 传给源码 API、文件 API 或 CLI 即可。已支持功能的兼容处理默认由编译器和运行时内部完成，调用方无需配置 Babel、额外增加转译步骤或改写源代码。剩余缺口属于编译器和运行时需要继续补齐的工作，详见[完整兼容性矩阵（英文）](docs/compatibility.md)。

ES6 指 ES2015。[Test262 基线](docs/test262.md)以门禁方式覆盖 10,854 个 ES2015 脚本用例、4,254 个异步 ES2016+ 脚本用例和 289 个 ES2015 模块用例（每个运行时 28,839 个脚本/异步执行变体）；模块入口另有原生、打包、混合与逐模块图四种对照。`with` 语句与脚本全局声明遵循规范。直接 `eval` 在编译期被拒绝，间接 `eval` 与 `Function` 构造器在宿主全局作用域中执行；尾调用优化不在范围内。后续版本（异步函数、类字段、可选链等）的覆盖范围单独记录，且较窄。生成程序使用宿主提供的 `Promise`、`Map`、`Symbol` 等内置对象；当前包不提供 polyfill 层。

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
pnpm test:test262
pnpm test:test262:modules
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:acceptance
```

`pnpm test` 会先构建，再运行编译器测试。已有构建产物时，可以使用 `pnpm test:unit` 避免重复构建。`pnpm test:test262` 在两种运行时模式下执行固定的脚本与异步 Test262 入口；`pnpm test:test262:modules` 以原生、打包、混合和逐模块图四种方式运行模块门禁。`pnpm test:e2e` 会构建演示页、启动预览服务并在 Chromium 中测试。Linux 环境可能需要运行 `pnpm exec playwright install --with-deps chromium`，同时安装浏览器依赖的系统库。

`pnpm test:acceptance` 会打包当前构建、在干净目录安装 tarball，并用[代表性应用](examples/acceptance-app/README.md)依次经过源码 API、文件 API、模块 API、CLI、五个构建器（入口与逐模块模式）和 Chromium。所有结果都与原生执行对照，同时记录编译耗时、冷启动、热执行、峰值内存和压缩体积；超出回归预算时命令失败。安装 Firefox 与 WebKit 后，可加 `-- --browsers=chromium,firefox,webkit --require-gates` 运行完整矩阵；方法与预算见[生产验收（英文）](docs/acceptance.md)。

开发演示页：

```sh
pnpm demo:dev
```

查看生产构建：

```sh
pnpm demo:build
pnpm demo:preview
```

[CI 工作流](.github/workflows/ci.yml) 在 Node.js 20、22、24 上验证编译器；Node.js 24 还会运行 lint、类型检查、独立安装包验收、五个构建器、Test262 脚本/异步与模块门禁，以及浏览器与生产验收。Pages 与 npm 发布工作流使用相同的验收门槛，并部署该次验收产出的文件。剩余维护者配置和发布步骤见[发布指南（英文）](docs/releasing.md)。

## 集成案例与外部反馈

[订单计价集成参考案例](examples/order-pricing/README.md)展示独立项目安装 tarball 后，通过文件 API 和 CLI 验证业务模块的完整流程。浏览器接入可参考项目自身的 [Playground](docs/playground.zh-CN.md)。这些案例是仓库内验证，目前尚未收录经核实的外部生产采用。

Apache-2.0 授权已补齐，接下来按“Beta 发布与干净安装验证 → 真实项目试用 → 公开可复现反馈”的顺序推进。报告接入结果请使用 [Beta 集成反馈](https://github.com/MoMeak9/script-vm-next/issues/new/choose)；证据范围、反馈要求与案例收录规则见[集成与反馈说明](docs/integrations.md)。

## 架构与后续工作

源代码 → 可选的 Node 模块打包 → Babel 解析与规范化 → 寄存器式 IR → 字节码与运行时需求 → 编译期按需组装运行时 → 输出包装。

从[文档导航](docs/README.md)开始阅读，索引会标明每份文档的语言。[架构概览](docs/01-architecture-overview.md)与[系列教程](docs/00-tutorial-guide.md)目前为简体中文，[中文兼容性指南](docs/compatibility.zh-CN.md)概括了[英文矩阵](docs/compatibility.md)中的已验证范围和已知差异。目前已接入[固定版本的 Test262 基线](docs/test262.md)，在 Node.js 20、22、24 上执行 10,854 个 ES2015 脚本用例、4,254 个异步 ES2016+ 脚本用例和 289 个 ES2015 模块用例，并另有[生产验收](docs/acceptance.md)检查安装包的入口、构建器、浏览器和性能预算。后续工作包括覆盖更多语言版本与边界、扩大差分回归，以及收录经核实的外部项目反馈。稳定版需要足以支撑其语言支持范围的验证证据，打包与演示页本身不能证明语言语义完整。

## 许可证

项目采用 [Apache-2.0](LICENSE)，归属说明见 [NOTICE](NOTICE)。第三方代码保留各自许可证，包括 [Test262 测试集](vendor/test262/LICENSE)。
