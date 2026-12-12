---
doc-kind: reference
authority: supporting
---

# Runtime property mutations and generator completions

The compiler handles these semantics internally. Callers do not need source
rewrites, Babel configuration, or native execution of user functions.

## Property operations

Each property write, property delete, global write, and lexical-slot write carries
its source strictness in bytecode. This matters when a strict region is nested in
otherwise sloppy code, and when a compiled script is wrapped in an ESM artifact.
The generated runtime's own strictness no longer determines user property writes.

Property writes preserve the original receiver for inherited accessors and Proxy
traps, including primitive receivers. Failed writes and deletes throw `TypeError`
in strict code and preserve their normal sloppy-mode result otherwise. Nullish
bases, getter-only properties, nonextensible objects, nonconfigurable properties,
Proxy invariants, assignment results, and evaluation order follow host object
operations. Internal Reflect helpers are captured before user code executes.

## Generator resumption

A native generator wrapper retains the public generator brand and protocol. Its
private driver converts `next`, `throw`, and `return` requests into completion
records before resuming the interpreter. Bytecode control flow then handles them
in the same way as explicit return and throw statements.

This allows an interpreted `finally` block to replace an external return or throw
with `break`, `continue`, a different return, or a new exception. Pending
completions survive a yielding finalizer, nested finalizers run in order, and
iterator cleanup executes when control leaves a `for...of` loop.

For synchronous `yield*`, the interpreter passes each delegated iterator result
through its private frames as data. The public generator wrapper checks `done`
once per result. If the result is unfinished, the caller receives that same
object with `value` still unread. If it is complete, the wrapper reads `value`
and resumes the VM with the completion. The adapter also handles missing
`throw` methods and the associated iterator cleanup.

The regression cases use getters that throw on a second read of `done` or
an early read of `value`. They exercise delegated `next`, `throw` and `return`
inside nested `try` and `finally` blocks.

## Async functions and async iteration

An ordinary async function runs bytecode synchronously until it reaches an
`await` or completes. Entering a `try`, `catch` or `finally` block introduces
no suspension on its own. The host async wrapper awaits each suspended value
and resumes the interpreter with its fulfillment value or throws its rejection
back into the suspended frame. An async generator also awaits an explicit
return value within the surrounding exception handler, so a local `catch`
can handle a rejected promise.

`for await...of` prefers `Symbol.asyncIterator` and falls back to
`Symbol.iterator` if the async method is absent. It caches the iterator's
`next` method. For an async iterator it awaits the result object and passes
its `value` through unchanged. For a synchronous iterator the adapter also
awaits the result's `value`.

After a successful step, leaving the loop early runs iterator cleanup and
awaits the result of `return` when present. Continuing the same loop advances
to the next step. A failure while stepping or reading `done` or `value` does
not trigger an extra close. A throw from the loop body takes precedence over
a cleanup error. A cleanup error can replace a pending `break` or `return`.

The tests compare synchronous effects, an early microtask snapshot, the final
settlement and the event sequence in separate Node.js processes. They cover
selected thenables, queued async generator requests and delegation. Timing
relative to competing promise callbacks remains unverified for arbitrary
async generator delegation patterns and execution hosts.

## Labels

Normalization preserves every contiguous label on an ES2015 iteration statement.
Lowering attaches the complete label set to the destination loop, rather than
using a single mutable pending label. Labeled arbitrary statements support
labeled breaks while an unlabeled break still selects its nearest loop or switch.

## Regression coverage

- [Property tests](../src/__tests__/strict-property-semantics.test.ts) check
  strict and sloppy mutations, receivers, primitives, Proxy behavior and
  evaluation order across Node.js IIFE, CommonJS and ESM outputs.
- [Completion tests](../src/__tests__/completion-semantics.test.ts) compare
  external completions, nested and yielding finalizers, delegation errors,
  generator brands, queued requests, iterator closing and labels.
- [Iteration tests](../src/__tests__/async-iteration.test.ts) check synchronous
  delegation, async settlement and loop cleanup in both runtime modes. Selected
  cases also run as ES modules with a shared interpreter.
- [Browser tests](../demo/e2e/runtime-semantics.spec.ts) exercise compilation
  in the demo worker and execution under the GitHub Pages subpath.
