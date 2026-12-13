---
doc-kind: method
authority: supporting
---

# Build tool integration

**English** · [简体中文](build-tool-plugins.md) · [Options](../README.md#build-tool-plugins-protected-entries)

Vite, Rollup, webpack, Rspack and esbuild use the same [unplugin implementation](../src/plugin/unplugin.ts). Babel 7 has its own plugin. Start by [installing a local tarball](../README.md#installation).

## Choose what to compile

Suppose `main.mjs` imports `protected.mjs`, which imports `pricing.mjs`. Choose **entry** to compile the latter two together. Choose **per-module** if the bundler should resolve aliases, reload pricing independently or leave it as ordinary JavaScript.

| Decision | `entry` (default) | `per-module` |
| --- | --- | --- |
| Input | `compile()` reads the entry from disk at load time | `compileModule()` transforms the current JavaScript text |
| Scope | Entry and inlined dependencies | Each matching module separately |
| Imports | Compiler uses Node resolution. The host handles paths in `external` | Host resolves imports and manages external dependencies |
| Interpreter | Embedded per entry, assembled on demand | One shared full runtime by default. Set `sharedRuntime: false` for independent copies |
| Cache | Entry path and content hashes for all known inputs, options and version | Full host module ID, source hash, options and version |
| Verified updates | Vite and esbuild watch rebuilds | Vite dev server HMR |

Both modes select files loaded by the host. The filter combines `entries` and `include`, then applies `exclude`. In entry mode, excluding a dependency from selection still allows it to be bundled into another entry. Use `external` or per-module mode to keep resolution with the host.

## Configure your bundler

The application must already import `src/protected.mjs` directly or indirectly.

```js
// vite.config.mjs
import { scriptVmNext } from '@momeak/script-vm-next/vite'

export default {
  plugins: [scriptVmNext({ entries: ['src/protected.mjs'] })],
}
```

For another bundler, import the default export from the corresponding package path and add `scriptVmNext(options)` to the existing plugin list.

| Tool | Import from | Where to put the plugin |
| --- | --- | --- |
| Vite | `@momeak/script-vm-next/vite` | `vite.config.mjs` |
| Rollup | `@momeak/script-vm-next/rollup` | `rollup.config.mjs` |
| webpack | `@momeak/script-vm-next/webpack` | `webpack.config.mjs` |
| Rspack | `@momeak/script-vm-next/rspack` | `rspack.config.mjs` |
| esbuild | `@momeak/script-vm-next/esbuild` | `build()` or `context()` options |

```js
// Let the host provide one shared-state instance to the app and protected entry.
const options = { entries: ['src/protected.mjs'], external: ['shared-state'] }
```

```js
// Alternatively, let the bundler load both modules and share one interpreter.
const options = { mode: 'per-module', include: ['src/protected.mjs', 'src/pricing.mjs'] }
```

The [deployment target](../README.md#deployment-target) defaults to `es2022`. It checks the syntax of emitted modules and shared runtimes. If the output requires a newer edition, the build fails and identifies the construct. Changing the target invalidates relevant caches. It does not transpile application source.

See the [executable configurations](../scripts/plugin-hosts/run.mjs) for webpack and Rspack ESM output, external dependencies and esbuild watch mode. In entry mode place host imports before inlined dependencies to preserve side effect order. Check the [linking limits](static-module-linking.md).

## Babel 7

Scope the [Babel plugin](../src/plugin/babel.ts) with overrides. It reads the AST at Program exit, including previous transforms. Supply `runtimeImport` to reuse a module produced by `createSharedRuntime()`. Otherwise each module embeds its own interpreter.

```js
// babel.config.cjs
module.exports = {
  sourceMaps: true,
  overrides: [{ test: './src/protected.mjs', plugins: ['@momeak/script-vm-next/babel'] }],
}
```

With source maps enabled, Babel composes locations in the current AST with bytecode instruction positions. An upstream map can trace back to the original file if earlier transforms preserved those locations. Interpreter and wrapper code have no mappings. VM error stacks still show generated positions.

## Verify the integration

Run these commands from the repository root. The first test builds the library used by the package and browser checks.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
pnpm test:package
pnpm test:plugins
pnpm exec playwright install chromium
pnpm test:e2e demo/e2e/plugin-hmr.spec.ts
```

- [Vite tests](../src/__tests__/vite-plugin.test.ts) compare exports and side effects, check watch invalidation and recover from dependency errors. [Browser tests](../demo/e2e/plugin-hmr.spec.ts) check self-accepted updates and parent acceptance without reloading unrelated modules.
- [Module tests](../src/__tests__/compile-module.test.ts) compare native ESM binding and evaluation order. [Runtime tests](../src/__tests__/shared-runtime.test.ts) verify independent state and reject missing capabilities.
- [Source maps](../src/__tests__/sourcemap.test.ts) and [Babel tests](../src/__tests__/babel-plugin.test.ts) check instruction positions, transform order and upstream maps.
- Package checks install a tarball in an independent project. The [five-host suite](../scripts/test-plugins.mjs) records the sizes and times of native, entry and per-module builds in `artifacts/plugin-hosts.json`. Single runs vary by machine. For the full merge history see [issue #48](https://github.com/MoMeak9/script-vm-next/issues/48).

## Limits

`compileModule()` keeps native import paths, star exports, `import.meta` and dynamic imports. The host handles import options and top-level await in ESM. JSON import attributes in a preserved wrapper require an ES2025 target. Check [compatibility](compatibility.md#modules-and-execution-hosts) for cycles, loader requirements and early binding access.

A bundler may request the shared interpreter before all protected modules are known. The plugin uses `full` for this case. For a known batch, the [shared runtime API](runtime-assembly.md#sharing-an-interpreter-between-modules) can build an `auto` runtime from the combined requirements. Output inherits host privileges. The examples document repository tests and do not establish adoption in external production systems.
