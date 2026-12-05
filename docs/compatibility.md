---
doc-kind: reference
authority: primary
authority-id: reference.compatibility
---

# JavaScript compatibility

This document records the compiler's current test coverage and known limitations. **ES6 means ES2015**; async functions, optional chaining, and private fields belong to later editions. A feature's presence in Babel's parser or in the compiler is not proof of runtime conformance.

## Reading the matrix

- **Regression-covered**: focused tests compare selected native and VM observations, or check a specific representation invariant. The claim applies to those cases only.
- **Example-covered**: existing tests exercise representative cases. Full semantics and edge cases have not been established.
- **Known gap**: a supported-looking input can behave differently from native JavaScript. Check the limitation before using that feature.
- **Rejected**: the compiler reports an error for the identified case.

These categories can overlap: a feature can have useful test coverage and still have a known gap. No row implies full standards conformance. Untested combinations remain unverified. Standard-library objects such as `Map`, `Set`, `Promise`, and `Symbol` are provided by the execution host, not by a compiler polyfill layer.

## Automatic compatibility handling

Pass ordinary JavaScript to the existing API or CLI. The compiler lowers supported constructs and embeds its runtime helpers automatically; consumers do not need to rewrite source, configure Babel, or add a transpilation build step. Helpers use private bindings so user variables named `Object`, `Array`, or compiler-like temporary names do not replace them. This preserves the tested behavior while keeping user program bodies in the VM; it does not fall back to executing original source with `eval`.

The default `runtime: 'auto'` assembles only the interpreter instructions and helper dependencies required by all compiled functions. `runtime: 'full'` retains the complete interpreter for diagnosis. Both modes use the same bytecode; selecting the full runtime does not add language support or remove any limits documented here. See [runtime assembly](runtime-assembly.md).

Unsupported dependency-linking cases still produce a compiler error. Host built-ins remain a runtime requirement, and uncovered semantics are not a promise of compatibility. The known limits below belong to this library's implementation backlog.

## ES2015 and earlier

| Feature / semantic boundary | Status and evidence | Remaining boundary |
| --- | --- | --- |
| Numeric literals and constant serialization | Regression-covered: [constant tests](../src/__tests__/constant-semantics.test.ts) cover non-finite numbers, negative zero, and preservation of primitive constants. | Representation checks do not establish all arithmetic semantics. |
| Calls, property access, compound assignment, and updates | Regression-covered: [expression tests](../src/__tests__/expression-semantics.test.ts) compare selected evaluation-order and numeric-conversion cases. | Uncovered operator combinations and exotic object coercions remain unverified. |
| `var`, functions, and closures | [Function environment regressions](../src/__tests__/function-environment-semantics.test.ts) cover private named-expression bindings, block-function initialization and strict scoping, Annex B cases, and inferred names. | Full declaration instantiation and Annex B conformance remain broader than the focused tests; direct `eval` is still unsupported semantically. |
| `let` / `const`, TDZ, and block scope | Example-covered: runtime tests exercise shadowing, TDZ reads, const reassignment, per-iteration capture, and fresh catch bindings. | All declaration forms, nested scopes, and interactions with parameter initialization are not yet verified. |
| Arrow functions | Example-covered: runtime tests exercise lexical `this`, `arguments`, `super`, and `new.target`. | Interaction with all surrounding strict-mode and class contexts remains unverified. |
| Default parameters, rest parameters, and parameter destructuring | [Parameter regressions](../src/__tests__/parameter-semantics.test.ts) cover left-to-right initialization, TDZ, separate body/default environments, rest, metadata, and eager generator parameter initialization. Function environment regressions cover named self bindings and mutable/live `arguments` bindings. | Direct `eval` interactions and exhaustive function reflection remain outside this guarantee. |
| Object destructuring | [Iterator regressions](../src/__tests__/iterator-semantics.test.ts) cover object coercion, computed keys and defaults; nested declaration and assignment patterns use the same internal lowering. | Not every proxy/getter combination has been tested. Object rest is ES2018 and has additional computed/symbol-key cases in this suite. |
| Array destructuring | Iterator regressions cover `Set`, strings, custom iterators, generators, holes, rest, nested patterns, lazy stepping, TDZ, assignment return values, and closing on normal/abrupt completion. | The coverage is focused rather than exhaustive. Arbitrary combinations of nested control flow and host iterator side effects still require broader conformance testing. |
| Call / array / constructor spread | Iterator and expression regressions cover iterable consumption, rejection of noniterable array-like inputs, shadowed globals, argument/receiver order, and independence from `Symbol.isConcatSpreadable`. | Broader proxy/coercion and abrupt-completion combinations remain unverified. Object spread belongs to ES2018. |
| `for...of` and iterator closing | Iterator and [runtime regressions](../src/__tests__/runtime-semantics.test.ts) cover per-iteration bindings, `break`, `continue`, labeled exits, return/throw cleanup, finally completion, and generator cancellation. | Focused cases do not establish every nested label, exception and generator protocol combination. |
| `for...in` | Iterator regressions cover inherited enumerable keys, nonenumerable shadowing, and deletion during enumeration using an internal host iterator. | Host enumeration follows the execution engine; unusual proxy/prototype mutation combinations remain unverified. |
| Classes, inheritance, and `super` | Class and [class lexical regressions](../src/__tests__/class-lexical-semantics.test.ts) cover dynamic superclass lookup, lexical computed keys/heritage, `this`/`arguments`/`new.target`, suspension, strict regions, class TDZ, inferred names, built-in subclasses, and super references. | [Class semantics](class-lexical-semantics.md) documents specification-oracle cases where native engines differ. Fields/private elements belong to ES2022 and retain their separate limits below; full class conformance is not claimed. |
| Generators, `yield`, and `yield*` | [Completion regressions](../src/__tests__/completion-semantics.test.ts) cover external return/throw, finally overrides, yielding/nested cleanup, delegation errors, raw iterator-result identity and lazy value access, and generator brands. | Layered native delegation can still read an unfinished delegate result's `done` getter more than once; see [runtime completion limits](runtime-completions.md). Full injected-exception/delegation conformance remains unestablished. |
| Object methods, getters, setters, and computed properties | [Object regressions](../src/__tests__/object-semantics.test.ts) cover method `super`, receiver/home-object behavior, nonconstructability, names, descriptor merging, prototype setters, computed data properties, coercion order, and private intrinsics. The production playground also runs these features. | [Object semantics](es2015-object-semantics.md) records the tested scope and four explicit ECMA-262 2025 specification oracles where native engines differ. This is not exhaustive object conformance. |
| Regular expression literals | Invalid patterns and flags are early `SyntaxError`s at compile time ([core tests](../src/__tests__/core.test.ts)). | Validation uses the compiling host's `RegExp`. Syntax newer than that host (for example duplicate named groups or pattern modifiers when compiling on Node.js 22) is rejected even if the execution host supports it; compile on a host at least as new as the regular expression syntax you use. |
| Template literals and tagged templates | [Template regressions](../src/__tests__/template-semantics.test.ts) cover string-hint substitution coercion, Symbol rejection, per-site object identity, frozen cooked/raw arrays and descriptors, invalid tagged escapes, receiver/order, and shadowed globals. | This is targeted ES2015 coverage; all parser escape cases and cross-realm behavior have not been audited. |
| `if`, loops, labels, `switch`, and exceptions | Runtime and completion regressions cover branches, fallthrough, lexical switch bindings, multi-label loops and arbitrary statements, and `try/catch/finally` with abrupt completions. | All nested abrupt-completion combinations remain broader than the focused regression coverage. |
| `new`, `new.target`, `instanceof`, `in`, `delete`, and RegExp literals | Example-covered: runtime tests exercise selected forms. | Exhaustive construction, reflection, and strict-mode behavior are not established. |
| Strict-mode ordinary-function `this` | Runtime regressions cover undefined/null/primitive receivers, strict preservation, sloppy boxing/global substitution, and module strictness. | Full function and `arguments` reflection is a separate remaining boundary. |
| Unresolved identifier reads | Runtime regressions cover `ReferenceError` on absent bindings, valid `typeof missing`, lexical TDZ under `typeof`, and strict versus sloppy global writes. | Complete host-global/environment semantics, including direct `eval`, are not implemented. |
| `arguments` reflection and parameter aliasing | [Arguments regressions](../src/__tests__/arguments-semantics.test.ts) cover mapped simple parameters, duplicates, descriptor changes, deletion, freezing, `callee`, iteration, and native unmapped strict/non-simple objects. | Mapped objects use a Proxy: their virtual `Symbol.toStringTag` read differs from native Arguments, as documented in [function environments](function-environments.md). Full exotic-object equivalence is not claimed. |
| Strict-mode property mutation | [Strict property regressions](../src/__tests__/strict-property-semantics.test.ts) cover writes/deletes, frozen/nonextensible objects, primitives, receivers, proxies, and actual IIFE/CJS/ESM outputs. Strictness is carried per instruction. | These tests establish selected mutation and evaluation-order cases, not exhaustive object/proxy conformance. |
| Direct `eval` | **Rejected** at compile time with `UNSUPPORTED_FEATURE` and the call's position. Out of scope by decision. | Host evaluation cannot access VM bindings, so an unshadowed `eval(...)` call is not compiled. A shadowed `eval` binding is an ordinary call. |
| Indirect `eval` and the `Function` constructor | Not intercepted: `(0, eval)(code)`, `eval?.(code)`, `globalThis.eval(code)` and `Function(...)` evaluate in the host's global scope. | Code evaluated this way runs natively, outside the VM, and sees host globals rather than VM bindings. Dynamic source execution is not a compatibility fallback. |
| Proper tail calls | **Out of scope** by decision. | Deep recursion consumes host stack as in engines without tail-call elimination. |
| `debugger` | Implemented as a no-op; covered by runtime tests. | Does not pause execution in a native debugger. |
| `with` | [With regressions](../src/__tests__/with-semantics.test.ts) cover object reads/writes, method receivers, `Symbol.unscopables`, nested statements, closures that outlive the statement, `typeof`/`delete`/compound/update operators, `var` initializers, primitive boxing, and Proxy trap order. Strict code rejects `with` at parse time. | References follow the ECMA-262 Object Environment Record order, which differs from V8 when a binding disappears or appears during an operation (see the specification-oracle tests). The `arguments` identifier is not routed through the object. Code inside `with` pays a runtime helper call per reference. |

## ES2016 and later

| Edition / feature | Status and evidence | Remaining boundary |
| --- | --- | --- |
| ES2016 exponentiation (`**`, `**=`) | Regression-covered for selected numeric cases in [expression tests](../src/__tests__/expression-semantics.test.ts), including BigInt operations from ES2020. | All coercion and exceptional combinations are not established. |
| ES2017 `async` / `await` | Example-covered: runtime tests exercise awaited results and exceptions. | Promise/microtask ordering and all thenable interactions are not audited. |
| ES2018 async generators and `for await...of` | Example-covered: runtime and complex tests exercise async delegation and async iterator closing on `break`. | Async-from-sync adaptation and all abrupt-closing paths remain unverified. |
| ES2018 object rest/spread | Example-covered: runtime and complex tests exercise object copies and destructuring rest. | Symbol keys, descriptors, and all getter side effects are not established. |
| ES2020 optional chaining and nullish coalescing | Example-covered: runtime tests exercise property access, calls, and nullish fallbacks. | All receiver/evaluation-order combinations and interactions with surrounding expressions require further checks. |
| ES2020 BigInt | Example-covered for literals; expression regressions cover selected updates and exponentiation. | Full operator/coercion coverage is not claimed. Host BigInt support is required. |
| ES2020 dynamic `import()` | Syntax compilation is covered by a runtime test. | Runtime import loading is not validated by that test; resolution is relative to generated output, not original source files. |
| ES2022 public fields and static blocks | Example-covered: runtime tests exercise initialization and declaration order. | All inheritance, field-definition, and descriptor rules remain unverified. |
| ES2022 private fields, methods, and accessors | Example-covered in runtime tests; [private-field regressions](../src/__tests__/private-field-semantics.test.ts) exercise selected compound assignments, updates, and access ordering. | Known gaps remain in repeated receiver evaluation for private-method calls, automatic binding of extracted private methods, nested-class private-name shadowing, and callable private fields. Full inheritance and `super` behavior remain unverified. |

Unlisted ES2016+ syntax and APIs are not part of a general compatibility promise. In particular, the presence of `await` support does not establish top-level-await module semantics.

## Modules and execution hosts

| Boundary | Status and evidence | Constraint |
| --- | --- | --- |
| Local ESM imports/exports and live bindings | [Module regressions](../src/__tests__/module-semantics.test.ts) cover selected mutable exports, imports, and re-export behavior; [module tests](../src/__tests__/modules.test.ts) cover basic bundling. | This is a local bundler and wrapper, not a complete implementation of the ECMAScript module loader. |
| Circular local ESM dependencies | [Module compatibility regressions](../src/__tests__/module-compatibility.test.ts) cover two-phase instantiation, hoisted function exports, lexical TDZ, `var`, live namespaces, cycle-safe star resolution, and depth-first single evaluation. | Applies to bundled local ESM. CommonJS cycles remain rejected; mixed external/native-loader cycles are not supported. |
| Destructuring writes to exported bindings | Module regressions cover declarations, assignment expressions, loop targets, callbacks observing intermediate updates, and partially completed writes before exceptions. | Generated setter references notify each binding update internally; callers do not need to split assignments. Wider nested/proxy combinations remain unverified. |
| `export *` from a package module | [Package module regressions](../src/__tests__/static-package-modules.test.ts) cover ESM package star exports, cycles, live bindings and ambiguity after dependency source is bundled into the VM. | CommonJS, builtin and explicitly external star exports still require unsupported export-name discovery and are rejected. |
| Static package ESM imports | Node import resolution handles package exports/imports, conditions, self references and symlinks; ESM source is bundled without executing dependencies during compilation. | CommonJS/builtin/explicit externals use native static imports. Graphs whose native/VM evaluation order cannot be preserved are rejected. See [static linking](static-module-linking.md) for loader, relocation and mixed-cycle limits. |
| Local CommonJS modules | Example-covered by module tests. | Full Node.js resolution/cache/interoperability is not established; CommonJS cycles remain explicitly rejected. |
| IIFE / ESM / CJS output | Existing runtime, module, and CLI tests exercise the wrappers. | All three formats belong to the Node file API. The source API and playground accept standalone scripts and emit IIFEs only. |
| Cross-format ESM input | The [order-pricing integration reference](../examples/order-pricing/README.md) uses ESM input with ESM output. | The current pipeline selects the input parser and bundling path by output format. ESM imports/exports passed with `format: 'cjs'` or `'iife'` are rejected with `SYNTAX_ERROR`; these options do not provide general ESM-to-CJS/IIFE conversion. |
| `compileSource` and browser compilation | The `@momeak/script-vm-next/core` entry compiles source text without filesystem access or input execution. Package consumers and the browser playground exercise the entry point. | Static imports/exports and `import.meta` are not Script grammar and fail as parse-stage `SYNTAX_ERROR`s; dynamic `import()` and unbound CommonJS globals are rejected as `UNSUPPORTED_MODULE`. Browser bundlers should use the `core` entry rather than the Node root entry. |
| Browser playground execution | Generated IIFEs run in a separate worker inside an opaque-origin sandbox iframe, with a network-denying policy, bounded output, and stop/timeout behavior. | No DOM, module loader, or persistent application runtime is supplied. These runner controls are separate from the generated program and do not travel with downloaded code. |
| Host globals and built-ins | The generated interpreter uses the execution host. | It is not a sandbox. Untrusted code requires separate isolation and resource limits. |

## Validation and release gates

`pnpm test` builds the library and runs Vitest; `pnpm test:unit` reuses an existing build. The [differential helper](../src/__tests__/differential.ts) runs synchronous source and generated code in fresh native VM contexts, captures structured-cloneable results, console observations, and exception names, and applies an execution deadline. It is a targeted regression tool: it does not compare every possible side effect or asynchronous scheduling behavior. Fixtures with uncloneable log values fail the harness rather than count as equivalent program errors. Module tests run separate Node processes with the native ESM loader to avoid Vitest's import transformations changing the reference behavior.

An older host engine is not always a correct oracle. Node 20.20.2's native derived constructor checks `this` too early for `try { return; } finally { super(); }`; Node 22/24 and the specification complete `finally` first. That regression asserts the specification result for compiled code on every supported Node version, without skipping VM execution.

The [CI workflow](../.github/workflows/ci.yml) defines compiler checks on Node.js 20, 22, and 24 with pnpm 10.34.6, a frozen lockfile, and dependency lifecycle scripts disabled. Node.js 24 also runs lint, type checks, independent tarball-consumer tests, and Chromium playground tests. The shared validation workflow gates both Pages deployment and npm release. Development uses Node.js 20.19+, 22.13+, or 24 to meet the build and lint tools' requirements. A workflow definition is not evidence of a successful run: use the MR checks for the result on each Node version.

Before claiming a broader compatibility level:

1. Add native-versus-VM regression cases for each known mismatch, including results, exceptions, and observable evaluation order.
2. Resolve the documented common-language gaps or reject unsupported forms with actionable diagnostics. Today, not all known gaps are detected at compile time.
3. Expand the [pinned Test262 baseline](test262.md), which currently runs 231 selected ES2015 files / 451 execution variants on Node.js 20, 22, and 24. Every case in that scope passes; cases found failing in the future are listed as pending fixes, and the baseline is not the complete upstream suite. Every selected case must pass without skips.
4. Validate representative application code and the installed npm tarball in separate consumers.

The reliability work fixes specific regressions and records these limits. Packaging, the source API, and the playground make the compiler easier to consume and inspect; they do not complete every ES2015 feature or establish general production readiness. Registry publication and Pages availability must be verified through their separate release/deployment results. See the [release guide](releasing.md) and [playground guide](playground.md).
