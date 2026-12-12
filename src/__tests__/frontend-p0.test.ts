import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { compileSource } from '../index'
import { expectEquivalent } from './differential'

describe('lexical capture across nested arrows (#60)', () => {
  it('keeps the original ordinary receiver across detached and rebound calls and nested map', () => {
    expectEquivalent(`
      const obj = {
        x: 42, method() { return () => () => this.x; },
        map() { return [1].map(a => [2].map(b => a + b + this.x)); }
      };
      const f = obj.method();
      globalThis.__result = [f()(), f.call({ x: 9 })(), obj.map()];
    `)
  })

  it('captures new.target and live arguments through arrows, stopping at a normal function', () => {
    expectEquivalent(`
      function C(x) {
        this.read = () => () => [new.target === C, arguments[0], this.x];
        this.x = 3;
        arguments[0] = 4;
        this.outer = () => function inner() {
          return () => () => [new.target, this.x, arguments[0]];
        };
      }
      const c = new C(1);
      globalThis.__result = [c.read()(), c.outer().call({ x: 9 }, 5)()()];
    `)
  })

  it('retains super and the lexical this in class methods and default parameters', () => {
    expectEquivalent(`
      class Base { getX() { return this.x; } }
      class C extends Base {
        read(f = () => () => super.getX()) { return f; }
      }
      const c = new C(); c.x = 12;
      globalThis.__result = c.read().call({ x: 1 })();
    `)
  })

  it.each(['', '"use strict";'])('updates a previous script binding named value %s', directive => {
    const run = (setup: string, script: string) => {
      const context = vm.createContext({})
      vm.runInContext(setup, context)
      let error = ''
      try { vm.runInContext(script, context) } catch (e) { error = (e as Error).name }
      // Read from a third, native script, independently of the VM's lookup.
      const observed = vm.runInContext('[value, Object.prototype.hasOwnProperty.call(this, "value")]', context)
      return structuredClone([context.out, error, observed])
    }
    for (const setup of ['let value = 42', 'const value = 42']) {
      for (const expression of ['value = 33', 'value++', '++value', 'value += 5']) {
        const source = directive + 'this.out = [' + expression + ', value]'
        expect(run(setup, compileSource(source).code)).toStrictEqual(run(setup, source))
      }
    }
  })

  it('does not bypass a host restriction on dynamic evaluation', () => {
    const context = vm.createContext({}, { codeGeneration: { strings: false } })
    vm.runInContext('let value = 42', context)
    vm.runInContext(compileSource('this.out = typeof value; value = 33').code, context)
    expect(context.out).toBe('undefined')
    expect(vm.runInContext('value', context)).toBe(42)
    expect(context.value).toBe(33)
  })
})

