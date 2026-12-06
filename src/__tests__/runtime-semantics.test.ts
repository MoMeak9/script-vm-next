import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { compileSource } from '../core'
import { compileProgram } from '../compiler/core-pipeline'
import { expectEquivalent } from './differential'
import { compileToCjsModule, compileToEsmModule } from './helpers'

describe('function receiver semantics', () => {
  it('preserves undefined, null, and primitive receivers in strict functions', () => {
    expectEquivalent(`
      function read() { 'use strict'; return this; }
      globalThis.__result = [read(), read.call(null), read.call(3), read.call('x'), read.call(false)];
    `)
  })

  it('inherits strictness and keeps script-level this global', () => {
    expectEquivalent(`
      'use strict';
      function outer() { return function () { return this; }; }
      globalThis.__result = [this === globalThis, outer()(), outer().call(null)];
    `)
  })

  it('boxes primitives and substitutes the realm global for sloppy receivers', () => {
    expectEquivalent(`
      function read() { return [this === globalThis, typeof this, this.valueOf()]; }
      function globalReceiver() { return this === globalThis; }
      globalThis.__result = [globalReceiver(), globalReceiver.call(null), read.call(3), read.call('x'), read.call(false)];
    `)
  })

  it('retains lexical receiver captures in strict and sloppy arrows', () => {
    expectEquivalent(`
      function strict() { 'use strict'; return (() => this).call(7); }
      function sloppy() { return (() => this === globalThis).call(7); }
      globalThis.__result = [strict(), strict.call(null), strict.call(9), sloppy()];
    `)
  })

  it('keeps generator receivers strict across suspension', () => {
    expectEquivalent(`
      function* read() { 'use strict'; yield this; return this; }
      const first = read(); const second = read.call(null); const third = read.call(4);
      globalThis.__result = [first.next(), second.next(), third.next(), third.next()];
    `)
  })

  it('keeps async receivers strict across await', async () => {
    const source = `
      async function read() { 'use strict'; await 0; return this; }
      globalThis.__result = Promise.all([read(), read.call(null), read.call(4)]);
    `
    const context = vm.createContext({})
    vm.runInContext(compileSource(source).code, context)
    expect(Array.from(await context.__result)).toEqual([undefined, null, 4])
  })

  it('uses undefined for ESM top-level this and nested strict calls', () => {
    const context = vm.createContext({})
    vm.runInContext(compileProgram(`
      function read() { return this; }
      globalThis.__result = [this, read(), read.call(null)];
    `, { format: 'esm' }).code, context)
    expect(Array.from(context.__result)).toEqual([undefined, undefined, null])
  })
})

describe('identifier lookup and strict assignments', () => {
  it('throws ReferenceError for an absent identifier read', () => {
    expectEquivalent(`console.log('before'); missingVmBinding; console.log('after');`)
  })

  it('allows typeof absent identifiers without suppressing TDZ errors', () => {
    expectEquivalent(`
      console.log(typeof missingVmBinding);
      console.log(typeof lexical);
      let lexical = 1;
    `)
  })

  it('does not swallow errors from an existing global getter under typeof', () => {
    expectEquivalent(`
      Object.defineProperty(globalThis, 'lookupFailure', { get() { throw new RangeError('getter'); } });
      globalThis.__result = typeof lookupFailure;
    `)
  })

  it('rejects undeclared strict assignment after evaluating its RHS', () => {
    expectEquivalent(`'use strict'; missingVmBinding = console.log('rhs');`)
  })

  it('retains sloppy implicit-global assignment', () => {
    expectEquivalent(`missingVmBinding = 8; globalThis.__result = [missingVmBinding, globalThis.missingVmBinding];`)
  })

  it('resolves explicit undefined and arguments bindings before special values', () => {
    expectEquivalent(`
      function read(undefined, arguments) { return [undefined, arguments]; }
      globalThis.__result = read(3, 4);
    `)
  })
})

describe('inherited enumerable properties', () => {
  it('enumerates inherited keys while suppressing shadowed and nonenumerable keys', () => {
    expectEquivalent(`
      const parent = { inherited: 1, hidden: 2, shadow: 3 };
      const object = Object.create(parent);
      object.own = 4;
      object.shadow = 5;
      Object.defineProperty(object, 'hidden', { value: 6 });
      const keys = [];
      for (const key in object) keys.push(key);
      globalThis.__result = keys;
    `)
  })
})

describe('abrupt control flow and generator cleanup', () => {
  it('unwinds lexical scopes and executes finally on loop break and continue', () => {
    expectEquivalent(`
      const events = [];
      for (let i = 0; i < 4; i++) {
        try {
          let copy = i;
          if (copy === 0) continue;
          if (copy === 2) break;
          events.push(copy);
        } finally { events.push('finally'); }
      }
      globalThis.__result = events;
    `)
  })

  it('runs finally when a labeled break leaves nested lexical blocks', () => {
    expectEquivalent(`
      const events = [];
      outer: { let first = 1; try { let second = 2; events.push(first + second); break outer; }
        finally { events.push(first); }
      }
      globalThis.__result = events;
    `)
  })

  it('lets a finally return override externally requested generator return', () => {
    expectEquivalent(`
      function* read() { try { yield 1; } finally { console.log('cleanup'); return 3; } }
      const iterator = read();
      globalThis.__result = [iterator.next(), iterator.return(9), iterator.next()];
    `)
  })

  it('lets a finally throw override externally requested generator return', () => {
    expectEquivalent(`
      function* read() { try { yield 1; } finally { throw new RangeError('cleanup'); } }
      const iterator = read(); iterator.next();
      try { iterator.return(9); } catch (error) { globalThis.__result = error.name; }
    `)
  })

  it('retains a pending generator return across yielding cleanup', () => {
    expectEquivalent(`
      function* read() { try { yield 1; } finally { yield 2; console.log('cleanup'); } }
      const iterator = read();
      globalThis.__result = [iterator.next(), iterator.return(9), iterator.next()];
    `)
  })

  it('runs nested finally blocks in order when cancelling a generator', () => {
    expectEquivalent(`
      function* read() {
        try { try { yield 1; } finally { console.log('inner'); return 3; } }
        finally { console.log('outer'); return 4; }
      }
      const iterator = read();
      globalThis.__result = [iterator.next(), iterator.return(9)];
    `)
  })

  it('forwards generator throw through catch and finally', () => {
    expectEquivalent(`
      function* read() { try { yield 1; } catch (error) { yield error.name; } finally { console.log('cleanup'); } }
      const iterator = read();
      globalThis.__result = [iterator.next(), iterator.throw(new RangeError('test')), iterator.return(9)];
    `)
  })

  it('executes async generator cleanup after external return', async () => {
    const source = `
      async function* read() { try { yield 1; } finally { await 0; return 4; } }
      globalThis.__result = (async () => { const iterator = read(); return [await iterator.next(), await iterator.return(9)]; })();
    `
    const context = vm.createContext({})
    vm.runInContext(compileSource(source).code, context)
    expect(structuredClone(await context.__result)).toEqual([{ value: 1, done: false }, { value: 4, done: true }])
  })
})

describe('finally control-flow destinations', () => {
  for (const kind of ['ordinary', 'async', 'generator', 'async generator']) {
    for (const pending of ['return', 'throw']) {
      it(`${kind} finally continue overrides a pending ${pending}`, async () => {
        const prefix = kind === 'ordinary' ? 'function' : kind === 'async' ? 'async function'
          : kind === 'generator' ? 'function*' : 'async function*'
        const suspend = kind.includes('generator') ? 'yield i;' : kind === 'async' ? 'await i;' : ''
        const body = `
          const events = [];
          ${prefix} work() {
            for (let i = 0; i < 2; i++) {
              ${suspend}
              try {
                if (i === 0) ${pending === 'return' ? "return 'discarded';" : "throw new Error('discarded');"}
                events.push('body:' + i);
              } finally {
                if (i === 0) continue;
                events.push('finally:' + i);
              }
            }
            return 'after';
          }
        `
        const consume = kind.includes('generator') ? `
          const iterator = work();
          let step = await iterator.next();
          while (!step.done) step = await iterator.next();
          return [step.value, events];
        ` : 'return [await work(), events];'
        const source = body + `globalThis.__result = (async () => { ${consume} })();`
        const native = vm.createContext({})
        const compiled = vm.createContext({})
        vm.runInContext(source, native)
        vm.runInContext(compileSource(source).code, compiled)
        expect(structuredClone(await compiled.__result)).toEqual(structuredClone(await native.__result))
      })
    }
  }
})

describe('interpreter state isolation from prototype edits', () => {
  it('keeps registers and bindings independent of Object.prototype index accessors', () => {
    expectEquivalent(`
      var log = [];
      for (var index = 0; index < 8; index++) {
        Object.defineProperty(Object.prototype, index, {
          get: function () { log.push('get'); return 'inherited'; },
          set: function () { log.push('set'); },
          configurable: true
        });
      }
      function add(a, b) { let c = a + b; const d = c * 2; return [a, b, c, d]; }
      var result = [add(1, 2), log.length];
      for (var index = 0; index < 8; index++) delete Object.prototype[index];
      globalThis.__result = result;
    `)
  })

  it('creates arguments objects without consulting inherited callee or index properties', () => {
    expectEquivalent(`
      var touched = [];
      Object.defineProperty(Object.prototype, '0', { get: function () { touched.push('get'); }, set: function () { touched.push('set'); }, configurable: true });
      Object.defineProperty(Object.prototype, 'callee', { value: 1, writable: false, configurable: true });
      var args = (function () { return arguments; })(1);
      var result = [args[0], typeof args.callee, Object.getOwnPropertyDescriptor(args, '0').value, touched];
      delete Object.prototype[0]; delete Object.prototype.callee;
      globalThis.__result = result;
    `)
  })

  it('defines array literal elements instead of assigning through Array.prototype', () => {
    expectEquivalent(`
      var calls = [];
      Object.defineProperty(Array.prototype, '0', { set: function (value) { calls.push(['set', value]); }, configurable: true });
      Object.defineProperty(Array.prototype, '1', { get: function () { return 'inherited'; }, configurable: true });
      var values = [5, 6, , 8];
      var spread = [...new Set([1, 2])];
      var nested = [[9]];
      var result = [values[0], values[1], 2 in values, values.length, spread, nested[0][0], calls];
      delete Array.prototype[0]; delete Array.prototype[1];
      globalThis.__result = result;
    `)
  })

  it('keeps large frames independent of Array species and prototype-chain proxies', () => {
    const locals = Array.from({ length: 40 }, (_, index) => `var v${index} = ${index};`).join(' ')
    expectEquivalent(`
      var created = [];
      Object.defineProperty(Array, Symbol.species, { get: function () { return function () { var o = {}; created.push(o); return o; }; }, configurable: true });
      function big() { ${locals} var secret = 's3cr3t'; return v39; }
      var result = [big(), created.length];
      delete Array[Symbol.species];
      var proto = Object.getPrototypeOf(Array.prototype);
      Object.setPrototypeOf(Array.prototype, new Proxy(proto, { has: function () { return false; }, set: function () { return true; } }));
      var literal = [1, 2];
      Object.setPrototypeOf(Array.prototype, proto);
      globalThis.__result = result.concat([literal.length, literal[1]]);
    `)
  })
})

describe('script global declaration instantiation', () => {
  it('defines top-level var and function declarations on the global object', () => {
    expectEquivalent(`
      var declared = 1;
      function declaredFunction() { return 'f'; }
      let lexical = 2;
      const constant = 3;
      class Lexical {}
      var describe = function (name) {
        var descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        return descriptor ? [typeof descriptor.value, descriptor.writable, descriptor.enumerable] : 'absent';
      };
      globalThis.__result = [
        describe('declared'), describe('declaredFunction'), describe('lexical'), describe('constant'), describe('Lexical'),
        this.declared, globalThis.declaredFunction(),
      ];
    `)
  })

  it('keeps global var bindings live in both directions and hoists them', () => {
    expectEquivalent(`
      var before = [typeof hoisted, typeof later, 'later' in globalThis];
      var hoisted = 1;
      globalThis.hoisted = 2;
      var afterGlobalWrite = hoisted;
      hoisted = 3;
      function later() {}
      if (true) { function annexB() { return 'block'; } }
      globalThis.__result = [before, afterGlobalWrite, globalThis.hoisted, typeof annexB];
    `)
  })

  // Node's vm contexts report script var bindings as configurable; ECMA-262
  // CreateGlobalVarBinding and CreateGlobalFunctionBinding make them non-configurable.
  it('creates non-configurable global var and function properties', () => {
    const context = vm.createContext({})
    vm.runInContext(compileSource('var v; function f() {} if (true) { function annexB() {} }').code, context)
    const configurable = ['v', 'f', 'annexB'].map(name => Object.getOwnPropertyDescriptor(context, name)?.configurable)
    expect(configurable).toEqual([false, false, false])
  })

  it('deletes implicit globals but not declared globals', () => {
    expectEquivalent(`
      var declared = 1;
      implicit = 2;
      var results = [delete declared, delete implicit, typeof implicit, delete never, typeof declared];
      function f() { return delete declared; }
      results.push(f(), delete globalThis.declared);
      globalThis.__result = results;
    `)
  })

  it('rejects lexical declarations of restricted global properties', () => {
    expectEquivalent('let undefined;')
    expectEquivalent('const NaN = 1;')
    expectEquivalent('class Infinity {}')
  })

  it('keeps CommonJS and ES module top-level declarations isolated', async () => {
    const cjs = compileToCjsModule({ 'entry.cjs': 'var cjsLeak = 1; function cjsFunction() {} module.exports = [typeof globalThis.cjsLeak, typeof globalThis.cjsFunction];' })
    expect(cjs).toEqual(['undefined', 'undefined'])
    const esm = await compileToEsmModule({ 'entry.js': 'var esmLeak = 1; export const result = typeof globalThis.esmLeak;' })
    expect(esm.result).toBe('undefined')
  })
})

describe('host global lexical bindings', () => {
  const prelude = 'const hostConst = 1; let hostLet = 2; class HostClass {}'
  const observe = (source: string, compiled: boolean, contextOptions?: vm.CreateContextOptions) => {
    const context = vm.createContext({}, contextOptions)
    vm.runInContext(prelude, context)
    const code = compiled ? compileSource(source).code : source
    try { vm.runInContext(code, context) } catch (error) { return { error: (error as Error).constructor.name } }
    return structuredClone(context.__result)
  }

  it('reads, assigns and typeof-checks let, const and class bindings declared by other scripts', () => {
    const source = `
      var results = [hostConst, typeof hostLet, typeof HostClass, typeof undeclared];
      hostLet = 5;
      results.push(hostLet);
      try { hostConst = 3; } catch (error) { results.push(error.constructor.name); }
      try { undeclared; } catch (error) { results.push(error.constructor.name); }
      implicitGlobal = 7;
      results.push(globalThis.implicitGlobal, Object.getOwnPropertyDescriptor(globalThis, 'hostLet'), delete hostLet, delete hostConst, typeof hostLet);
      globalThis.__result = results;
    `
    expect(observe(source, true)).toEqual(observe(source, false))
  })

  it('assigns sloppy globals named arguments, eval or yield without consulting host lexical bindings', () => {
    const source = `
      arguments = 1; yield = 2; let = 3;
      globalThis.__result = [globalThis.arguments, globalThis.yield, globalThis.let, typeof hostLet];
    `
    expect(observe(source, true)).toEqual(observe(source, false))
  })

  it('keeps global-object resolution when the host forbids dynamic evaluation', () => {
    const options = { codeGeneration: { strings: false } }
    expect(observe('globalThis.__result = [typeof hostConst, typeof Math];', true, options)).toEqual(['undefined', 'object'])
    expect(observe('globalThis.__result = hostConst;', true, options)).toEqual({ error: 'ReferenceError' })
  })
})

describe('VM function source text', () => {
  it('does not expose interpreter internals through Function.prototype.toString', () => {
    const context = vm.createContext({})
    vm.runInContext(compileSource(`
      globalThis.__result = [function named(a) { return a; }, function* gen() {}, async function run() {}, { method() {} }.method, () => 1]
        .map(fn => Function.prototype.toString.call(fn));
    `).code, context)
    for (const text of context.__result as string[]) {
      expect(text).not.toMatch(/execute(Sync|Async|Generator)|functionId|parentEnv|argumentValues|prepareGenerator/)
      expect(text).toMatch(/\bentry\(this, arguments/)
    }
  })
})
