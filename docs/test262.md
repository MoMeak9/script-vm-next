---
doc-kind: testing
authority: primary
authority-id: testing.test262
---

# Pinned Test262 release gate

This repository runs a **selected, pinned Test262 gate**, not the full upstream suite. Passing this gate does not establish complete ES2015 or ES2016+ compatibility. The native-versus-VM regression tests, package consumers, and browser tests remain separate checks.

The manifest pins **15,478 files**: **10,854 ES2015 script cases**, **4,254 asynchronous ES2016+ script cases**, **289 ES2015 module cases**, **70 module fixtures** and **11 harness files**. The script/async entry runs **28,839 execution variants per runtime**: the original 20,463 ES2015 variants plus 8,376 async variants. CI executes every variant with both **`auto` and `full` runtime assembly**, for **57,678 VM executions per Node version**, on Node.js **20, 22, and 24**. The module entry separately runs native, file-bundled, mixed and per-module-graph comparisons. There are **no allowed failures or skips** in any promised entry. A failed assertion, incorrect negative-test phase, timeout, integrity mismatch, unsupported execution requirement, or a selection whose file/variant counts differ from the manifest's recorded denominators fails the command.

```sh
pnpm build
pnpm test:test262            # runner self-tests, then script + async in both runtimes
pnpm test:test262:modules    # pinned module gate: native, bundled, mixed, per-module graph
```

`test:test262` first runs 31 tests of the runner and its failure paths, then executes the corpus in both runtime modes. The commands use local files only and never download tests. They write detailed results, declared features, strict/sloppy mode, runtime mode, edition, entry point, failure engine, compiler version and revision to `artifacts/test262/report.json` and `artifacts/test262/module-report.json`. Each report records the full Node, V8, Unicode and ICU versions, the upstream revision, selection notes, execution entry, filters, timeouts and per-entry/per-edition denominators. CI uploads a separate report set for each Node version, including failed runs when a report was produced. [Production acceptance](acceptance.md) with `--require-gates` refuses gate reports that name a different compiler version or contain failures, skips or timeouts.

For a focused local rerun after building:

```sh
node scripts/test262/run.mjs --runtime=auto
node scripts/test262/run.mjs --runtime=full --path=expressions/class/elements
node scripts/test262/module-gate.mjs --mode=mixed --runtime=auto --path=module-code/instn-iee-iee-cycle.js
```

Omitting the runtime flag, or passing `--runtime=both`, selects both runtimes. `--path` is a substring filter over pinned paths; a filter that matches nothing fails instead of reporting a trivially green run. Unknown arguments and repeated `--runtime`, `--mode` or `--workers` flags fail instead of silently selecting a different selection; `--path` may repeat to select the union.


## Provenance and integrity

- Upstream: [tc39/test262](https://github.com/tc39/test262).
- Pinned revision: [`7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd`](https://github.com/tc39/test262/tree/7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd).
- Exact paths and SHA-256 digests: [`vendor/test262/manifest.json`](../vendor/test262/manifest.json).
- Original BSD license: [`vendor/test262/LICENSE`](../vendor/test262/LICENSE).
- Tests and harness files are copied **without modification**, retaining upstream copyright notices. The project's own license declaration does not replace the Test262 license.

The runner verifies every vendored file before starting and refuses unpinned harness includes or paths outside the corpus. Vendored tests are not included in the published npm tarball. Git review protects the manifest; the checksums detect accidental edits, not a malicious change to both a fixture and its manifest.

## Selected scope

Selection is explicit in the manifest; the runner does not discover or silently filter tests based on what passes. The manifest holds the ES2015 script subset of `test/language`, chosen with the same rules as the [coverage audit](#es2015-coverage-audit): every `features` label is ES2015 or earlier, and module, async, `CanBlock*`, `non-deterministic` and `$262` cases are excluded, as are the out-of-scope `tail-call-optimization`, `cross-realm` and `caller` features. Both strict and non-strict variants run unless upstream flags specify otherwise.

| Upstream directory | Files |
| --- | ---: |
| `language/arguments-object` | 159 |
| `language/asi` | 102 |
| `language/block-scope` | 108 |
| `language/comments` | 20 |
| `language/computed-property-names` | 48 |
| `language/destructuring` | 17 |
| `language/directive-prologue` | 56 |
| `language/eval-code` | 46 |
| `language/expressions` | 5,152 |
| `language/function-code` | 208 |
| `language/future-reserved-words` | 55 |
| `language/global-code` | 23 |
| `language/identifier-resolution` | 12 |
| `language/identifiers` | 207 |
| `language/keywords` | 25 |
| `language/line-terminators` | 32 |
| `language/literals` | 244 |
| `language/punctuators` | 11 |
| `language/reserved-words` | 26 |
| `language/rest-parameters` | 11 |
| `language/source-text` | 1 |
| `language/statementList` | 40 |
| `language/statements` | 4,094 |
| `language/types` | 106 |
| `language/white-space` | 51 |

Selection follows upstream `features` labels, so cases that use later syntax without a label are included when they pass. About 110 `async`/`await` syntax tests are in this group. Cases that call the `Function` constructor are included too: it evaluates in the host's global scope and is not rejected (see the [compatibility matrix](compatibility.md)).

Three further groups of in-scope files are left out on purpose, and none of them is counted as passing:

| Group | Files | Reason |
| --- | ---: | --- |
| Native-oracle disagreements | 197 | The runner checks each case natively first. These cases fail natively on at least one supported Node version (20, 22 or 24), mostly `with` compound assignments, early errors inside direct `eval`, and Node 20's global-declaration and derived-constructor behavior, so they cannot gate the VM. |
| Direct `eval` | 534 | Direct `eval` is out of scope and rejected at compile time; see the [compatibility matrix](compatibility.md). |
| Indirect `eval` of top-level lexical bindings | 2 | `eval-code/indirect/lex-env-heritage.js` and `var-env-global-lex-non-strict.js` expect script-level `let`/`const` to be visible to host-evaluated code; the VM keeps them private by design. |

Modules, agents, `$262` hooks and the rest of the upstream suite remain outside the script entry. Browser Test262 execution is also outside this runner's scope. Existing browser regression tests still run in CI.

### Asynchronous ES2016+ script entry

The `async-script` entry selects Test262 cases with the `async` flag whose feature labels are in the issue-#61–#65/#71 priority set: async functions and async iteration, class fields/private methods/static blocks, object rest/spread, optional chaining, nullish coalescing, logical assignment, BigInt, exponentiation, optional catch binding, numeric separators, destructuring, generators, and the ES2015 mechanics they build on. It excludes cases that need a module loader (`dynamic-import`, `import.meta`, top-level await, import attributes, source-phase/defer imports), host facilities (`Intl`, `Atomics`, `SharedArrayBuffer`, `$262`, host GC hooks), decorators, explicit resource management, iterator helpers and set methods. It also excludes any test whose body contains a direct `eval` call: direct eval is rejected at compile time by design. The selection is explicit and deterministic in `scripts/test262/vendor.mjs`; exclusions are counted in the manifest and report.

| Edition | Files | Variants (auto + full) |
| --- | ---: | ---: |
| ES2017 | 224 | 798 |
| ES2018 | 2,800 | 11,034 |
| ES2020 | 6 | 24 |
| ES2022 | 1,224 | 4,896 |

Async cases use the Test262 `$DONE`/`print` protocol. The runner provides `print` and `$DONE`, accepts `Test262:AsyncTestComplete` or `Test262:AsyncTestFailure:…`, fails on a missing completion (timeout), duplicate completion, synchronous throw, or unhandled rejection, and drains queued microtasks before judging. The native oracle and the VM program run the same protocol in fresh realms. Microtask order is asserted by the upstream tests themselves and by the seeded differential suite.

### Module entry

The `module` entry selects the **289** ES2015 module cases from `module-code`, `import` and `export` whose native oracle passes on every supported Node version, plus their **70** relative fixtures. Five ES2015 module cases are excluded because their native oracle fails on at least one supported Node version; the exact paths are in `scripts/test262/vendor.mjs` and in each module report. The per-module graph entry excludes one further star-export-cycle case, `instn-star-iee-single-cycle-same-name.js`: compiling that graph module-by-module creates a generated named-export validation import that Node's linker rejects, while the bundled and mixed entries pass it. The exclusion is recorded in the report, not converted into a skip.

The module gate runs every case through four entries:

| Entry | What runs | Negative expectations |
| --- | --- | --- |
| `native` | Node imports the original case and fixtures. | Parse/early/resolution failures and runtime exceptions must match the expected constructor. |
| `bundled` | The file API bundles the case graph into one ES module; both `auto` and `full` runtimes. | Parse/early/resolution must fail during compilation; runtime negatives must throw the expected constructor. |
| `mixed` | `compileModule` compiles the case; fixtures stay native ESM. Both runtimes. | Parse/early must fail at compile; resolution may fail at host link; runtime negatives at run time. |
| `graph` | `compileModule` compiles every module in the case's relative dependency closure. Both runtimes. | Same as `mixed`; the star-export-cycle case above is excluded. |

In total the module gate performs **2,021 evaluations** (289 native, 578 bundled, 578 mixed, 576 graph). Reports list the mode, runtime, case edition and failure category separately.

### Initial audit and resolved exclusions

A broader audit against compiler base `c634222` evaluated **231 files / 451 variants**: 429 passed and 22 failed. Twelve files were kept outside the baseline until their fixes landed: the `fn-name-*` NamedEvaluation cases in `statements/let` and `statements/const`, `statements/let/block-local-closure-set-before-initialization.js`, and `expressions/tagged-template/template-object-frozen-strict.js`. All twelve now pass in both runtimes and belong to the corpus, so `selection.pendingSemanticFixes` is empty. A case that fails in the future goes back on that list, with its exact path and mismatch recorded here in the same review; it is never converted into a skip.

## Execution model

1. Read frontmatter execution fields: `flags`, `includes`, `features`, and `negative.phase/type`. Descriptions and specification quotations are not executed. The parser accepts scalar execution values, inline lists, block lists, and the conventional negative-test mapping used by the pinned corpus; malformed or ambiguous execution metadata fails closed.
2. Schedule sloppy/strict variants according to Test262 flags, once for each selected runtime mode. `raw` uses the source without harness or an injected strict directive. Async-flagged script cases use the asynchronous protocol; module-flagged cases belong to the module gate. Unsupported agent requirements are reported explicitly as skips and make the gate command fail; they are never counted as passes. Feature labels are recorded and drive the reported edition denominator, not a silent pass/fail suppression.
3. Load the unmodified official `sta.js`, `assert.js`, and requested harness includes into a fresh Node VM realm. Harness failures always fail the case and cannot satisfy runtime-negative expectations. Async cases additionally get host `print`/`$DONE` functions; the official `doneprintHandle.js` is not needed because the host provides the same protocol directly.
4. Run the native source as an oracle/harness sanity check, then compile the **test program** through the built `compileSource` public API with the explicit selected `runtime` option and execute the emitted VM program in another fresh realm. Harness helpers stay native, as they do in an ordinary Test262 host; the actual tested syntax runs through the compiler.
5. Parse/early negatives require a parse-stage `SYNTAX_ERROR` with the expected underlying constructor name. A later unsupported-feature/compiler error cannot pass as a parse negative. Runtime negatives require the exact expected exception constructor from the test realm; matching an error's text or `name` is insufficient. Invalid emitted JavaScript cannot satisfy a runtime-negative expectation.
6. Enforce a one-second execution limit per script (including the async completion deadline) and a thirty-second wall-clock deadline per variant, including compilation; the deadline only absorbs scheduling and garbage-collection pauses on busy runners. One reusable worker per spare CPU (at least two) provides isolation from compiler stalls, and each worker is replaced after 500 variants to bound memory growth. A full local run of both runtimes takes about three to four minutes on ten cores. On GitHub's four-core runners the Node 20 and 22 jobs completed in about 10-11 minutes end to end, and the Node 24 package/browser job in about 17 minutes; the workflow allows 60 minutes for the Node matrix and 75 minutes for the package/browser job. The expanded script/async selection and the separate module gate fit without sharding; `--runtime=auto|full` and `--path` remain available for a split. Timed-out/crashed workers are terminated and replaced so the remaining results are still reported. Each variant gets fresh execution realms; no test globals are shared.

Node VM contexts and workers are test isolation/resource controls, not a security sandbox for arbitrary untrusted tests. Only the reviewed, pinned upstream corpus is executed.

The runner's own tests exercise assertion failure, false parse-negative matches, missing/wrong runtime exceptions, same-name fake errors, harness errors, invalid emitted syntax, strict modes, explicit runtime selection/forwarding, metadata conflicts, fixture tampering, missing includes, timeouts, worker crashes/reuse, realm separation, async `$DONE` completion/failure/timeout/double completion/unhandled rejection, entry filtering, rerun filters, failure taxonomy, module closure resolution and per-mode negative judging.

## ES2015 coverage audit

`pnpm test:test262:audit --root=<checkout>` measures how much of the ES2015 language suite passes. It is a diagnostic, not a gate: test failures never change its exit status; only invalid arguments or an unusable checkout do. It never downloads tests: pass a local Test262 checkout, for example a sparse checkout of `test/language` and `harness` at the pinned revision.

```sh
pnpm build
pnpm test:test262:audit --root=../test262 [--dir=test/language] [--runtime=auto|full|both] [--out=report.json] [--workers=N]
```

- **Selection.** A file qualifies when every `features` label is ES2015 or earlier. Module directories and `module`, `async`, `CanBlock*` and `non-deterministic` flags are excluded, as are `$262` host hooks and the out-of-scope `tail-call-optimization`, `cross-realm` and `caller` features. The report counts every exclusion by reason.
- **Verdicts.** Metadata parsing, worker isolation and pass/fail rules are the same as the baseline runner's.
- **Classification.** A failure detected by the native oracle is reported as `native-oracle`, not as a VM defect. VM failures are grouped by whether the test body depends on `with`, `eval` or `Function`, or on none of them (`core`).
- **Report.** The default output is `artifacts/test262/audit.json`. It has the same summary fields as the baseline report, plus `excluded` and `classification`.

With the default worker count (one fewer than the CPU count), a few regular-expression cases close to the one-second execution limit can time out under load: `literals/regexp/S7.8.5_A1.1_T2.js`, `S7.8.5_A1.4_T2.js`, `S7.8.5_A2.1_T2.js` and `S7.8.5_A2.4_T2.js` loop over many code points, and all pass when run with fewer workers. Rerun with fewer `--workers` before treating a timeout as a defect.

## ES2015 module audit

`pnpm test:test262:modules:audit --root=<checkout> [--out=report.json] [--workers=N]` audits the `module`-flagged ES2015 cases in `module-code/`, `import/` and `export/` against a local checkout the same non-gating way. The pinned, gating module entry is `pnpm test:test262:modules` above; this audit remains available for evaluating a new upstream revision. Each case is imported natively first as the oracle, then compiled through the Node file API to a bundled ES module and imported in a separate Node process with the Test262 harness loaded as global scripts.

The module directories are first copied under a temporary `"type": "module"` package. Upstream cases are `.js` files that Node would otherwise load as CommonJS when they contain no `import` or `export`. With the copy, both the oracle and the bundler treat every case and fixture as an ES module. For the VM, parse and early negatives must fail compilation at the parse stage with the expected error, and resolution negatives at the parse or bundle stage; an error raised only when the output runs does not count. Runtime negatives must throw an error whose constructor has the expected name; this is weaker than the script runner's identity check because the oracle and the program run in separate processes. Async module tests are excluded. The report defaults to `artifacts/test262/module-audit.json`.

## Updating the corpus

1. Check out the exact upstream revision in a separate directory and review new tests and their feature requirements.
2. Run `node scripts/test262/vendor.mjs --source=<checkout>`. The command verifies the checkout's git `HEAD` against the pinned revision and refuses a different one, then applies the explicit selection rules above, copies every selected test, module fixture and requested harness file byte-for-byte, and rewrites `vendor/test262/manifest.json` with SHA-256 digests, entry points, edition labels and recorded denominators. For the pinned revision it refuses a vendored file that differs from the checkout; after bumping the revision constant it refreshes every selected file and the license from the verified checkout. A revision update must refresh every selected file and the license from that revision, rather than mixing revisions under one label.
3. Run `pnpm build && pnpm test:test262 && pnpm test:test262:modules` on the supported Node matrix. Inspect both native and VM failures. Do not convert failing assertions into skips or change upstream expectations to make CI pass. A newly failing case goes back to an attributed exclusion with its exact path; it is never silently dropped.
4. Update the scope tables, counts, exclusion paths and provenance together. A wider selection gives more evidence; it does not by itself justify a full compatibility claim.

## Seeded differential suite

`src/__tests__/es2016-differential.test.ts` complements the fixed corpus with seeded programs that combine the issue-#61–#65 lowerings and VM-created objects from #71. Each seed is compared with native execution under both `auto` and `full` runtimes, covering values, class and private-brand behavior, own-property descriptors, own-key order, iteration counts and async event order. Failures print the seed and fixture so the smallest counterexample can be replayed and then pinned as a fixed regression.
