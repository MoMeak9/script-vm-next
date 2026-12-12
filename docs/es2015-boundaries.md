---
doc-kind: reference
authority: supporting
relations: supports: reference.compatibility;
---

# ES2015 boundary audit

This page records the ES2015 boundary decisions tracked by [issue #71](https://github.com/MoMeak9/script-vm-next/issues/71). Each area states the smallest case, the native or specification expectation, the observed VM result, the product decision, and where the regression lives. It is an audit record, not a claim that the compiler implements all of ES2015; the [compatibility matrix](compatibility.md) remains the summary.

The regression suite is [`src/__tests__/es2015-boundaries.test.ts`](../src/__tests__/es2015-boundaries.test.ts). The earlier `with` regression is in [`src/__tests__/with-semantics.test.ts`](../src/__tests__/with-semantics.test.ts).

## Dynamic source

| Case | Native / specification | VM result | Decision |
| --- | --- | --- | --- |
| `eval("…")` as an identifier callee, including `(eval)(…)` | Direct eval: the evaluated code uses the caller's lexical and variable environment. | Compile-time `UNSUPPORTED_FEATURE` at the call position, including inside arrows, methods, classes, strict functions and modules. | Reject. The VM cannot expose its private slots and closure environments to host-evaluated code. The diagnostic points callers to indirect eval for global code. |
| `(0, eval)(…)`, `var e = eval; e(…)`, `eval.call`, `Reflect.apply(eval, …)`, `globalThis["ev" + "al"](…)` | Indirect eval runs in the global environment. | Same result as native. Function-local `var`, `let` and declarations are not visible (`typeof` is `"undefined"`); host globals are visible and writable. | Leave on the host. This is intentionally outside VM protection. |
| `Function("…")`, `new Function("…")` | The constructed function closes over the global environment. | Same as native; it cannot see VM locals. | Leave on the host. |
| Strictness | An indirect eval is non-strict unless its own source begins with `"use strict"`; the caller's strictness does not propagate. | Same as native, including `typeof this` and a strict function's `this === undefined`. | No special handling. |
| A shadowed, aliased, optional or computed callee such as `eval?.()`, `(condition ? eval : other)()` or an object method named `eval` | These are not direct eval. | Compiled as ordinary calls and executed against the resolved value. | Only a syntactic identifier callee is rejected. A call whose callee is computed at runtime cannot be classified statically and is not rewritten. |
| Host with dynamic code generation disabled (`codeGeneration: { strings: false }`, CSP) | `eval` and the `Function` constructor throw `EvalError`. | `EvalError` propagates unchanged. | No fallback to a compiler-side evaluator. |

Dynamic source therefore has one explicit boundary: direct eval is rejected; every other form is host code and is neither virtualized nor protected. Deployments that rely on source protection must not expose `eval` or the `Function` constructor to the VM, or must rely on the host policy (CSP or `codeGeneration.strings: false`). Compiling and executing dynamic source inside the VM is out of scope; indirect eval is never used as a substitute for direct eval.

## Proper tail calls

ECMA-262 requires a tail-position call in strict code to reuse the caller's frame. The VM does not implement proper tail calls: each call enters another host interpreter frame.

| Case | Specification | VM result | Decision |
| --- | --- | --- | --- |
| Strict self-recursion `return n === 0 ? 0 : f(n - 1)` at depth 500 | 0, with constant stack | 0 with the default `auto` runtime. Full-runtime builds use more host frames per VM call and can overflow at this depth. | Ordinary calls remain supported within the host stack. The boundary depends on runtime mode, host and call shape. |
| The same call at depth 5,000 | 0 (tail call) | `RangeError: Maximum call stack size exceeded` | Known limitation. No trampoline or frame reuse is implemented. |
| Strict mutual recursion at depth 5,000 | Tail calls on both sides | `RangeError` | Same limitation. |
| `try { return f(n - 1) } finally { … }` | A call in a `finally`-guarded `try` is not a tail call; it must consume a frame. | `RangeError` at depth 5,000 | Correct per specification, and also bounded by the host stack. |
| `return 1 + f(n - 1)` | Not a tail call. | `RangeError` at depth 5,000 | Correct per specification. |

The specification expectation and the VM result are recorded separately because V8 also overflows on deep strict tail recursion; a native `RangeError` is not evidence that the VM is conformant. The [Test262 baseline](test262.md) already excludes proper tail calls. Deployments that rely on recursive tail calls must rewrite them as loops or an explicit trampoline until frame reuse is implemented; the current practical recursion depth is roughly 500–1,000 interpreter calls under the `auto` runtime and varies by runtime mode, host and call shape.

## Script global environment

A compiled script shares the host global object but keeps its top-level lexical declarations in the VM environment.

| Case | Native classic scripts | VM scripts | Decision |
| --- | --- | --- | --- |
| Compiled script reads `let` / `const` / `class` declared by an earlier native script | Visible and assignable subject to the binding kind. | Matches, including `const` write errors and `typeof`. | Supported through host lexical lookup (see the restricted-host note below). |
| Native script reads `var` / function declared by a compiled script | Global object properties. | Matches. | Supported; declarations use the host global object. |
| Native script reads `let` / `const` / `class` declared by a compiled script | Global lexical environment. | `typeof` is `"undefined"`; the binding is private to the VM. | Deliberate limitation: script output exposes only `var` and function declarations. |
| Two compiled scripts with the same top-level `let` / `const` / `class` name | A later classic script throws `SyntaxError` for the duplicate lexical declaration. | Both evaluate; neither sees the other's binding. | Follows from the same limitation. Shared state must use `globalThis`, an imported module, or one compiled program. |
| Lexical declaration colliding with a non-configurable global property | `SyntaxError` (restricted global property). | `SyntaxError` with the same message. | Matches. |
| Lexical declaration colliding with a configurable global property | The lexical binding is created and shadows the property. | Matches; the property keeps its value. | Matches. |
| Top-level TDZ (`globalThis.x = missing; let missing = 1`) | `ReferenceError`. | `ReferenceError`. | Matches within one script. |
| Host with dynamic evaluation disabled | Host lexical bindings are not discoverable without a dynamic lookup. | `typeof hostLet` is `"undefined"`; global object properties still resolve. | Documented restricted-host behavior. Keep shared values on the global object when the host blocks dynamic evaluation. |

`with` adds an object environment between the statement and the function bindings. The VM previously kept `arguments` out of that environment, so `with ({ arguments: 42 }) { arguments }` returned the function's arguments object. [The fix](../src/compiler/frontend.ts) routes `arguments` through the with object when it resolves outside the statement, using a fallback callback marked with lexical `arguments` semantics; a function declared inside the `with` body keeps its own arguments object. Reads, writes, updates, `typeof`, `delete`, calls and the receiver of a resolved method are covered in `with-semantics.test.ts`, including nested `with` statements and arrows.

## Object reflection

| Case | Native | VM | Decision |
| --- | --- | --- | --- |
| `Function.prototype.toString.call(fn)` | The original source text. | A generated wrapper such as `function () { 'use strict'; return entry(this, arguments, new.target); }`. | Deliberate: retaining source text would defeat source protection. Tools that parse function source must not expect original text. |
| Source text in the emitted program | Not applicable. | Function bodies are bytecode. Default metadata may retain local names; `stripMetadata: true` removes unused local names. The declared function name stays because it is observable. String constants remain program data. | Use `stripMetadata` for release builds and keep the full artifact private. |
| `Object.prototype.toString.call(arguments)` for sloppy mapped arguments | `"[object Arguments]"` via an internal slot. | `"[object Arguments]"`. | Preserved. |
| `arguments[Symbol.toStringTag]` for sloppy mapped arguments | `undefined` (no property). | `"Arguments"`. | Deliberate trade-off: a Proxy cannot carry the native arguments internal slot, so the tag is exposed to keep `Object.prototype.toString` correct. Strict/unmapped arguments use a native arguments object and return `undefined`. |
| Generator prototypes and tags | `[object Generator]`, `[object GeneratorFunction]`, `Symbol.toStringTag` `"Generator"`, `Object.getPrototypeOf(iterator) === generator.prototype`. | Matches. | Covered by differential tests. |
| Async function and async generator tags | `AsyncFunction`, `AsyncGeneratorFunction`, `AsyncGenerator`. | Matches. | Covered by differential tests. |
| Host-created functions and generators passed into the VM, and VM values passed out | Callable and iterable across the realm boundary. | Matches; realm identity follows the host, so cross-realm `instanceof` is false exactly as for native values. | No wrapper identity is hidden. |

The interpreter keeps the private bindings its algorithms need; it does not store the original function body for reflection. Source protection is therefore about the emitted program and metadata, not about rewriting `Function.prototype.toString`.

## Built-in library

Host built-ins operate on VM-created values; the VM does not ship a standard-library polyfill.

- **[Differential tests](../src/__tests__/es2015-boundaries.test.ts)** cover array callbacks (`map`, `filter`, `reduce`, `sort`, `from`), iterables and generators, `Map`/`Set`, object enumeration and copying, `JSON`, `Symbol`, `Number`, `Math`, `Proxy` traps, `Reflect`, frozen objects, bound functions, `RegExp` replacement callbacks, typed arrays, `Error`, `Date` and property-key reflection. They compare native and VM observations.
- **Async built-ins** (`Promise.resolve`, `Promise.all`, `for await…of`, async generator iteration) are compared through the [async differential harness](../src/__tests__/async-differential.ts), which also records microtask event order.
- **[Deployment target](compatibility.md#deployment-target)** reports a static baseline of host built-ins the generated interpreter may read (`Promise`, `BigInt`, `Symbol.asyncIterator`, and the interpreter baseline). That report describes host requirements; it does not supply or polyfill them.
- **Not established by this audit:** locale/ICU behavior, host-specific extensions, exact `Error.stack` formatting, and complete semantics of every standard method. Those remain host behavior unless a differential test names them.

## Decision summary

| Area | Decision | Affected deployments | Regression |
| --- | --- | --- | --- |
| Direct eval | Rejected at compile time; indirect eval and `Function` are host code | Source protection must also control host dynamic evaluation | `core.test.ts`, boundary tests |
| Proper tail calls | Not implemented; stack-bounded recursion only | Rewrite deep strict tail recursion as a loop or trampoline | Boundary tests, Test262 exclusion |
| Script lexical bindings | Private per compiled script; only `var`/function declarations shared | Use `globalThis` or module linking for shared state | Boundary tests |
| `with` and `arguments` | Object environment now shadows `arguments`; fixed | No source change needed | `with-semantics.test.ts` |
| Mapped arguments tag | Expose `"Arguments"` to keep the built-in tag correct | Code reading the tag directly sees a VM-specific value | Boundary tests |
| Function source text | Return a generated wrapper; never original source | Do not depend on `Function.prototype.toString` for original text | `runtime-semantics.test.ts`, boundary tests |
| Built-ins | Host-provided; differential coverage for VM-created values | Check the `environment` report and the host runtime | Boundary tests, async differential |

This audit distinguishes the boundaries it records from completing ES2015: fixes above are tracked by their regression tests, while the limitations remain visible here and in the [compatibility matrix](compatibility.md).
