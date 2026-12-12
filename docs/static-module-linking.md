---
doc-kind: reference
authority: supporting
---

# Static ES module dependency linking

The Node file API automatically resolves and bundles static ES module package
imports and re-exports, including ESM-only packages. Callers do not need Babel,
a separate bundler configuration, or source rewrites:

```js
import { transform } from '@momeak/script-vm-next'
const output = transform('./entry.mjs', { format: 'esm' })
```

```js
// entry.mjs
export * from 'an-esm-package'
export { default as example } from 'an-esm-package/examples/example'
```

Package source is compiled into the VM. Resolution never imports or executes a
dependency during compilation. Bundled dependencies preserve binding identities,
live imports and exports, namespace sharing, ambiguous star-export omission,
default exports, and the existing two-phase instantiation of circular ESM graphs.
A bundle containing only inlined ESM dependencies can be moved and run after the
original sources and packages are removed.

## Resolution and module formats

- Node's native resolver chooses `node`/`import`/`default` conditions, conditional
  object order, export patterns and arrays, package `imports`, package self
  references, package boundaries, and canonical symlink identities. `require`
  conditions are not used to resolve static imports.
- `.mjs` and `type: module` JavaScript dependencies are compiled. Ambiguous `.js`
  files without an explicit package type use syntax detection; this also keeps
  the file API's existing support for local JavaScript ESM sources on Node 20.
- Local relative imports retain extension and directory-index conveniences.
  Package `exports` and `imports` targets must resolve as Node specifies and do
  not receive that fallback.
- `.cjs`, `type: commonjs`, builtins, and dependencies selected with `external`
  remain host dependencies. ESM output contains native static imports, preserving
  Node's CommonJS default export, named-export snapshots, and namespace behavior.
  Missing host exports produce native link-time errors. Direct and indirect
  re-exports of host ESM bindings use native forwarding, so subsequent writes
  remain visible through the public generated module.

The synchronous file API uses a bounded Node subprocess to resolve each module's
unique import specifiers in one batch. A source file is visited once per bundle;
modules with no static dependencies require no subprocess. The resolver has a
10-second timeout and a 4 MiB output limit. It runs no user loaders or preloads,
does not inherit `NODE_OPTIONS`, and adds no package dependency. Custom Node
loader hooks, custom CLI condition flags, and browser-specific resolution are
outside this Node resolver's scope. Browser `compileSource` remains filesystem
and subprocess free.

The file API result lists `watchFiles`: the entry, every inlined module, each
native `file:` dependency whose module type was read, and the `package.json`
files that decided package scope or package resolution. In
[entry mode](../README.md#entry-mode), the build-tool plugins register them with
the host watcher. The resolver runs in a subprocess, so paths whose absence
affected resolution (such as a nearer `node_modules` package created later) are
not observed or listed.

## Dynamic imports

The file API keeps literal `import()` requests visible to host bundlers. It
rebases relative requests from each original importer to the output directory.
When compiling in memory the reference directory is the entry directory.
Keep the same relative layout when moving the output and its lazy dependencies.
The VM passes the options argument to the native loader, including JSON import
attributes on hosts that support them. Computed relative paths undergo string
coercion in the loader, after evaluation of the options expression.

For an importer moved to another directory, literal package names are resolved
in the original package scope without evaluating them. Unresolvable requests
produce a build diagnostic. Computed bare package names in a moved module
reject at run time to avoid selecting another copy of the package. Use a
literal, an explicit URL such as `node:fs`, or the per-module mode when the
host must resolve package names dynamically. As with static imports, explicitly
preserved external specifiers retain their host resolution contract.

## Explicit boundaries

- The standalone browser source API does not provide a module loader.
- Static JSON imports are bundled when the import edge carries
  `{ type: 'json' }`. The file is parsed at compile time and becomes a module
  with one default export; an own `__proto__` key stays an own data property.
  JSON imports without the attribute, a JSON attribute on a non-JSON file, and
  other attribute types are compilation diagnostics at the original import.
  `compileModule` leaves the native import and restates the `with { … }`
  attribute for the host loader, so its output requires `target: 'es2025'`;
  the file API consumes the attribute while inlining the JSON.
- Native addons, WebAssembly, non-file URL loaders, and query/fragment module
  identities receive compilation diagnostics rather than being parsed as
  ordinary JavaScript or merged into another module identity.
- Module-level `await` and `for await...of` suspend evaluation at the host
  wrapper. The file API awaits each asynchronous dependency in native order;
  a cycle that contains module-level `await` is rejected because one synchronous
  evaluation order cannot represent it. `compileModule` keeps native cycles:
  its wrapper settles each awaited value and resumes the VM synchronously.
- `import.meta` belongs to the module that runs. File API output uses the output
  file's identity, so relative resources resolve beside the deployed output;
  inlined dependencies, whose own URL no longer exists, are rejected with their
  original position. `compileModule` uses the generated wrapper module's
  identity. `import.meta.hot` remains visible as static host syntax.
- `export *` requires analyzable inlined ESM source. Star exports from CommonJS,
  builtins, or dependencies explicitly marked `external` remain rejected; their
  export sets cannot be obtained by executing dependencies during compilation.
  Named re-exports and namespace imports are available for host dependencies.
- By default the file API uses canonical absolute file URLs for host dependencies
  (builtins use `node:`).
  This preserves nested package versions and source-relative resolution. They
  must remain at those paths when the result runs; recompile after relocating
  that dependency installation. Inlined ESM has no such path requirement.
- With `preserveExternals: true`, exact matches in `external` pass through as
  written, so the host resolves them. Entry-mode plugins enable this option.
  For example, marking `shared-state` external in both the plugin and the
  bundler lets relocated output use the destination's installed package.
  [Per-module mode](../README.md#per-module-mode) leaves all imports to the host.
- Native external modules execute before the generated VM module. The compiler
  checks source dependency order and rejects a host dependency first encountered
  after an inlined module would already have evaluated, rather than silently
  moving its side effects. Repeated dependencies and builtins are allowed; host
  imports retain their first-encounter source order even in inlined cycles.
  The check is conservative and does not assume any module body is side-effect
  free. Keep ESM dependencies in the default inlined graph for interleaved
  evaluation. Dependencies of host modules are opaque; cycles that cross back
  from a host dependency into VM source are outside this graph's guarantee.
- This change does not claim full module-namespace exotic-object conformance or
  full ES2015 conformance. It extends the existing VM module implementation.

## Automated checks

`src/__tests__/static-package-modules.test.ts` compares generated modules with
Node's native loader in fresh processes. It covers conditional package exports,
subpaths, imports and self references, patterns and array fallback, shared and
cyclic bindings, ambiguous exports, symlinks, package scopes, CommonJS interop,
explicit external ESM live forwarding, missing exports, relocation, and loader
diagnostics. `pnpm test:package` also compiles an ESM-only package through the
installed production tarball and runs the output after removing that package.
