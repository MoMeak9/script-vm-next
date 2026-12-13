import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vm from 'node:vm'
import { transformSync } from '@babel/core'
import { TraceMap, generatedPositionFor, originalPositionFor } from '@jridgewell/trace-mapping'
import { describe, expect, it } from 'vitest'
import { compile, compileModule, compileSource } from '../index'
import { compileStep } from '../compiler/diagnostics'
import { parseSource, validateNormalizedSyntax } from '../compiler/frontend'
import scriptVmNextBabel from '../plugin/babel'
import { expectEquivalent } from './differential'
import { makeTempDir, runNodeProgram, writeTempFile } from './helpers'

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

describe('nested front-end transformations (#61)', () => {
  it('normalizes spread, constructors, destructured arrows, default parameters and templates together', () => {
    expectEquivalent(`
      const xs = [3, 1];
      const tag = ([text], value) => text + value;
      const obj = [{ name: 'a' }, null];
      globalThis.__result = [
        Math.max(...[...xs, 2]),
        [...[[1], [2]].map(([x]) => x)],
        obj.map(x => x?.name),
        [...new Set(...[[...xs, 1]])],
        [...Array.of(...[...xs])],
        [...obj.map((x, i, [first] = obj) => ({ name: x?.name ?? tag\`missing:\${first?.name}\` }))],
        [...[{ ['foo']: () => 42 }]].map(x => x.foo.name),
      ];
    `)
  })

  it('gets the method once, consumes spread in order and does not call past a throwing argument', () => {
    expectEquivalent(`
      const log = [];
      const target = { get f() { log.push('get'); return function(...args) {
        log.push('call', this === target, ...args);
      }; } };
      const base = () => (log.push('base'), target);
      const key = () => (log.push('key'), 'f');
      const iterable = { *[Symbol.iterator]() { log.push('start'); yield 1; log.push('end'); } };
      const fail = () => { log.push('throw'); throw new RangeError(); };
      base()[key()](...[...iterable, 2]);
      try { base()[key()](...[...iterable], fail(), ...iterable); }
      catch (e) { log.push(e.name); }
      globalThis.__result = log;
    `)
  })

  it('locates unnormalized syntax, while invalid scripts remain parse errors', () => {
    const input = parseSource('\n  const x = obj?.property', 'script')
    expect(() => validateNormalizedSyntax(input, 'entry.js')).toThrowError(expect.objectContaining({
      code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename: 'entry.js', line: 2, column: 13,
      message: expect.stringContaining('OptionalMemberExpression'),
    }))
    expect(() => compileSource('function work() {\n  using resource = open();\n}', { filename: 'app.js' }))
      .toThrowError(expect.objectContaining({
        code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename: 'app.js', line: 2, column: 3,
        message: expect.stringContaining('using'),
      }))
    expect(() => compileSource('const x = obj?.;')).toThrowError(expect.objectContaining({
      code: 'SYNTAX_ERROR', stage: 'parse', line: 1,
    }))
  })

  it.each([
    ['\n    await using file = open()', 'UNSUPPORTED_FEATURE', 'normalize', 3, 5, 'await using'],
    ['eval("local")', 'UNSUPPORTED_FEATURE', 'validate', 2, 3, 'Direct eval'],
    ['const = 1', 'SYNTAX_ERROR', 'parse', 2, 9, 'Unexpected token'],
    ['/(/', 'SYNTAX_ERROR', 'parse', 2, 3, 'Invalid regular expression'],
  ])('diagnoses %s before module rewriting (#68)', (statement, code, stage, line, column, message) => {
    const dir = makeTempDir('script-vm-location-')
    try {
      const body = 'async function work() {\n  ' + statement + '\n}'
      const position = (filename: string) => expect.objectContaining({
        code, stage, filename, line, column, message: expect.stringContaining(message),
      })
      expect(() => compileModule(body, { filename: 'input.mjs' })).toThrowError(position('input.mjs'))
      for (const [ext, entry] of [['mjs', 'import "./dep.mjs"'], ['cjs', 'require("./dep.cjs")']]) {
        const file = writeTempFile(dir, 'entry.' + ext, entry)
        const dep = writeTempFile(dir, 'dep.' + ext, body)
        expect(() => compile(file, null)).toThrowError(position(fs.realpathSync(dep)))
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps unexpected parser faults distinct from source errors', () => {
    const cause = new TypeError('internal fault')
    expect(() => compileStep('parse', 'input.js', () => { throw cause })).toThrowError(expect.objectContaining({
      code: 'COMPILATION_ERROR', stage: 'parse', filename: 'input.js', cause,
    }))
  })

  it('maps and runs the same expressions via source, file, module and Babel plugin APIs', () => {
    const dir = makeTempDir('script-vm-nesting-')
    try {
      const filename = path.join(dir, 'entry.mjs')
      const body = [
        'const xs = [3, 1];',
        'const n = Math.max(...[...xs, 2]);',
        'const a = [...[[1], [2]].map(([x]) => x)];',
        'const b = [{ name: "a" }].map(x => x?.name);',
        'const order = { total: n };',
        'console.log(JSON.stringify([n, a, b, order?.total ?? 0]));',
      ]
      const source = body.join('\n')
      const module = source + '\nexport {n, a, b};'
      writeTempFile(dir, 'entry.mjs', module)
      const options = { filename, sourcemap: true }
      const outputs = [
        compileSource(source, options),
        compile(filename, null, { format: 'esm', sourcemap: true }),
        compileModule(module, options),
        transformSync(module, { filename, configFile: false, babelrc: false, sourceMaps: true, plugins: [scriptVmNextBabel] })!,
      ]
      const expected = runNodeProgram(source, 'iife')
      for (const [index, output] of outputs.entries()) {
        expect(runNodeProgram(output.code!, index === 0 ? 'iife' : 'esm')).toBe(expected)
        const trace = new TraceMap(output.map!)
        for (const [line, fragment] of [[2, 'Math.max'], [3, '[...'], [4, 'x?.name'], [6, 'order?.total']] as const) {
          const original = { source: trace.sources[0]!, line, column: body[line - 1].indexOf(fragment) }
          const pos = generatedPositionFor(trace, original)
          expect(pos.line).not.toBeNull()
          expect(originalPositionFor(trace, pos)).toMatchObject(original)
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('expression references and names (#62)', () => {
  it('deletes the final reference without reading it and short-circuits computed keys', () => {
    expectEquivalent(`
      let n = 0;
      const log = [];
      const o = new Proxy({ x: 1 }, {
        get() { throw new Error('must not read x'); },
        deleteProperty(target, key) { log.push(key); return Reflect.deleteProperty(target, key); }
      });
      const key = () => (++n, 'x');
      const empty = null;
      const out = [delete o?.[key()], 'x' in o, delete empty?.[key()], delete ({ o })?.o.x, n];
      try { delete (empty?.x).y; } catch (e) { out.push(e.name); }
      globalThis.__result = [log, out];
    `)
  })

  it('preserves strict and sloppy delete results on non-configurable properties', () => {
    expectEquivalent(`
      const o = Object.freeze({ x: 1 });
      function strictDelete() { 'use strict'; return delete o?.x; }
      const out = [delete (o?.x)];
      try { strictDelete(); } catch (e) { out.push(e.name); }
      globalThis.__result = [o.x, out];
    `)
  })

  it('ignores call, apply and undefined bindings and respects grouping', () => {
    expectEquivalent(`
      function run(undefined) {
        function f(v) { 'use strict'; return [this === o, this === void 0, v]; }
        f.call = f.apply = () => 9;
        const o = { f }, empty = null;
        let n = 0;
        const out = [o.f?.(1), o?.f?.(...[2]), o?.f(...[3]), (o?.f)(4), f?.(...[5]),
          empty?.f(++n), empty?.[n++], o?.f?.(6)?.map?.(x => x)];
        try { (empty?.f)(++n); } catch (e) { out.push(e.name); }
        return [out, n];
      }
      globalThis.__result = run(7);
    `)
  })

  it('retains optional receivers for super, private members and longer with chains', () => {
    expectEquivalent(`
      class Base { getX() { return this.x; } }
      class C extends Base {
        #f() { return this.x; }
        read() { return [super.getX?.(), this.#f?.(), this?.#f(...[])]; }
      }
      const c = new C(); c.x = 42;
      const values = c.read();
      with ({ f() { return this; }, x: 7 }) values.push(f?.().x);
      globalThis.__result = values;
    `)
  })

  it('keeps spread evaluation and throwing arguments through optional calls', () => {
    expectEquivalent(`
      const log = [];
      const target = { get f() { log.push('get'); return function(...args) {
        log.push('call', this === target, ...args);
      }; } };
      const base = () => (log.push('base'), target);
      const key = () => (log.push('key'), 'f');
      const iterable = { *[Symbol.iterator]() { log.push('start'); yield 1; log.push('end'); } };
      const fail = () => { log.push('throw'); throw new RangeError(); };
      try { base()?.[key()]?.(...[...iterable], fail(), ...iterable); }
      catch (e) { log.push(e.name); }
      globalThis.__result = log;
    `)
  })

  it('uses the captured BigInt intrinsic despite shadowing, TDZ and subsequent global writes', () => {
    expectEquivalent(`
      const values = [1n, 0x2an, 0b101n, 0o77n, 1_000_000n];
      const BigInt = () => 0;
      globalThis.BigInt = BigInt;
      const { 0xAn: item } = { 10n: 42 };
      values.push(((BigInt) => 123n)(BigInt), 4n, item, ({ 0xAn: () => 0 })[10].name);
      globalThis.__result = values;
    `)
  })

  it('reports missing host BigInt only when a literal is executed', () => {
    const run = (source: string) => vm.runInNewContext(compileSource(source).code, { BigInt: undefined })
    expect(() => run('if (false) { 1n; }')).not.toThrow()
    expect(() => run('1n;')).toThrow(/BigInt literals require host BigInt support/)
  })

  it('shares short-circuit behavior across chains, coalescing and logical writes (#68)', () => {
    expectEquivalent(`
      const log = [];
      function total(order) { return order?.total ?? 0; }
      const results = [null, void 0, {}, {total: 0}, {total: false}, {total: ''}].map(total);
      const order = new Proxy({ get total() { log.push('getter'); return 7; } }, {
        get(t, k, r) { log.push(k); return Reflect.get(t, k, r); }
      });
      const cache = new Proxy({ value: null }, {
        get(t, k) { log.push('read'); return t[k]; },
        set(t, k, v) { log.push('write', v); t[k] = v; return true; }
      });
      const base = () => (log.push('base'), cache);
      const key = () => (log.push('key'), 'value');
      const fail = () => { log.push('throw'); throw new RangeError(); };
      results.push(base()[key()] ??= order?.total ?? fail());
      results.push(base()[key()] ||= fail(), base()[key()] &&= null);
      try { base()[key()] ??= ({ get total() { fail(); } })?.total ?? 0; }
      catch (e) { log.push(e.name); }
      let value = cache.value;
      value ??= order?.total ?? 0;
      value ||= fail();
      value &&= order?.missing?.() ?? 1;
      globalThis.__result = [results, value, log];
    `)
  })

  it('performs NamedEvaluation only on applicable logical assignment targets', () => {
    expectEquivalent(`
      let f, g = 0, h = true, z, retained = 1, skipped = false, calls = 0;
      const obj = {};
      f ??= () => {};
      g ||= function() {};
      h &&= class {};
      (z) ??= () => {};
      obj.fn ||= () => {};
      retained ??= ++calls; retained ||= ++calls; skipped &&= ++calls;
      globalThis.__result = [f.name, g.name, h.name, z.name, obj.fn.name, calls];
    `)
  })
})
