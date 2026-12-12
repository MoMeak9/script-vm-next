import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vm from 'node:vm'
import { transformSync } from '@babel/core'
import { TraceMap, generatedPositionFor, originalPositionFor } from '@jridgewell/trace-mapping'
import { describe, expect, it } from 'vitest'
import { compile, compileModule, compileSource } from '../index'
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

  it('reports an unavailable declaration at its original module position before bundling', () => {
    const dir = makeTempDir('script-vm-location-')
    try {
      const body = 'async function work() {\n\n    await using file = open();\n}'
      const position = (filename: string) => expect.objectContaining({
        code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename, line: 3, column: 5,
        message: expect.stringContaining('await using'),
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

  it('maps and runs the same expressions via source, file, module and Babel plugin APIs', () => {
    const dir = makeTempDir('script-vm-nesting-')
    try {
      const filename = path.join(dir, 'entry.mjs')
      const body = [
        'const xs = [3, 1];',
        'const n = Math.max(...[...xs, 2]);',
        'const a = [...[[1], [2]].map(([x]) => x)];',
        'const b = [{ name: "a" }].map(x => x?.name);',
        'console.log(JSON.stringify([n, a, b]));',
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
        for (const [line, fragment] of [[2, 'Math.max'], [3, '[...'], [4, 'x?.name']] as const) {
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

