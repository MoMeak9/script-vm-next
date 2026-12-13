---
doc-kind: reference
authority: supporting
---

# Class evaluation compatibility

Class definitions now execute in a private lexical scope in the current VM frame. This preserves the enclosing `this`, `arguments`, `new.target`, and `super` when evaluating heritage and computed method names, including class definitions inside arrows and suspended generators. Helpers remain private and each class evaluation owns separate captured bindings. Named classes retain their immutable inner binding and its temporal dead zone during heritage and computed-key evaluation. Per-operation strictness preserves errors for invalid property writes, deletes, and unresolved assignments inside class expressions without making the surrounding script strict.

Explicit and default derived constructors resolve `super()` from the current constructor prototype at call time. Changing `Object.setPrototypeOf(Derived, Replacement)` therefore changes the constructor that runs while preserving `new.target`, instance prototype selection, built-in internal slots, and constructor validation.

Anonymous classes receive inferred names for variable declarations, identifier assignments, binding defaults, and object properties, including computed string and symbol keys. Inference changes the observable `name` property without inventing a lexical self binding. Computed keys are converted once. Symbol names use the captured intrinsic description accessor, so redefining `Symbol.prototype.description` does not change class or method names. Names are assigned before static members are evaluated, so a static member named `name` can replace the inferred name.

Super property references capture their base before converting a computed key, cache the converted key across compound operations, and delay simple-assignment key conversion until after the right-hand side. They check derived `this` before key evaluation and reject `delete super` with `ReferenceError`.

The focused suite in `src/__tests__/class-lexical-semantics.test.ts` compares native execution with VM execution, covering successful results, exceptions, evaluation order, proxy constructors, closures, and suspension. Additional fixtures execute generated IIFE, CommonJS, and native ESM output in separate Node processes. Explicit specification fixtures cover computed-property classes with static `name` methods and super-reference evaluation order where current V8 versions diverge. ECMAScript [ClassDefinitionEvaluation](https://tc39.es/ecma262/#sec-runtime-semantics-classdefinitionevaluation) assigns the inferred name before evaluating class elements; [SuperProperty evaluation](https://tc39.es/ecma262/#sec-super-keyword-runtime-semantics-evaluation), [GetValue](https://tc39.es/ecma262/#sec-getvalue), and [PutValue](https://tc39.es/ecma262/#sec-putvalue) define the receiver, base, and key-conversion order. A production-demo browser test exercises the public compiler and isolated runner.

This change does not claim complete Test262 conformance or expand dynamic import support. Class fields, private elements, and static blocks are newer than ES2015; their existing regression suites are retained, but this change does not certify every later class feature.

## Proxy construction

On baseline `aa2153bac78101769148db60a5ef3a569aba509e` with Node 22.22.3 and V8 12.4.254.21-node.56, the [#76 probe](https://github.com/MoMeak9/script-vm-next/issues/76) returned `[1, true]` in native, auto and full execution. The default derived constructor read the wrapped `prototype` once and produced an instance with `Derived.prototype`. The earlier double-read warning was stale.

The [constructor algorithm](https://tc39.es/ecma262/#sec-ecmascript-function-objects-construct-argumentslist-newtarget) allocates the receiver in a base constructor. The existing `derivedConstructor` flag reaches [the runtime closure](../src/compiler/runtime-gen.ts), whose construct trap enters bytecode with the original new target and no preallocated receiver. A replacement object or an exception before `super()` can avoid allocation entirely. No property value is cached across constructions.

[The differential test](../src/__tests__/class-p0.test.ts) throws `RangeError` on the second `prototype` read. Each row starts with a fresh Proxy and runs twice, using either `new Wrapped()` or `Reflect.construct(Derived, [], Wrapped)`.

| Constructor | First construction | Second construction |
| --- | --- | --- |
| Default | `prototype → base`, one read | `prototype → RangeError`, two cumulative reads |
| Explicit | `before → prototype → base → after`, one read | `before → prototype → RangeError`, two cumulative reads |

In both forms the base sees `new.target === Wrapped`, and the first result has the expected prototype. These observations cover the tested base constructors. A user-defined Proxy trap may choose other behavior at runtime.

```sh
pnpm test:unit:runtimes class-p0 class-lexical-semantics class-semantics differential
```
