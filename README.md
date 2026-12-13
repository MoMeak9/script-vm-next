# script-vm-next

**English** | [简体中文](README.zh-CN.md) | [Documentation / 文档导航](docs/README.md)

A register-based JavaScript virtualization compiler. It converts source into bytecode and a self-contained JavaScript interpreter, with Node.js APIs, a CLI, and a browser playground.

ES2015 (ES6) language support is verified against a gated Test262 baseline: every selected ES2015 script case in the language suite passes in both runtime modes, with explicitly scoped exclusions (direct `eval`, proper tail calls, host-provided built-ins). The current release target is **`0.2.0-beta.1`**; general production readiness is not claimed. Read the [compatibility matrix](docs/compatibility.md) before adopting it for application code.

## Try the playground

Open the playground in **[English](https://script-vm-next.vercel.app/en/)** or **[简体中文](https://script-vm-next.vercel.app/)**. Both languages are also available on [GitHub Pages](https://momeak9.github.io/script-vm-next/en/). Edit a standalone script, compile it, inspect the generated code and statistics, and run it with bounded console output and a stop button.

The playground accepts single-file JavaScript and emits an IIFE. It does not provide a DOM, local modules, `require`, or dynamic `import()`. Compilation runs locally in a browser worker. Execution uses a separate worker inside an opaque-origin sandbox iframe with a network-denying policy. Downloaded output uses the globals of its execution host: **the compiler's generated code is not itself a security sandbox**.

See [playground usage and deployment](docs/playground.md) for the execution model and GitHub Pages setup.

## Installation

The npm package has **not been published yet**. The project is licensed under Apache-2.0; registry publication still requires npm publishing access and release validation. Once the `beta` dist-tag is available:

```sh
npm install @momeak/script-vm-next@beta
```

The npm package is managed under the `@momeak` scope. The installed CLI command remains `script-vm-next`; repository and Pages URLs keep their existing names. Actions supports one-time bootstrap publication and subsequent token-free Trusted Publishing; see the [release setup](docs/releasing.md).

The installed Node.js package requires Node.js 20 or newer. Repository development tools have stricter minimum versions, listed below. Browser applications should import `@momeak/script-vm-next/core` through a bundler.

Before registry publication, build and verify a local package:

```sh
pnpm install --frozen-lockfile --ignore-scripts --registry=https://registry.npmjs.org
pnpm build
pnpm test:package
```

The package check installs the real tarball in a fresh consumer, checks CommonJS, named ESM imports, strict TypeScript consumers, both API entry points, and the installed CLI. It saves the verified archive under `artifacts/`; install it in another project with `npm install /absolute/path/to/script-vm-next/artifacts/momeak-script-vm-next-0.2.0-beta.1.tgz`.

## Source API: Node.js and browser bundlers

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

`compileSource(source, options?)` is synchronous. It reads no files, writes no files, and does not execute the input. It accepts a standalone script, rejects module syntax and unbound CommonJS globals, and returns `{ code, artifact, environment }`. `filename` labels diagnostics; it does not resolve a file. `debug: true` includes instruction debug information. Locations, when available, use one-based lines and columns.

The default `runtime: 'auto'` assembles the interpreter at compile time from the instructions and helpers required by every compiled function. A simple `console.log` program does not carry the class, async, or generator implementations. Use `runtime: 'full'` to retain the complete interpreter when diagnosing an issue. Both modes preserve the same bytecode and supported language behavior; no source rewriting or consumer build configuration is required. See [runtime assembly](docs/runtime-assembly.md) for the dependency analysis and boundaries.

CommonJS consumers can use `const { compileSource } = require('@momeak/script-vm-next/core')`. Type declarations are included. The root package also re-exports `compileSource`, but browser bundlers should use the dedicated `core` entry to avoid Node filesystem dependencies.

## File API: Node.js

```ts
import { compile, transform } from '@momeak/script-vm-next'

// Read the entry file, bundle supported local modules, and write an output file.
const result = compile('./input.js', './output.vm.js', { format: 'iife' })

// Read and compile a file without writing output.
const inMemory = compile('./input.js', null, { format: 'iife' })
const code = transform('./input.js', { format: 'iife' })
```

`compile(inputPath, outputPath?, options?)` and `transform(inputPath, options?)` retain their file-based signatures. `transform` returns the generated string; `compile` returns the same `{ code, artifact, environment }` shape as the source API. Omitting `outputPath` writes a sibling `.vm.js`, `.vm.mjs`, or `.vm.cjs` file according to the resolved format; passing `null` suppresses writing.

The file API supports `format: 'auto' | 'iife' | 'esm' | 'cjs'`, `runtime: 'auto' | 'full'` (default `auto`), `target` (see [deployment target](#deployment-target)), `bundle` (default `true`), `external: string[]`, `preserveExternals` (keep `external` ESM specifiers verbatim instead of resolving them to absolute file URLs, for a host bundler), `debug`, `sourcemap`, `stripMetadata`, and `aiNotice`. Automatic format detection considers filename extensions and module syntax. See the [compatibility matrix](docs/compatibility.md) for the current module-loading and output-format boundaries. The reserved `obfuscate` option is not implemented and is rejected.

The file API, `compileSource` and `compileModule` support two independent release options. Both default to off.

- `stripMetadata: true` removes compiler-only data and selected local names from the JS. It retains observable function names, names needed for errors and business strings. It rejects `debug` and `sourcemap`. Use a clean output directory and keep the full `artifact` and `watchFiles` private.
- `aiNotice: true` prepends an AI usage declaration to IIFE, ESM and CJS files. Use `aiNotice: { publisher, text }` to name the rights holder or replace the body. Recipients can ignore or remove the declaration. For esbuild, set `legalComments: 'inline'` and check the final file. See [release metadata, declarations and measurements](docs/ai-usage-notice.md).

With `sourcemap: true`, the result carries a source map v3 in `map`. The map covers the start of every bytecode instruction in the serialized program: each maps to the original file, line and column of the statement or expression it was compiled from, across the entry and every inlined module. The interpreter and wrapper code are not mapped, so a debugger cannot step through original source. When an output file is written, the map is written beside it as `<output>.map` with sources relative to it, and the output ends with a `sourceMappingURL` comment. `compileSource` and `compileModule` accept the same `sourcemap` option and use `filename` as the source. VM exceptions do not yet report original positions in their stack traces.

The result of `compile` also carries `watchFiles`: the absolute real paths of the entry, every inlined dependency, natively imported `file:` dependencies whose module type was read, and the `package.json` files that decided module format or package resolution. Build tools register these with their watcher. A file whose absence affected resolution (for example, a closer `node_modules` package created later) is not listed.

## Deployment target

`target` states the oldest ECMAScript edition the generated file is allowed to require. It defaults to `es2022` and accepts `es2015`–`es2025`, `es6`, `esnext`/`latest`, or a numeric edition. The compiler derives the minimum edition from what it actually emits — the embedded interpreter or shared-runtime syntax, `**`, async functions, async generators, dynamic `import()`, `import.meta`, top-level `await`, and arbitrary module export names — and rejects a target that cannot parse the result before writing output:

```ts
compileModule('export const total = await load()', { target: 'es2020' })
// CompileError [UNSUPPORTED_FEATURE]: Target es2020 cannot express
// top-level await (ES2022) ... Raise target to ES2022 or later.
```

Business source stays bytecode: `target` does not transpile source syntax or change which language features are supported. It checks the generated wrapper and interpreter, which the host must parse. Regular expression literals are executed by the host's `RegExp` engine, so their pattern features — the `s`, `d` and `v` flags, lookbehind, named groups, Unicode property escapes and pattern modifiers — are checked separately against the same target at their original source position.

Every result includes `environment`. It reports the syntax edition actually required, a static baseline of host built-ins the generated interpreter may read (`Promise`, `BigInt`, `Symbol.asyncIterator`, and the baseline globals), and module-loader facts: external specifiers, dynamic imports, `import.meta`, top-level `await` and import attributes. The built-in list is not a dynamic API detector: it does not discover APIs your business code calls at runtime. These are deployment requirements, not a polyfill contract: the target says what syntax can be parsed, not what built-ins the host provides.

`target` is accepted by `compileSource`, the file API, `compileModule`, `createSharedRuntime()`, the CLI (`--target`), the build-tool plugins and the Babel plugin. A shared `auto` runtime is validated against its own requirements; a `full` runtime requires ES2018.

## Module source API: Node.js

```ts
import { compileModule } from '@momeak/script-vm-next'

const { code } = compileModule(
  "import { rate } from './rate.js'\nexport let total = 0\nexport function add(n) { total += n * rate }",
  { filename: 'src/cart.js' },
)
```

`compileModule(source, options?)` virtualizes one ES module given as text and returns ESM `{ code, artifact, environment }`. It reads no files, runs no resolver, and does not execute the input; `filename` labels diagnostics and need not exist. Every dependency stays a native import with its original specifier (relative paths, aliases and queries included) in source order, including side-effect imports, so a build tool's resolver links it (`externalizeAll`, the only mode). `export * from` and re-exports of imported bindings are linked natively by the host. Local exports are live bindings of the VM module, and missing named imports remain native link-time `SyntaxError`s.

In a native/VM cycle, callbacks see each export as it initializes. Reading an uninitialized `let`, `const` or `class` throws `ReferenceError`. A `var` starts at `undefined`. An exported ordinary function can be captured or called before evaluation and keeps its identity across initialization. The [compatibility matrix](docs/compatibility.md) describes early reflection and async/generator limits.

Options include `filename`, `runtime: 'auto' | 'full'`, `target`, `debug`, `sourcemap`, `stripMetadata`, `aiNotice` and `externalizeAll: true`. The host supplies `import.meta` (including `url`, `resolve` and HMR hooks). Literal dynamic imports remain visible to bundlers. Each module passes dynamic import options to its own host loader. Static imports keep their import attributes: only `{ type: 'json' }` is accepted, and JSON modules are parsed and bundled with their default export. Emitting `with { … }` attributes or a dynamic import options argument requires `target: 'es2025'`; a lower target rejects that output. Module-level `await` and top-level `for await...of` suspend evaluation through the host wrapper, preserving export publication, rejection propagation and microtask order; CommonJS and IIFE output reject them.

By default each result embeds its own interpreter. Modules compiled for one build can instead share a single interpreter:

```ts
import { compileModule, createSharedRuntime } from '@momeak/script-vm-next'

const options = { sharedRuntime: 'import', runtimeImport: './script-vm-runtime.js' } as const
const cart = compileModule(cartSource, { ...options, filename: 'src/cart.js' })
const feed = compileModule(feedSource, { ...options, filename: 'src/feed.js' })
// Write runtime.code to script-vm-runtime.js beside the modules.
const runtime = createSharedRuntime({
  runtime: 'auto',
  requirements: [cart.artifact.runtimeRequirements!, feed.artifact.runtimeRequirements!],
})
```

With `sharedRuntime: 'import'`, each module imports the interpreter from `runtimeImport` and keeps its own bytecode, scope and export callbacks. `createSharedRuntime()` defaults to `full`. For `auto`, pass the requirements of **every** importing module. The compiler assembles their union, also available via `mergeRuntimeRequirements()`. If a capability is missing, the module reports it before its body runs. Pass `target` to `createSharedRuntime()` as well: the shared file must be parseable by every host that loads it. The [per-module plugin](#per-module-mode) manages a shared `full` runtime automatically.

## Build-tool plugins: protected entries

Vite, Rollup, webpack, esbuild and Rspack support both modes. Choose based on who should resolve imports.

| Mode | Use it when | Runtime |
| --- | --- | --- |
| `entry` (default) | A disk entry and its dependencies can use the file API's Node resolution. | One interpreter per protected entry, `auto` by default. |
| [`per-module`](#per-module-mode) | The bundler must resolve aliases, split dynamic imports or handle Vite dev HMR. | One shared `full` interpreter by default. |

Import `scriptVmNext` (named or default) from `@momeak/script-vm-next/vite`, `/rollup`, `/webpack`, `/esbuild` or `/rspack` and add it to the host's `plugins` array. These five adapters use [unplugin](https://github.com/unjs/unplugin) and require Node.js `^20.19.0 || >=22.12.0`. See the [host configurations](scripts/plugin-hosts/run.mjs) and [integration guide](docs/build-tool-plugins.en.md).

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

In either mode, set `entries` or `include`, or both. These select files the host already loads. Resolve relative paths and globs from Vite's `root` or the working directory for other hosts. `include` matches `.js`, `.mjs`, `.cjs`, `.ts`, `.mts` and `.cts` paths. Regular expressions match absolute paths. `exclude` wins even over explicit entries. Both modes pass source maps to the host by default (`sourcemap: false` disables this). Enable map output in the host separately.

### Entry mode

The plugin calls `compile(entry, null, …)` at load time and returns ESM to the host without writing files alongside the sources. The compiler inlines dependencies using [file API resolution](docs/static-module-linking.md). Host aliases, virtual modules and upstream loaders do not apply to that graph. The input must already be JavaScript. Excluding a file from entry selection still allows the compiler to inline it as a dependency.

Use `external: ['shared-state']` to leave that exact specifier for the host to resolve. Mark it external in the host as well to keep a shared package instance after relocating the bundle. CommonJS dependencies and Node built-ins also stay native imports. Import host dependencies before inlined dependencies to preserve evaluation order.

The plugin registers compiler inputs from `watchFiles` with the host watcher. Changes to inlined files or relevant `package.json` files invalidate the cached entry. The cache also accounts for compiler version and options.

### Per-module mode

```js
scriptVmNext({
  mode: 'per-module',
  include: ['src/secure/**/*.js'],
  exclude: ['**/*.test.js'],
})
```

The plugin runs `compileModule()` on each selected module's transformed JavaScript. Configure the host to handle syntax such as TypeScript or JSX before this step. The host links imports between protected and ordinary modules and can split literal `import('./lazy.js')` calls into chunks. Configure external dependencies in the host. Passing the plugin's `external` option in this mode is an error.

By default, protected modules import a shared virtual module with the full interpreter. To embed an interpreter per module, set `sharedRuntime: false` and choose `runtime: 'auto'` (default) or `'full'`. `target` (default `es2022`) applies to every compiled module and to the generated shared runtime; the cache key includes the host module ID, source hash, compiler version and options, so changing the target rebuilds affected modules.

In Vite dev, a parent can accept updates from a protected child, or a protected module can call `import.meta.hot.accept()` itself. [Browser tests](demo/e2e/plugin-hmr.spec.ts) check both cases. [Integration tests](scripts/test-plugins.mjs) build both modes on all five hosts and record sizes and timings in `artifacts/plugin-hosts.json`. Watch rebuilds are tested with Vite and esbuild.

## Babel plugin

```js
// babel.config.cjs
module.exports = {
  sourceMaps: true,
  overrides: [{ test: './src/protected.mjs', plugins: ['@momeak/script-vm-next/babel'] }],
}
```

`@momeak/script-vm-next/babel` runs with Babel 7 (`@babel/core` is an optional peer). Scope it with Babel's `overrides` and `test`. It compiles the current module at `Program` exit, so prior transformations in the same pass are visible. Imports, re-exports and literal dynamic imports remain native. The plugin accepts `runtime`, `target`, `debug` and `runtimeImport`. Supply `runtimeImport` to load an interpreter produced by `createSharedRuntime()` or omit it to embed one per module.

With Babel's `sourceMaps: true`, bytecode instruction starts map back through the current transforms and any upstream input map. Precision depends on the locations those transforms preserve. Interpreter and wrapper code are unmapped.

## CLI

After installation:

```sh
npx @momeak/script-vm-next input.js --output output.vm.js --format iife
node output.vm.js
npx @momeak/script-vm-next --help
```

The `transform` subcommand is also accepted. Options include `--format auto|iife|esm|cjs`, `--runtime auto|full` (default `auto`), `--target es2015…es2025` (default `es2022`), `--no-bundle`, `--external module-a,module-b`, `--debug`, `--sourcemap` (writes `<output>.map`), `--strip-metadata` (omit unused metadata), and `--ai-notice [publisher]` (prepend the declaration with an optional rights holder). Compilation failures return a nonzero status with a diagnostic code and a source location when available.

## Language boundaries

Pass ordinary JavaScript directly to the source API, file API, or CLI. Compatibility handling for supported features is built into the compiler and runtime and is enabled by default; callers do not need a Babel configuration, a separate transpilation step, or source-code rewrites. Remaining gaps are tracked as compiler/runtime work in the [compatibility matrix](docs/compatibility.md).

ES6 means ES2015. The [Test262 baseline](docs/test262.md) gates 10,854 ES2015 language test files, and the module audit passes 289 of 294 ES2015 module files (the remaining 5 fail in Node itself). `with` statements and script global declarations follow the specification. Direct `eval` is rejected at compile time, while indirect `eval` and the `Function` constructor run in the host's global scope. Proper tail calls are out of scope. Later editions (async functions, class fields, optional chaining and others) have separate, narrower coverage. Generated programs use host built-ins such as `Promise`, `Map`, and `Symbol`; this package does not supply a polyfill layer.

## Development and validation

Use pnpm **10.34.6** with Node.js **20.19+**, **22.13+**, or **24** to meet the development tools' requirements:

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

`pnpm test` builds and runs the compiler suite. Use `pnpm test:unit` after an existing build to avoid rebuilding it. `pnpm test:test262` runs the pinned script and asynchronous Test262 entries in both runtime modes; `pnpm test:test262:modules` runs the module gate across native, bundled, mixed and per-module graphs. `pnpm test:e2e` builds the playground, starts its preview server, and tests it in Chromium. Linux hosts may need `pnpm exec playwright install --with-deps chromium` to install browser system libraries.

`pnpm test:acceptance` packs the current build, installs it in a clean consumer, and runs the [representative application](examples/acceptance-app/README.md) through the source, file and module APIs, the CLI, all five host bundlers (entry and per-module modes) and Chromium. It compares every result with native execution, measures compile time, cold start, hot execution, peak RSS and compressed size, and fails when a regression budget is exceeded. Add `-- --browsers=chromium,firefox,webkit --require-gates` for the full matrix after installing those engines; see [production acceptance](docs/acceptance.md).

To develop the playground:

```sh
pnpm demo:dev
```

To inspect a production build:

```sh
pnpm demo:build
pnpm demo:preview
```

The [CI workflow](.github/workflows/ci.yml) tests the compiler on Node.js 20, 22, and 24. Node.js 24 additionally runs lint, type checks, independent package consumers, all five host bundlers, the pinned Test262 script/async and module gates, and the browser and production acceptance checks. Pages and npm release workflows require these same gates and deploy the artifacts produced by that validation run. See the [release guide](docs/releasing.md) for the remaining maintainer configuration and release process.

## Integrations and external feedback

The [order-pricing integration reference](examples/order-pricing/README.md) (Simplified Chinese) installs a tarball into an independent consumer and checks a business module through the file API and CLI. The [playground](docs/playground.md) is the project's own browser integration. These are repository-maintained examples; no verified external production adoption is currently documented.

Apache-2.0 licensing is in place. The next milestones are a verified Beta publication and real-project trials with reproducible feedback. Use the [Beta integration feedback template](https://github.com/MoMeak9/script-vm-next/issues/new/choose) to report results. See [integration evidence and feedback](docs/integrations.md) (Simplified Chinese) for scope and case-study requirements.

## Architecture and next work

Source → optional Node module bundling → Babel parsing and normalization → register-based IR → bytecode and runtime requirements → compile-time runtime assembly → output wrapping.

Start with the [documentation index](docs/README.md), which labels each document's language. The [architecture guide](docs/01-architecture-overview.md) and [tutorials](docs/00-tutorial-guide.md) are currently in Simplified Chinese; the [compatibility matrix](docs/compatibility.md) is in English. A [pinned Test262 baseline](docs/test262.md) runs 10,854 ES2015 script cases, 4,254 asynchronous ES2016+ script cases and 289 ES2015 module cases (28,839 script/async variants per runtime) on Node.js 20, 22, and 24. [Production acceptance](docs/acceptance.md) checks the packed release against a representative application, five host bundlers and a browser matrix with recorded performance budgets. A stable release requires evidence for its declared language scope; packaging and a playground alone do not establish language conformance.

## License

Licensed under [Apache-2.0](LICENSE); see [NOTICE](NOTICE) for attribution. Third-party code retains its own license, including the [vendored Test262 corpus](vendor/test262/LICENSE).
