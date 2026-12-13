---
doc-kind: method
authority: primary
authority-id: method.build-tool-plugins
---

# 构建工具插件集成 / Build-tool plugin integration

[English](build-tool-plugins.en.md) · **简体中文**

[Issue #48](https://github.com/MoMeak9/script-vm-next/issues/48) 的四个阶段已合入 `main`。Vite、Rollup、webpack、esbuild 和 Rspack 支持入口与逐模块两种模式。Babel 7 有独立的模块转换插件。本文记录设计取舍和验收方法。安装与选项见[中文 README](../README.zh-CN.md#构建工具插件受保护入口) 和 [English README](../README.md#build-tool-plugins-protected-entries)。

## 如何选择模式

假设普通模块 `main.mjs` 导入 `protected.mjs`，后者再导入 `pricing.mjs`。如果两个文件可以一起交给编译器打包，选择 `entry`。如果希望宿主解析别名、单独更新 `pricing.mjs` 或让它保持普通模块，选择 `per-module`。

| 行为 | 入口模式 `entry`（默认） | 逐模块模式 `per-module` |
| --- | --- | --- |
| 编译时机 | 宿主加载入口时，`compile()` 读取磁盘文件 | 宿主转换模块时，`compileModule()` 接收当前 JavaScript 文本 |
| 保护范围 | 每个入口和编译器内联的依赖一起虚拟化 | 每个命中的模块单独虚拟化 |
| 依赖解析 | 编译器按 Node 规则解析。`external` 中的路径原样交给宿主 | 宿主解析全部导入，外部依赖也在宿主配置 |
| 运行时 | 每个入口内嵌一份，默认按需组装 | 默认共享一份完整解释器。`sharedRuntime: false` 改为各自内嵌 |
| 缓存依据 | 入口路径、所有已知输入的内容哈希、编译选项和版本 | 完整宿主模块 ID、源码哈希、编译选项和版本 |
| 增量更新验收 | Vite 和 esbuild 的 watch 重建 | Vite 开发服务器的 HMR |

两种模式都从宿主已加载的文件中选择目标。`entries` 和 `include` 取并集，再应用 `exclude`。入口模式的过滤只决定接管哪些入口。要让某个依赖始终交给宿主，需将其导入路径列入 `external` 或使用逐模块模式。

## 五个打包器的最小接入

先按[安装说明](../README.zh-CN.md)安装本地 tarball。五个适配器共用 [unplugin 内核](../src/plugin/unplugin.ts)。以下配置假设当前项目已有构建入口，且它直接或间接导入 `src/protected.mjs`。

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

在其他宿主中，将对应的默认导入放入配置文件，在已有的 `plugins` 数组中加入 `scriptVmNext(options)`。以下各行使用相同的 `options`。

| 宿主 | 导入语句 | 配置位置 |
| --- | --- | --- |
| Vite | `import scriptVmNext from '@momeak/script-vm-next/vite'` | `vite.config.mjs` 的 `plugins` |
| Rollup | `import scriptVmNext from '@momeak/script-vm-next/rollup'` | `rollup.config.mjs` 的 `plugins` |
| webpack | `import scriptVmNext from '@momeak/script-vm-next/webpack'` | `webpack.config.mjs` 的 `plugins` |
| Rspack | `import scriptVmNext from '@momeak/script-vm-next/rspack'` | `rspack.config.mjs` 的 `plugins` |
| esbuild | `import scriptVmNext from '@momeak/script-vm-next/esbuild'` | `build({ … })` 或 `context({ … })` 的 `plugins` |

```js
// 入口模式。让宿主解析应用和受保护入口共同依赖的 shared-state。
const options = { entries: ['src/protected.mjs'], external: ['shared-state'] }
```

```js
// 逐模块模式。两个文件由宿主分别加载，共享一份解释器。
const options = { mode: 'per-module', include: ['src/protected.mjs', 'src/pricing.mjs'] }
```

`target`（默认 `es2022`）同时作用于入口模式编译的每个模块、逐模块模式编译的模块，以及自动生成的共享解释器。它声明生成文件允许要求的最旧 ECMAScript 版本；低于生成语法实际所需版本时，构建直接失败并列出超出的语法。它不会转译业务源码，也不改变支持的语言特性。逐模块模式的缓存键包含编译选项，因此修改 `target` 会使受影响的模块和共享运行时缓存失效。详见[部署目标](../README.zh-CN.md#部署目标)和[兼容性矩阵](compatibility.md#deployment-target)。

[可执行的宿主配置](../scripts/plugin-hosts/run.mjs)演示了两种模式，包括 webpack 和 Rspack 的 ESM 输出、各宿主的外部依赖配置以及 esbuild 的 `context().watch()`。入口模式下，请将宿主依赖的导入放在内联依赖之前，以免改变副作用顺序。详细限制见[静态模块链接](static-module-linking.md)。

## Babel 7

使用 [Babel 插件](../src/plugin/babel.ts)时，在 Babel 配置中用 `overrides` 限定目标。它在 `Program` 退出时读取本轮 AST，保留此前已经生效的转换。传入 `runtimeImport` 可复用 `createSharedRuntime()` 生成的模块。省略时各模块自行内嵌解释器。`target` 选项与其它入口使用同一套版本校验。

```js
// babel.config.cjs
module.exports = {
  sourceMaps: true,
  overrides: [{ test: './src/protected.mjs', plugins: ['@momeak/script-vm-next/babel'] }],
}
```

开启 `sourceMaps` 后，插件先记录当前 AST 生成的 JavaScript 与输入源码之间的位置关系，再把编译器返回的指令位置映射接入 Babel 的最终输出。上游提供输入 map 时，可继续追溯到原文件。前置转换丢失的位置信息无法恢复。

## 各阶段交付与验收

| 阶段 | 合入记录 | 可复验的结果 |
| --- | --- | --- |
| Phase 1 首个入口 | [#50 · Vite 与 watch](https://github.com/MoMeak9/script-vm-next/pull/50) | [Vite 测试](../src/__tests__/vite-plugin.test.ts)对比开关插件前后的导出和副作用。只改叶子文件，默认导出从 `2` 变为 `7`，源码目录中没有 `.vm.*`。还覆盖依赖编译失败后的恢复和影响解析的 `package.json` |
| Phase 0 模块 API | [#51 · compileModule](https://github.com/MoMeak9/script-vm-next/pull/51) | [原生 ESM 对照](../src/__tests__/compile-module.test.ts)使用不存在的文件名，检查导入顺序、实时绑定、再导出、链接错误、循环中提前调用函数与读取未初始化绑定 |
| Phase 0 源码映射 | [#52 · source map v3](https://github.com/MoMeak9/script-vm-next/pull/52) | [映射测试](../src/__tests__/sourcemap.test.ts)从入口、内联依赖的已知行列定位字节码指令起点，再查回原位置。[CLI 测试](../src/__tests__/cli.test.ts)覆盖 `--sourcemap` |
| Phase 0 共享运行时 | [#53 · createSharedRuntime](https://github.com/MoMeak9/script-vm-next/pull/53) | [共享运行时测试](../src/__tests__/shared-runtime.test.ts)检查算术和异步生成器模块在 `full`、需求并集 `auto` 下均只有一份解释器，模块状态独立，缺少能力时提前报错 |
| Phase 1 其余宿主 | [#54 · 五个适配器](https://github.com/MoMeak9/script-vm-next/pull/54) | [安装包验收](../scripts/test-plugins.mjs)检查导出、副作用、外部依赖单例、入口产物搬迁和 esbuild watch。只改计价依赖，结果从 `10` 变为 `100` |
| Phase 2 逐模块模式 | [#55 · per-module 与 HMR](https://github.com/MoMeak9/script-vm-next/pull/55) | 五个宿主均验证两个模块共享一份解释器。Vite 构建验证普通模块与受保护模块互相导入、动态分包和缓存复用。[Chromium 测试](../demo/e2e/plugin-hmr.spec.ts)验证父模块接受更新和模块自行接受更新，页面不刷新，未改的兄弟模块不重复转换或执行 |
| Phase 3 Babel | [#56 · Babel 7](https://github.com/MoMeak9/script-vm-next/pull/56) | [Babel 测试](../src/__tests__/babel-plugin.test.ts)检查转换顺序、原生导入、执行结果和共享运行时。映射回归覆盖普通与紧凑输出，并从字节码反查上游原文件中的具体行列 |

## 本地复验

在仓库根目录执行。`pnpm test` 会先构建安装包所需的 `dist`，之后的安装包测试和 HMR 测试都使用该目录。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
pnpm test:package
pnpm test:plugins
pnpm exec playwright install chromium
pnpm test:e2e demo/e2e/plugin-hmr.spec.ts
```

- `pnpm test` 分别以 `auto` 和 `full` 运行单元测试。`pnpm test:package` 在独立项目中安装本地 tarball，检查 ESM、CommonJS、类型声明和 Babel 转换。
- `pnpm test:plugins` 在独立项目中安装 tarball 和锁定版本的五个打包器。`artifacts/plugin-hosts.json` 的 `native`、`vm`、`module` 分别记录无插件、入口模式和逐模块模式的字节数与耗时。[CI](../.github/workflows/ci.yml) 上传同名报告。单次构建时间受环境影响，不能直接用于性能排名。
- `pnpm test:e2e` 可运行全部浏览器测试。若本机已有 Chromium，可使用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定路径。

## 适用边界

- `compileModule()` 保留原始导入路径、`export *`、`import.meta` 和字面量 `import()`，动态导入的第二参数交给宿主处理。ESM 可使用顶层 `await`，保留 JSON 导入属性需要 `target: 'es2025'`。循环依赖中的回调按各导出的初始化进度读取绑定，详见[兼容性矩阵](compatibility.md)。
- 逐模块插件加载共享运行时时，宿主可能尚未提供所有模块，因此插件使用 `full`。若能提前收集整批模块的需求，可用[共享运行时 API](runtime-assembly.md#sharing-an-interpreter-between-modules)生成 `auto` 解释器。
- Source map 覆盖指令起点。解释器和包装代码不参与映射，VM 异常栈暂不报告原始源码位置。
- 产物沿用宿主全局对象和执行权限。这里的验证属于[仓库内集成案例](integrations.md)，不代表外部生产采用。新增宿主或模式须有最小示例并通过自动化验收后，才列为已支持。
