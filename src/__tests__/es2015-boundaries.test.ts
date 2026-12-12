import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { compileModule, compileSource, CompileError } from '../index'
import { expectAsyncEquivalent } from './async-differential'
import { expectEquivalent } from './differential'

function compiledCode(source: string): string {
  return compileSource(source).code
}

function runInContext(code: string, setup: Record<string, unknown> = {}, options?: vm.CreateContextOptions) {
  const context = vm.createContext(setup, options)
  try {
    vm.runInContext(code, context)
    return { value: structuredClone(context.__result) }
  } catch (error) {
    return { error: (error as Error).name }
  }
}

function nativeAndCompiled(source: string, setup: Record<string, unknown> = {}, options?: vm.CreateContextOptions) {
  return {
    native: runInContext(source, setup, options),
    compiled: runInContext(compiledCode(source), setup, options),
  }
}

describe('dynamic source boundaries', () => {
  it('rejects syntactically direct eval in scripts, nested functions and modules', () => {
    const sources = [
      'var result = eval("1")',
      'function f() { return eval("1") }',
      'var f = () => eval("1")',
      'var object = { method() { return eval("1") } }',
      'class C { method() { return eval("1") } }',
      '"use strict"; function f() { return eval("1") }',
    ]
    for (const source of sources) {
      let error: unknown
      try {
        compileSource(source, { filename: 'dynamic.js' })
      } catch (caught) {
        error = caught
      }
      expect(error, source).toBeInstanceOf(CompileError)
      expect(error).toMatchObject({ code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename: 'dynamic.js' })
      expect((error as CompileError).message).toMatch(/Direct eval/)
    }
    expect(() => compileModule('export const value = eval("1")', { filename: 'module.mjs' }))
      .toThrow(/Direct eval/)
  })

  it('runs indirect, aliased and constructed source in the host global environment', () => {
    expectEquivalent(`
      function f() {
        var localVar = 1;
        let localLet = 2;
        function localFunction() {}
        var alias = eval;
        return [
          (0, eval)("typeof localVar"),
          alias("typeof localLet"),
          eval.call(null, "typeof localFunction"),
          Reflect.apply(eval, null, ["typeof localVar"]),
          globalThis["ev" + "al"]("typeof localLet"),
          Function("return typeof localVar")(),
          (true ? eval : alias)("1 + 1"),
          1 + 1,
        ];
      }
      globalThis.hostBinding = 'host';
      globalThis.__result = f();
    `)
  })

  it('keeps strictness inside the evaluated source and not the VM caller', () => {
    expectEquivalent(`
      function caller() {
        "use strict";
        var strictEval = eval;
        return [
          strictEval("typeof this"),
          strictEval("\\"use strict\\"; typeof this"),
          strictEval("\\"use strict\\"; (function () { return this === undefined })()"),
          Function("return typeof this")(),
        ];
      }
      globalThis.__result = caller();
    `)
  })

  it('does not let direct-eval detection claim aliased, optional or shadowed calls', () => {
    expectEquivalent(`
      function shadow(eval) { return eval("x") }
      function optional() { var local = 1; return eval?.("typeof local") }
      var object = { eval: function (value) { return "method:" + value } };
      globalThis.__result = [
        shadow(function (value) { return "shadow:" + value }),
        optional(),
        object.eval("x"),
        typeof eval,
      ];
    `)
  })

  it('propagates a host that disables dynamic code generation', () => {
    const options = { codeGeneration: { strings: false } }
    const source = `
      function f() {
        var alias = eval;
        var results = [];
        try { alias("1") } catch (error) { results.push(error.name) }
        try { Function("return 1") } catch (error) { results.push(error.name) }
        return results;
      }
      globalThis.__result = f();
    `
    expect(nativeAndCompiled(source, {}, options)).toEqual({
      native: { value: ['EvalError', 'EvalError'] },
      compiled: { value: ['EvalError', 'EvalError'] },
    })
  })
})

describe('proper tail calls', () => {
  it('executes bounded tail, mutual, finally and non-tail recursion', () => {
    expectEquivalent(`
      function self(n) { return n === 0 ? 0 : self(n - 1) }
      function even(n) { return n === 0 ? true : odd(n - 1) }
      function odd(n) { return n === 0 ? false : even(n - 1) }
      function guarded(n) { try { return n === 0 ? 0 : guarded(n - 1) } finally {} }
      function nonTail(n) { return n === 0 ? 0 : 1 + nonTail(n - 1) }
      globalThis.__result = [self(500), even(500), guarded(500), nonTail(500)];
    `, { runtime: 'auto' })
  })

  it('still consumes the host stack for strict tail-position recursion', () => {
    // ECMA-262 14.10.1 requires a tail call in strict code to reuse the
    // caller's frame, so the specification result is 0 at every depth. V8 does
    // not implement proper tail calls, and neither does this VM. The probe
    // records the VM boundary rather than treating a host RangeError as
    // conformance; see docs/es2015-boundaries.md.
    const source = `
      "use strict";
      function self(n) { return n === 0 ? 0 : self(n - 1) }
      function even(n) { return n === 0 ? true : odd(n - 1) }
      function odd(n) { return n === 0 ? false : even(n - 1) }
      function guarded(n) { try { return n === 0 ? 0 : self(n - 1) } finally {} }
      function nonTail(n) { return n === 0 ? 0 : 1 + nonTail(n - 1) }
      function capture(run) { try { return run() } catch (error) { return error.name } }
      globalThis.__result = [
        capture(function () { return self(5000) }),
        capture(function () { return even(5000) }),
        capture(function () { return guarded(5000) }),
        capture(function () { return nonTail(5000) }),
      ];
    `
    const { compiled } = nativeAndCompiled(source)
    expect(compiled).toEqual({ value: ['RangeError', 'RangeError', 'RangeError', 'RangeError'] })
  })
})

describe('script global environment', () => {
  it('reads native global lexical bindings from compiled scripts', () => {
    const context = vm.createContext({})
    vm.runInContext('let hostLet = 1; const hostConst = 2; class HostClass {}', context)
    vm.runInContext(compiledCode(`
      globalThis.__result = [hostLet, hostConst, typeof HostClass, (hostLet = 3), hostLet];
    `), context)
    expect(context.__result).toEqual([1, 2, 'function', 3, 3])
  })

  it('publishes only var and function declarations to later native scripts', () => {
    const context = vm.createContext({})
    vm.runInContext(compiledCode(`
      var sharedVar = 1;
      function sharedFunction() { return 2 }
      let sharedLet = 3;
      const sharedConst = 4;
      class SharedClass {}
    `), context)
    vm.runInContext(`
      globalThis.__result = [typeof sharedVar, sharedFunction(), typeof sharedLet, typeof sharedConst, typeof SharedClass];
    `, context)
    expect(context.__result).toEqual(['number', 2, 'undefined', 'undefined', 'undefined'])
  })

  it('keeps top-level lexical bindings private to each compiled script', () => {
    const context = vm.createContext({})
    vm.runInContext(compiledCode('let local = 1; const fixed = 2; class Local {}'), context)
    // Native classic scripts share one global lexical environment; compiled
    // scripts do not. Redeclaration is therefore allowed instead of throwing
    // the native SyntaxError. This is a documented product limitation.
    expect(() => vm.runInContext(compiledCode('let local = 3; const fixed = 4; class Local {}'), context)).not.toThrow()
    vm.runInContext(compiledCode(`
      globalThis.__result = [typeof local, typeof fixed, typeof Local];
    `), context)
    expect(context.__result).toEqual(['undefined', 'undefined', 'undefined'])

    const nativeContext = vm.createContext({})
    vm.runInContext('let local = 1', nativeContext)
    expect(() => vm.runInContext('let local = 2', nativeContext)).toThrow(/already been declared/)
  })

  it('checks restricted global properties and TDZ inside a compiled script', () => {
    const prelude = "Object.defineProperty(globalThis, 'fixed', { value: 10, configurable: false, writable: true, enumerable: true })"
    const context = vm.createContext({})
    vm.runInContext(prelude, context)
    expect(() => vm.runInContext(compiledCode('let fixed = 20'), context)).toThrow(/already been declared/)

    const nativeContext = vm.createContext({})
    vm.runInContext(prelude, nativeContext)
    expect(() => vm.runInContext('let fixed = 20', nativeContext)).toThrow(/already been declared/)

    const configurable = vm.createContext({})
    vm.runInContext("Object.defineProperty(globalThis, 'value', { value: 10, configurable: true, writable: true })", configurable)
    vm.runInContext(compiledCode('let value = 20; globalThis.__result = [value, globalThis.value]'), configurable)
    expect(configurable.__result).toEqual([20, 10])

    expect(runInContext(compiledCode('globalThis.__result = missing; let missing = 1'))).toEqual({ error: 'ReferenceError' })
  })

  it('resolves arguments through with objects and keeps nested function arguments', () => {
    expectEquivalent(`
      function f(a) {
        var object = { arguments: function () { return [this === object, arguments.length] } };
        var results;
        with (object) { results = [arguments(1, 2), typeof arguments]; }
        with ({ arguments: 42 }) { results.push(arguments, (() => arguments)(), (function () { return arguments.length })(7, 8)); }
        return results;
      }
      globalThis.__result = f(9);
    `)
  })
})

describe('object reflection', () => {
  it('does not expose business function bodies through source text', () => {
    const source = `
      function markerName_XYZ(value) {
        var sensitive_abcd = value * 31 + 7;
        return sensitive_abcd;
      }
      globalThis.__result = markerName_XYZ(2);
    `
    const generated = compileSource(source).code
    const stripped = compileSource(source, { stripMetadata: true }).code
    const text = runInContext(compiledCode(`
      function markerName_XYZ(value) {
        var sensitive_abcd = value * 31 + 7;
        return sensitive_abcd;
      }
      globalThis.__result = Function.prototype.toString.call(markerName_XYZ);
    `))
    expect(text).toMatchObject({ value: expect.stringContaining('entry(this, arguments') })
    expect(text.value).not.toContain('sensitive_abcd')
    expect(text.value).not.toContain('value * 31')
    expect(generated).not.toContain('value * 31')
    expect(stripped).not.toContain('sensitive_abcd')
    expect(stripped).not.toContain('value * 31')
    // The declared name stays: a global function name is observable.
    expect(stripped).toContain('markerName_XYZ')
  })

  it('reports mapped arguments as Arguments while exposing a readable tag', () => {
    const source = `
      function sloppy(a) { a = 2; return [arguments[0], Object.prototype.toString.call(arguments), arguments[Symbol.toStringTag]]; }
      function strict(a) { "use strict"; return [arguments[0], Object.prototype.toString.call(arguments), arguments[Symbol.toStringTag]]; }
      globalThis.__result = [sloppy(1), strict(1)];
    `
    // Native arguments have an internal slot but no @@toStringTag property.
    // A Proxy cannot carry that internal slot, so mapped arguments expose the
    // tag to keep Object.prototype.toString correct. This is a deliberate
    // trade-off recorded in docs/es2015-boundaries.md.
    expect(nativeAndCompiled(source)).toEqual({
      native: { value: [[2, '[object Arguments]', undefined], [1, '[object Arguments]', undefined]] },
      compiled: { value: [[2, '[object Arguments]', 'Arguments'], [1, '[object Arguments]', undefined]] },
    })
  })

  it('preserves generator, async function and async generator identity', () => {
    expectEquivalent(`
      function* generator() { yield 1 }
      async function asyncFunction() {}
      async function* asyncGenerator() { yield 1 }
      var iterator = generator();
      var asyncIterator = asyncGenerator();
      globalThis.__result = [
        Object.prototype.toString.call(generator),
        Object.prototype.toString.call(iterator),
        iterator[Symbol.toStringTag],
        Object.getPrototypeOf(iterator) === generator.prototype,
        Object.prototype.toString.call(asyncFunction),
        Object.prototype.toString.call(asyncGenerator),
        Object.prototype.toString.call(asyncIterator),
        asyncFunction[Symbol.toStringTag],
        asyncGenerator[Symbol.toStringTag],
      ];
    `)
  })

  it('interoperates with host-created functions and generators across realms', () => {
    function hostFunction(value: number) {
      return value * 3
    }
    function* hostGenerator() {
      yield 'host'
    }
    const hostGeneratorObject = hostGenerator()
    const context = vm.createContext({ hostFunction, hostGeneratorObject })
    vm.runInContext(compiledCode(`
      function* localGenerator() { yield 1; yield 2 }
      globalThis.localGeneratorObject = localGenerator();
      globalThis.__result = [
        hostFunction(2),
        Object.prototype.toString.call(hostFunction),
        hostGeneratorObject.next(),
        typeof hostGeneratorObject.next,
        Object.prototype.toString.call(hostGeneratorObject),
      ];
    `), context)
    expect(context.__result).toEqual([6, '[object Function]', { value: 'host', done: false }, 'function', '[object Generator]'])
    expect(context.localGeneratorObject.next()).toEqual({ value: 1, done: false })
    expect(context.localGeneratorObject.next()).toEqual({ value: 2, done: false })
    expect(context.localGeneratorObject.next()).toEqual({ value: undefined, done: true })
    expect(Object.prototype.toString.call(context.localGeneratorObject)).toBe('[object Generator]')
  })
})

describe('built-in library differential', () => {
  it('operates on VM-created callbacks, iterables, keys and traps', () => {
    expectEquivalent(`
      const double = value => value * 2;
      const isEven = value => value % 2 === 0;
      const object = { b: 2, a: 1, [Symbol('s')]: 4, nested: { x: 1 } };
      const map = new Map([[object, 'object'], [double, 'function']]);
      const set = new Set([1, 2, 2, 3]);
      function* numbers() { yield 1; yield 2; yield 3; }
      const proxied = new Proxy({ value: 1 }, {
        get(target, key, receiver) { return key === 'value' ? target[key] + 1 : Reflect.get(target, key, receiver); },
        has(target, key) { return key === 'extra' || Reflect.has(target, key); },
      });
      const bound = function (a, b) { return this.base + a + b; }.bind({ base: 10 }, 1);
      globalThis.__result = [
        [1, 2, 3].map(double),
        [1, 2, 3].filter(isEven),
        [1, 2, 3].reduce((sum, value) => sum + value, 0),
        [3, 1, 2].sort((left, right) => left - right),
        Array.from(numbers()),
        [...numbers()],
        [...new Set('aab')],
        Object.keys(object),
        Object.entries(object).map(([key, value]) => [key, typeof value]),
        Object.assign({}, object).nested === object.nested,
        JSON.stringify({ a: [1, undefined, function () {}], b: 2 }),
        JSON.parse('{"a":[1,2]}').a,
        String(Symbol('x')),
        Number.isNaN(NaN) && Number.isInteger(3),
        Math.max(...[1, 9, 3]),
        map.get(object),
        map.get(double),
        set.size,
        proxied.value,
        'extra' in proxied,
        Object.isFrozen(Object.freeze({ x: 1 })),
        bound(2),
        'abc'.replace(/b/, match => match.toUpperCase()),
        Array.from({ length: 3 }, (_, index) => index * 2),
        new Uint8Array([1, 2, 3]).map(value => value + 1).join(','),
        new Error('boom').name,
        new TypeError('boom') instanceof Error,
        Object.prototype.toString.call(new Date(0)),
        Reflect.ownKeys({ a: 1 }).length,
      ];
    `)
  })

  it('settles promises and async iteration with VM callbacks', () => {
    expectAsyncEquivalent(`
      async function* values() { yield 1; yield 2; }
      async function run() {
        const collected = [];
        for await (const value of values()) collected.push(value);
        const mapped = await Promise.all([1, 2, 3].map(async value => value * 2));
        return [collected, mapped, await Promise.resolve(4)];
      }
      globalThis.__result = run();
    `)
  })
})
