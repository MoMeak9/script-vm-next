import { describe, expect, it } from 'vitest'
import * as vm from 'node:vm'
import { compileSource } from '../core'
import { expectEquivalent } from './differential'

describe('with statement identifier resolution', () => {
  it('reads and writes object properties and falls back to outer bindings', () => {
    expectEquivalent(`
      var outer = 'outer', shadowed = 'outer';
      var object = { shadowed: 'object', count: 1 };
      var results = [];
      with (object) {
        results.push(shadowed, outer, count);
        shadowed = 'written';
        outer = 'outer written';
        count += 2;
        count++;
        ++count;
      }
      globalThis.__result = [results, object, outer, shadowed];
    `)
  })

  it('calls methods with the binding object as this and plain functions without it', () => {
    expectEquivalent(`
      function plain() { return this === globalThis; }
      var object = { marker: 'object', method: function () { return this.marker; } };
      var results;
      with (object) { results = [method(), plain(), typeof method, typeof missing]; }
      globalThis.__result = results;
    `)
  })

  it('respects Symbol.unscopables and resolves nested with statements innermost first', () => {
    expectEquivalent(`
      var keys = 'outer keys', value = 'outer value';
      var array = [1, 2];
      var outerObject = { value: 'outer object', depth: 'outer' };
      var innerObject = { depth: 'inner' };
      var results;
      with (array) {
        with (outerObject) {
          with (innerObject) { results = [keys, value, depth, length]; }
        }
      }
      globalThis.__result = results;
    `)
  })

  it('keeps closures resolving through the object environment after the statement', () => {
    expectEquivalent(`
      var x = 'outer';
      var object = { x: 'first' };
      var read, write, functions = [];
      with (object) {
        read = function () { return x; };
        write = function (value) { x = value; };
      }
      object.x = 'changed';
      var before = read();
      write('set by closure');
      delete object.x;
      var afterDelete = read();
      for (var i = 0; i < 2; i++) {
        with ({ index: i }) { functions.push(function () { return index; }); }
      }
      globalThis.__result = [before, object.x, afterDelete, x, functions.map(function (f) { return f(); })];
    `)
  })

  it('assigns var initializers through the object and deletes object bindings', () => {
    expectEquivalent(`
      var object = { declared: 'object', removable: 1 };
      with (object) {
        var declared = 'initialized';
        var fresh = 'fresh';
        var deleted = delete removable, notDeletable = delete fresh;
      }
      globalThis.__result = [object, declared, fresh, deleted, notDeletable];
    `)
  })

  it('rewrites a var statement used directly as the with body', () => {
    expectEquivalent(`
      var probe;
      with ({ x: 0 })
        var x = 1, _ = probe = function () { return x; };
      var x = 2;
      globalThis.__result = [probe(), x];
    `)
  })

  it('throws TypeError for null and undefined objects and boxes primitives', () => {
    expectEquivalent(`
      var results = [];
      try { with (null) {} } catch (error) { results.push(error.constructor.name); }
      try { with (undefined) {} } catch (error) { results.push(error.constructor.name); }
      with ('text') { results.push(length, charAt(1)); }
      globalThis.__result = results;
    `)
  })
})

describe('with statement specification oracle', () => {
  // Engines differ from ECMA-262 here (Test262 compound-assignment-operator-calls-putvalue-lref):
  // a binding that disappears while the right-hand side runs is still written
  // through the object environment record that was resolved first.
  it('writes a compound assignment to the object resolved before the right-hand side', () => {
    const source = `
      var count = 0;
      var scope = { x: 1 };
      with (scope) { x += (delete scope.x, 2); }
      globalThis.__result = [scope.x, typeof x];
    `
    const context = vm.createContext({})
    vm.runInContext(compileSource(source).code, context)
    expect(structuredClone(context.__result)).toEqual([3, 'undefined'])
  })

  // V8 skips GetBindingValue's HasProperty check; Test262
  // get-binding-value-idref-with-proxy-env expects has, unscopables, has, get.
  it('repeats HasProperty when reading and writing through a proxy environment', () => {
    const source = `
      var log = [];
      var target = { p: 1 };
      var proxy = new Proxy(target, {
        has: function (t, key) { log.push('has ' + String(key)); return key in t; },
        get: function (t, key) { log.push('get ' + String(key)); return t[key]; },
        set: function (t, key, value) { log.push('set ' + String(key) + ' ' + value); t[key] = value; return true; }
      });
      with (proxy) { p; p = 2; }
      globalThis.__result = [log, target.p];
    `
    const context = vm.createContext({})
    vm.runInContext(compileSource(source).code, context)
    expect(structuredClone(context.__result)).toEqual([[
      'has p', 'get Symbol(Symbol.unscopables)', 'has p', 'get p',
      'has p', 'get Symbol(Symbol.unscopables)', 'has p', 'set p 2',
    ], 2])
  })

  // V8 re-resolves the target after the right-hand side; the specification
  // writes to the object environment resolved first, recreating the property.
  it('resolves a simple assignment target before evaluating its right-hand side', () => {
    const source = `
      var x = 'outer';
      var object = { x: 'object' };
      with (object) { x = (delete object.x, 'assigned'); }
      globalThis.__result = [object.x, x];
    `
    const context = vm.createContext({})
    vm.runInContext(compileSource(source).code, context)
    expect(structuredClone(context.__result)).toEqual(['assigned', 'outer'])
  })
})

