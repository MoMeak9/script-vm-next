---
doc-kind: testing
authority: primary
authority-id: testing.acceptance
---

# Production acceptance

`pnpm test:acceptance` checks the **packed release**, not the source tree: it takes the current `dist/` build, packs the npm tarball, installs it in a clean consumer, and runs one representative application through every public entry point, the five host bundlers and a browser matrix. Every execution is compared with the same fixture run natively. The command writes a machine-readable report to `artifacts/acceptance.json`.

This page records the acceptance method for issue #73. It is separate from the [Test262 gate](test262.md): Test262 measures language semantics, while this check measures deployment behavior, entry-point equivalence and regression budgets for a real application shape. Passing both does not prove compatibility for arbitrary code; the [compatibility matrix](compatibility.md) remains the authority for supported behavior.

```sh
pnpm build
pnpm test:acceptance                                   # Chromium; all other entries
pnpm test:acceptance -- --browsers=chromium,firefox,webkit --require-gates
pnpm test:acceptance -- --node-only                    # APIs, CLI and Babel only
```

| Option | Effect |
| --- | --- |
| `--browsers=…` | Playwright engines to run. Default `chromium`; CI runs Chromium, Firefox and WebKit. |
| `--node-only` | Skip host bundlers, browsers and the HMR regression. |
| `--skip-bundlers` / `--skip-browser` / `--skip-e2e` | Skip one leg while keeping the rest. |
| `--repeats=N` | Fresh-process samples for cold start and hot execution. Default 5. |
| `--require-gates` | Require the Test262 and module reports from the same compiler version, with zero failures/skips. |
| `--out=…` | Report path. Default `artifacts/acceptance.json`. |

The consumer installs only the tarball plus pinned tooling. The run never reuses the repository's `node_modules` for the package under test, and `NODE_PATH` is cleared. The tarball hash, byte size and file count are recorded.

## Representative application

[`examples/acceptance-app`](../examples/acceptance-app/README.md) is original, rights-cleared Apache-2.0 code authored for this repository; no third-party application is included. It is plain ES modules and is never transpiled before the compiler sees it:

- asynchronous request race with `Promise.race` and `Promise.allSettled` rejection;
- nested arrow callbacks, object spread and `Object.entries` aggregation;
- class fields, a private field, a static counter and a getter;
- a live-binding import cycle (`cycle-a.mjs` ↔ `cycle-b.mjs`);
- a literal dynamic import chunk (`lazy.mjs`).

`native.mjs` runs the original modules as the control, and `expected.json` is its committed result. `expected-standalone.json` is the subset used by the source API and Babel entries, which cannot carry the import graph.

## Entry matrix

| Entry | What is compiled | What is verified |
| --- | --- | --- |
| Source API (`compileSource`) | `standalone/source-case.js` | Default auto runtime, bytecode, execution and global result. |
| File API (`compile`) | The entry and its static module graph | Bundled ESM, source map round-trip, lazy import preserved, watch files. |
| Module API (`compileModule` + `createSharedRuntime`) | Every module, including the lazy chunk | One shared interpreter for seven modules, per-module bytecode, cycle and dynamic chunk execution. |
| CLI | The entry file | Installed `script-vm-next` binary produces an executable ESM file. |
| Babel plugin | `standalone/module-case.mjs` | Virtualized output keeps its exports and source map. |
| Vite, Rollup, webpack, Rspack, esbuild — entry mode | The entry graph | Each host rebuilds the same result and keeps business functions in bytecode. |
| Vite, Rollup, webpack, Rspack, esbuild — per-module mode | All seven modules | Each host virtualizes 7/7 modules and executes the cycle and lazy chunk. |
| Browser (Chromium, Firefox, WebKit) | Shared-runtime module graph | Native ESM deployment under a strict CSP, relocated paths, cache-busted URLs and the minified copy. |

The file API leaves a literal dynamic import to the host loader, so its lazy chunk stays native by design; the module API and the per-module bundler modes compile that chunk and prove it has bytecode. TypeScript and JSX are **not** accepted directly: the host must transform them before the compiler or plugin, as documented in the [README](../README.md#per-module-mode). Ordinary JavaScript needs no pre-transpilation.

## Behaviors and deployment targets

| Behavior | Check |
| --- | --- |
| Default selection | Auto runtime assembly unless `runtime: 'full'` is requested; both execute the same result. |
| Business-code protection | No emitted program contains a verbatim business function body or an absolute source path. Requested source maps intentionally embed the original sources for debugging, so the check covers the program, not the optional map. |
| Explicit direct-only mode | Proposed in issue #68, not public in this release; the report records that the option is currently ignored and lists the gap instead of claiming support. |
| Minification | The file-API output is minified with esbuild and still matches the native result. |
| Deployment target | ES2020, ES2022 and ES2025 targets execute; the app's minimum is ES2020 because it keeps async functions and a literal dynamic import. A lower target fails closed with `UNSUPPORTED_FEATURE`. |
| Source maps | A known original line/column round-trips through the written `.map`; the Babel entry also maps. Interpreter frames remain intentionally unmapped. |
| Release metadata | `stripMetadata` removes internal and initialized local slot names and absolute paths, and reduces size. `aiNotice` is opt-in and does not appear by default. |
| Diagnostics | A parse error reports the original filename, one-based line and column through the public error fields. |
| Cache invalidation and relocation | Browser pages load under `/deploy/v1` and `/deploy/v2`, the second through a versioned `main.mjs?cache=2` URL; both execute. |
| CSP | Pages are served with `default-src 'none'; script-src 'self'`; any `eval`/`Function` dependence would fail the page. |
| HMR | The existing [Vite HMR browser regression](../demo/e2e/plugin-hmr.spec.ts) runs as part of acceptance and is reported separately. HMR is verified on the Vite dev server only. |

## Metrics and budgets

Compile, cold-start and hot-execution metrics record their sample count, all samples, minimum, median, p90 and maximum; size and memory metrics are single measurements. Cold start and hot execution use fresh Node processes; hot execution imports once and times repeated synchronous `compute()` calls inside one process. Peak RSS comes from `process.resourceUsage().maxRSS`. The report records the Node/V8 version, OS, CPU model, core count and total memory, plus each browser's reported version and each pinned bundler and Babel version, so measurements are attributable.

| Metric | Budget |
| --- | --- |
| File-API bundle compile median | ≤ 10 s |
| Seven-module shared-runtime compile median | ≤ 10 s |
| VM cold start median (fresh process, no compile) | ≤ 3 s |
| VM hot compute median (per call, 500 calls) | ≤ 25 ms |
| VM peak RSS | ≤ 512 MiB |
| File-API bundle size | ≤ 2 MB |
| Shared-runtime module graph size | ≤ 2 MB |
| gzip ratio of the file bundle | ≤ 0.5 |
| Shared interpreter copies | exactly 1 |
| Lazy chunk bytecode | > 0 instructions |
| Host bundlers reporting | all 5 |
| Browser engines reporting | all requested |

The budgets are regression ceilings for this representative project, chosen with headroom for CI scheduling noise; they are not performance claims about other applications. A budget or assertion failure makes the command exit non-zero. A documented gap (currently only the unimplemented #68 direct-only option) yields `passed-with-documented-gaps` and a `gaps` entry rather than being hidden.

## Release correspondence

The report names the compiler version and tarball hash. With `--require-gates`, the script also reads `artifacts/test262/report.json` and `artifacts/test262/module-report.json` and fails unless they name the same compiler version and vendor revision, contain no path filter, cover both script entries and both runtimes (or all four module modes and both runtimes), match the manifest's recorded file/variant (or case/evaluation) denominators, and have zero failures, skips and timeouts. CI runs the script/async gate, the module gate and production acceptance in the same job, so the [READMEs](../README.md), [compatibility matrix](compatibility.md) and gate reports describe one release (`0.2.0-beta.1` at the time of writing).

## Limits

- The fixture is repository-maintained; it is not verified external production adoption. External cases follow the [integration evidence rules](integrations.md).
- Only the listed browser engines and host versions are checked; other versions may behave differently.
- HMR is checked only with Vite, and only in Chromium via the dedicated regression.
- Runtime exception stacks do not report original source positions; source maps cover bytecode instruction starts for debuggers and tooling and, when requested, intentionally embed the original sources. This is a documented compatibility boundary, not a passing claim.
- Direct-only compilation (`syntax: 'vm-only'`) from issue #68 is not implemented; the default auto path still virtualizes every business function.
