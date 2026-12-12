# script-vm-next

**English** | [简体中文](README.zh-CN.md) | [Documentation / 文档导航](docs/README.md)

A register-based JavaScript virtualization compiler. It converts source into bytecode and a self-contained JavaScript interpreter, with Node.js APIs, a CLI, and a browser playground.

ES2015 (ES6) language support is verified against a gated Test262 baseline: every selected ES2015 script case in the language suite passes in both runtime modes, with explicitly scoped exclusions (direct `eval`, proper tail calls, host-provided built-ins). The current release target is **`0.2.0-beta.1`**; general production readiness is not claimed. Read the [compatibility matrix](docs/compatibility.md) before adopting it for application code.

## Try the playground

The playground is live at **[momeak9.github.io/script-vm-next](https://momeak9.github.io/script-vm-next/)**, deployed through GitHub Actions to GitHub Pages. Edit a standalone script, compile it, inspect the generated code and statistics, and run it with bounded console output and a stop button.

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

`compileSource(source, options?)` is synchronous. It reads no files, writes no files, and does not execute the input. It accepts a standalone script, rejects module syntax and unbound CommonJS globals, and returns `{ code, artifact }`. `filename` labels diagnostics; it does not resolve a file. `debug: true` includes instruction debug information. Locations, when available, use one-based lines and columns.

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

`compile(inputPath, outputPath?, options?)` and `transform(inputPath, options?)` retain their file-based signatures. `transform` returns the generated string; `compile` returns the same `{ code, artifact }` shape as the source API. Omitting `outputPath` writes a sibling `.vm.js`, `.vm.mjs`, or `.vm.cjs` file according to the resolved format; passing `null` suppresses writing.

The file API supports `format: 'auto' | 'iife' | 'esm' | 'cjs'`, `runtime: 'auto' | 'full'` (default `auto`), `bundle` (default `true`), `external: string[]`, `preserveExternals` (keep `external` ESM specifiers verbatim instead of resolving them to absolute file URLs, for a host bundler), `debug`, `sourcemap`, `stripMetadata`, and `aiNotice`. Automatic format detection considers filename extensions and module syntax. See the [compatibility matrix](docs/compatibility.md) for the current module-loading and output-format boundaries. The reserved `obfuscate` option is not implemented and is rejected.

The file API, `compileSource` and `compileModule` support two independent release options. Both default to off.

- `stripMetadata: true` removes compiler-only data and selected local names from the JS. It retains observable function names, names needed for errors and business strings. It rejects `debug` and `sourcemap`. Use a clean output directory and keep the full `artifact` and `watchFiles` private.
- `aiNotice: true` prepends an AI usage declaration to IIFE, ESM and CJS files. Use `aiNotice: { publisher, text }` to name the rights holder or replace the body. Recipients can ignore or remove the declaration. For esbuild, set `legalComments: 'inline'` and check the final file. See [release metadata, declarations and measurements](docs/ai-usage-notice.md).

With `sourcemap: true`, the result carries a source map v3 in `map`. The map covers the start of every bytecode instruction in the serialized program: each maps to the original file, line and column of the statement or expression it was compiled from, across the entry and every inlined module. The interpreter and wrapper code are not mapped, so a debugger cannot step through original source. When an output file is written, the map is written beside it as `<output>.map` with sources relative to it, and the output ends with a `sourceMappingURL` comment. `compileSource` and `compileModule` accept the same `sourcemap` option and use `filename` as the source. VM exceptions do not yet report original positions in their stack traces.

The result of `compile` also carries `watchFiles`: the absolute real paths of the entry, every inlined dependency, natively imported `file:` dependencies whose module type was read, and the `package.json` files that decided module format or package resolution. Build tools register these with their watcher. A file whose absence affected resolution (for example, a closer `node_modules` package created later) is not listed.

## Module source API: Node.js

```ts
import { compileModule } from '@momeak/script-vm-next'

const { code } = compileModule(
  "import { rate } from './rate.js'\nexport let total = 0\nexport function add(n) { total += n * rate }",
  { filename: 'src/cart.js' },
)
```

`compileModule(source, options?)` virtualizes one ES module given as text and returns ESM `{ code, artifact }`. It reads no files, runs no resolver, and does not execute the input; `filename` labels diagnostics and need not exist. Every dependency stays a native import with its original specifier (relative paths, aliases and queries included) in source order, including side-effect imports, so a build tool's resolver links it (`externalizeAll`, the only mode). `export * from` and re-exports of imported bindings are linked natively by the host. Local exports are live bindings of the VM module, and missing named imports remain native link-time `SyntaxError`s.

In a cycle between native and virtualized modules, the result follows native ESM instantiation: exported function declarations can be called before the module evaluates (the first call instantiates the VM module), `export var` reads `undefined`, and other exports throw `ReferenceError` while uninitialized. An exported function captured before that first call is a forwarding wrapper rather than the VM function itself. While the VM module body is still evaluating, a native module calling back into it reads its `let`, `const`, `class` and `var` exports as `undefined` until the body completes. Options are `filename`, `runtime: 'auto' | 'full'`, `debug`, `sourcemap`, `stripMetadata`, `aiNotice`, and `externalizeAll: true`. `import.meta` is the host module's own object (so `import.meta.url`, `import.meta.resolve` and a build tool's `import.meta.hot` work), literal `import('./x.js')` calls are emitted as native `import()` expressions that a bundler can analyze and split, and each module keeps its own dynamic-import hook. Import attributes and top-level `await` are not supported.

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

With `sharedRuntime: 'import'`, the module imports `__scriptvmRun` from `runtimeImport` (kept verbatim) instead of embedding it; each module keeps its own bytecode, scope and export callbacks. `createSharedRuntime({ runtime: 'full' })` returns the complete interpreter as an ES module. `runtime: 'auto'` assembles the union of the given `artifact.runtimeRequirements` (also available as `mergeRuntimeRequirements()`); pass the requirements of every module that imports it. A module that needs a capability the shared runtime lacks throws an error naming it before any of its code runs. This API is the basis of the planned per-module build-tool mode; see the [build-tool plugin roadmap](docs/build-tool-plugins.md).

## Build-tool plugins: protected entries

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

The same plugin is available for each host: `@momeak/script-vm-next/vite`, `/rollup`, `/webpack`, `/esbuild` and `/rspack` each export `scriptVmNext` (also the default export). Pass it in the host's `plugins` array (for webpack and Rspack, `plugins: [scriptVmNext(options)]` in the configuration as well).

`scriptVmNext({ entries?, include?, exclude?, runtime?, external?, debug?, sourcemap? })` takes over each selected disk entry when the host loads it. It calls `compile(entry, null, { format: 'esm', runtime, external, debug, sourcemap })` and hands the returned ESM code to the host as that module. Nothing is written beside the sources. `entries` lists entry files relative to the host root; `include` adds every loaded `.js`/`.mjs`/`.cjs`/`.ts`-named module matching a glob (relative to the root) or regular expression (tested on the absolute path), and `exclude` removes matches, including listed entries. Each entry is virtualized together with the dependencies the file API inlines, and every path in `watchFiles` is registered with the host watcher (esbuild receives them as `watchFiles`), so watch builds rebuild the entry when an inlined dependency or a relevant `package.json` changes. Compiled entries are cached per process by compiler version, options and input content. Other modules in the build are not changed.

`external` specifiers stay native imports written exactly as in the source, so the host resolves them: mark the same names external in the host to keep one shared instance with the rest of the application, or let the host bundle them. The plugin passes the compiler's source map to the host (`sourcemap`, default `true`).

### Per-module mode

```js
scriptVmNext({ mode: 'per-module', include: ['src/secure/**/*.js'] })
```

`mode: 'per-module'` virtualizes each selected module separately with `compileModule()` in the host's transform step, after the host's own transforms (TypeScript, JSX, define replacement), so the host resolves and links every import: protected and ordinary modules import each other, literal dynamic `import()` stays analyzable and produces chunks, and tree shaking applies to the boundaries between modules. By default all protected modules import one shared full interpreter from a virtual module (`sharedRuntime: false` embeds an assembled interpreter per module instead). Results are cached by host module id, source hash and options, so unchanged modules are not recompiled. In the Vite dev server, a protected module behaves like any other module for HMR: an ordinary module can accept its updates, and a protected module can call `import.meta.hot.accept()` itself. `external` applies only to entry mode.

### Boundaries

The entry-mode boundaries are:

- Imports inside a protected entry use the file API's Node resolution, not the host's. Host aliases, virtual modules, and plugins or loaders that transform sources (TypeScript, JSX, CSS imports) do not apply to the entry or its inlined dependencies.
- CommonJS files and `node:` builtins remain native imports that the host resolves and bundles. A host external that appears after an inlined import in the same module is rejected because it would change evaluation order; import it first.
- `pnpm test:plugins` installs the packed tarball with Vite 8.3.2, Rollup 4.68.8, webpack 5.113.0, Rspack 2.3.3 and esbuild 0.28.2 in an independent consumer. For each host it builds one fixture with and without the plugin and compares exports and side effects. It checks that an external dependency stays a single instance shared with ordinary modules and that the output still runs after relocation, and it records output bytes and build times in `artifacts/plugin-hosts.json`. It also checks an esbuild watch rebuild. `vite build --watch` is covered by the unit suite. Every host also builds the fixture in per-module mode. A Playwright test drives Vite dev HMR in Chromium.

## Babel plugin

```js
// babel.config.js
module.exports = { plugins: ['@momeak/script-vm-next/babel'] }
```

`@momeak/script-vm-next/babel` is a Babel 7 plugin (`@babel/core` is an optional peer dependency). It runs at `Program` exit, so it virtualizes the result of the preceding plugins and presets in the same pass, generates that module's source, and replaces the program with `compileModule()` output — imports, re-exports and literal dynamic imports stay native for the rest of the toolchain. Options are `runtime`, `debug` and `runtimeImport` (a shared-runtime module specifier; omitted, each module embeds its interpreter). Babel composes its source map with any upstream input map, so generated positions trace back to the original file at line granularity. It does not take `include`/`exclude`; scope it with Babel's own `overrides`/`test`.
- The plugins depend on [unplugin](https://github.com/unjs/unplugin) and need Node.js ^20.19 or >=22.12.

## CLI

After installation:

```sh
npx @momeak/script-vm-next input.js --output output.vm.js --format iife
node output.vm.js
npx @momeak/script-vm-next --help
```

The `transform` subcommand is also accepted. Options include `--format auto|iife|esm|cjs`, `--runtime auto|full` (default `auto`), `--no-bundle`, `--external module-a,module-b`, `--debug`, `--sourcemap` (writes `<output>.map`), `--strip-metadata` (omit unused metadata), and `--ai-notice [publisher]` (prepend the declaration with an optional rights holder). Compilation failures return a nonzero status with a diagnostic code and a source location when available.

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
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm test` builds and runs the compiler suite. Use `pnpm test:unit` after an existing build to avoid rebuilding it. `pnpm test:e2e` builds the playground, starts its preview server, and tests it in Chromium. Linux hosts may need `pnpm exec playwright install --with-deps chromium` to install browser system libraries.

To develop the playground:

```sh
pnpm demo:dev
```

To inspect a production build:

```sh
pnpm demo:build
pnpm demo:preview
```

The [CI workflow](.github/workflows/ci.yml) tests the compiler on Node.js 20, 22, and 24. Node.js 24 additionally runs lint, type checks, independent package consumers, and browser checks. Pages and npm release workflows require these same gates and deploy the artifacts produced by that validation run. See the [release guide](docs/releasing.md) for the remaining maintainer configuration and release process.

## Integrations and external feedback

The [order-pricing integration reference](examples/order-pricing/README.md) (Simplified Chinese) installs a tarball into an independent consumer and checks a business module through the file API and CLI. The [playground](docs/playground.md) is the project's own browser integration. These are repository-maintained examples; no verified external production adoption is currently documented.

Apache-2.0 licensing is in place. The next milestones are a verified Beta publication and real-project trials with reproducible feedback. Use the [Beta integration feedback template](https://github.com/MoMeak9/script-vm-next/issues/new/choose) to report results. See [integration evidence and feedback](docs/integrations.md) (Simplified Chinese) for scope and case-study requirements.

## Architecture and next work

Source → optional Node module bundling → Babel parsing and normalization → register-based IR → bytecode and runtime requirements → compile-time runtime assembly → output wrapping.

Start with the [documentation index](docs/README.md), which labels each document's language. The [architecture guide](docs/01-architecture-overview.md) and [tutorials](docs/00-tutorial-guide.md) are currently in Simplified Chinese; the [compatibility matrix](docs/compatibility.md) is in English. A [pinned Test262 baseline](docs/test262.md) runs the ES2015 script subset of the language suite, 10,854 test files (20,463 execution variants), on Node.js 20, 22, and 24. Further compatibility work should cover later editions, add native-versus-VM regressions, and validate real application inputs. A stable release requires evidence for its declared language scope; packaging and a playground alone do not establish language conformance.

## License

Licensed under [Apache-2.0](LICENSE); see [NOTICE](NOTICE) for attribution. Third-party code retains its own license, including the [vendored Test262 corpus](vendor/test262/LICENSE).
