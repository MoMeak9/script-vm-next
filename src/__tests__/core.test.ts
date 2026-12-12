import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { compile, compileSource as nodeCompileSource, transform } from '../index'
import { compileSource, CompileError } from '../core'
import { makeTempDir, runIifeCode, writeTempFile } from './helpers'

function diagnostic(source: string): CompileError {
  try {
    compileSource(source, { filename: 'editor.js' })
  } catch (error) {
    expect(error).toBeInstanceOf(CompileError)
    return error as CompileError
  }
  throw new Error('Expected compilation to fail')
}

describe('compileSource', () => {
  it('compiles a source string synchronously through both public entrypoints', () => {
    expect(nodeCompileSource).toBe(compileSource)
    const output = compileSource('var double = n => n * 2; __result = double(21);')
    expect(output.artifact.format).toBe('iife')
    expect(output.artifact.bytecode.length).toBeGreaterThan(0)
    expect(runIifeCode(output.code).__result).toBe(42)
  })

  it('does not execute input while compiling', () => {
    const key = '__scriptVmCompileSourceExecuted'
    delete (globalThis as any)[key]
    compileSource(`globalThis.${key} = true; throw new Error('must not run');`)
    expect((globalThis as any)[key]).toBeUndefined()
  })

  it('adds debug instructions only on request', () => {
    expect(compileSource('var n = 1;').artifact.debugInfo).toBeUndefined()
    expect(compileSource('var n = 1;', { debug: true }).artifact.debugInfo?.instructions.length).toBeGreaterThan(0)
  })

  it('offers equivalent auto and full runtime modes through both source entrypoints', () => {
    const source = '__result = 6 * 7;'
    const automatic = compileSource(source, { runtime: 'auto' })
    const full = nodeCompileSource(source, { runtime: 'full' })
    expect(runIifeCode(automatic.code).__result).toBe(42)
    expect(runIifeCode(full.code).__result).toBe(42)
    expect(automatic.artifact).toEqual(full.artifact)
    expect(automatic.code.length).toBeLessThan(full.code.length)
  })

  it('accepts empty scripts and hashbangs', () => {
    expect(compileSource('').artifact.functions).toHaveLength(1)
    expect(runIifeCode(compileSource('#!/usr/bin/env node\n__result = 7;').code).__result).toBe(7)
  })

  it('preserves script parsing and does not treat module words in strings as imports', () => {
    const output = compileSource('/* import x from "x" */ var words = "export require module"; __result = words;')
    expect(runIifeCode(output.code).__result).toBe('export require module')
  })

  it('allows locally bound CommonJS names in ordinary scripts', () => {
    const source = `
      function calculate(require, module, exports) { return require(module) + exports; }
      __result = calculate(x => x * 2, 20, 2);
    `
    expect(runIifeCode(compileSource(source).code).__result).toBe(42)
  })

  it.each([
    'import x from "./dep.js";',
    'export const x = 1;',
    'export default 1;',
    'export * from "./dep.js";',
    'console.log(import.meta.url);',
  ])('rejects module-only syntax as a script syntax error: %s', source => {
    const error = diagnostic(source)
    expect(error).toMatchObject({ code: 'SYNTAX_ERROR', stage: 'parse', filename: 'editor.js', line: 1 })
    expect(error.column).toBeGreaterThan(0)
    expect(error.cause).toBeInstanceOf(SyntaxError)
    expect(error.message).toContain('Node file API')
  })

  it.each([
    'const dep = require("./dep.js");',
    'module.exports = 1;',
    'exports.x = 1;',
    'const load = require;',
    'import("./dep.js");',
  ])('rejects unsupported modules with a source position: %s', source => {
    expect(diagnostic(source)).toMatchObject({
      code: 'UNSUPPORTED_MODULE', stage: 'validate', filename: 'editor.js', line: 1,
    })
    expect(diagnostic(source).column).toBeGreaterThan(0)
  })

  it('provides one-based syntax error locations and serializable diagnostics', () => {
    const error = diagnostic('var valid = 1;\nconst broken = ;')
    expect(error).toMatchObject({ code: 'SYNTAX_ERROR', stage: 'parse', filename: 'editor.js', line: 2, column: 16 })
    expect(error.cause).toBeInstanceOf(Error)
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({
      name: 'CompileError', message: 'Unexpected token', code: 'SYNTAX_ERROR', line: 2, column: 16,
    })
    expect(error.toJSON()).not.toHaveProperty('cause')
  })

  it.each([
    [42, {}, 'INVALID_INPUT'],
    ['var n = 1;', null, 'INVALID_OPTION'],
    ['var n = 1;', [], 'INVALID_OPTION'],
    ['var n = 1;', { filename: 1 }, 'INVALID_OPTION'],
    ['var n = 1;', { debug: 'true' }, 'INVALID_OPTION'],
    ['var n = 1;', { runtime: 'unknown' }, 'INVALID_OPTION'],
    ['var n = 1;', { runtime: null }, 'INVALID_OPTION'],
    ['var n = 1;', { runtime: true }, 'INVALID_OPTION'],
    ['var n = 1;', { format: 'esm' }, 'INVALID_FORMAT'],
    ['var n = 1;', { format: 'unknown' }, 'INVALID_FORMAT'],
  ])('rejects invalid API input %#', (source, options, code) => {
    try {
      compileSource(source as string, options as any)
      throw new Error('Expected invalid input to fail')
    } catch (error) {
      expect(error).toMatchObject({ name: 'CompileError', code, stage: 'input' })
    }
  })

  it.each([
    ['var r = /a{2,1}/;', 1],
    ['var ok = 1;\nvar r = /(?<=a)?/;', 2],
    ['var r = /[b-a]/;', 1],
    ['var r = /a/gg;', 1],
    ['var r = /\\u{110000}/u;', 1],
  ])('rejects an invalid regular expression literal at parse time: %s', (source, line) => {
    const error = diagnostic(source)
    expect(error).toMatchObject({ code: 'SYNTAX_ERROR', stage: 'parse', filename: 'editor.js', line })
    expect(error.cause).toBeInstanceOf(SyntaxError)
  })

  it('accepts valid ES2015 and later regular expression literals', () => {
    for (const source of ['/a{1,2}/', '/[a-z]+/gi', '/\\u{1F600}/u', '/^x/y', '/(?<name>a)\\k<name>/', '/(?<=a)b/', '/./s', '/[\\]]/', '/a\\/b/']) {
      expect(() => compileSource(`var r = ${source};`), source).not.toThrow()
    }
  })

  it.each([
    ['var x = eval("1");', 1, 9],
    ['function f() {\n  var local = 1;\n  return eval("local");\n}', 3, 10],
    ['var r = eval("1", "2");', 1, 9],
    ['var r = (eval)("1");', 1, 9],
  ])('rejects direct eval at compile time: %s', (source, line, column) => {
    const error = diagnostic(source)
    expect(error).toMatchObject({ code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename: 'editor.js', line, column })
    expect(error.message).toMatch(/Direct eval/)
  })

  it('does not report shadowed or indirect eval', () => {
    for (const source of [
      'var r = (0, eval)("1");',
      'var r = eval?.("1");',
      'function f(eval) { return eval("1"); }',
      'var o = { eval: function () {} }; o.eval("1");',
      'var r = globalThis.eval("1");',
      'var r = typeof eval;',
    ]) expect(() => compileSource(source), source).not.toThrow()
  })

  it('reports strict-mode with as a parse-stage syntax error', () => {
    const error = diagnostic('"use strict";\nwith ({}) {}')
    expect(error).toMatchObject({ code: 'SYNTAX_ERROR', stage: 'parse', line: 2 })
    expect(error.cause).toBeInstanceOf(SyntaxError)
  })

  it('rejects top-level await in the standalone script API', () => {
    expect(diagnostic('await Promise.resolve(1);')).toMatchObject({
      code: 'SYNTAX_ERROR', stage: 'parse', filename: 'editor.js', line: 1,
    })
  })

  it('compiles private brand checks and diagnoses an undeclared private name', () => {
    const { code } = compileSource('class A { #x; static has(o) { return #x in o; } } __result = [A.has(new A()), A.has({})]')
    expect(runIifeCode(code).__result).toEqual([true, false])
    expect(diagnostic('class A { static has(o) { return #x in o; } }')).toMatchObject({
      code: 'SYNTAX_ERROR', stage: 'parse', filename: 'editor.js', line: 1,
    })
  })
})

describe('Node file API compatibility', () => {
  it('passes runtime mode through compile and transform without changing execution', () => {
    const dir = makeTempDir('script-vm-next-core-runtime-')
    const input = writeTempFile(dir, 'input.js', '__result = 6 * 7;')
    const automatic = compile(input, null, { runtime: 'auto' })
    const full = transform(input, { runtime: 'full' })
    expect(automatic.code.length).toBeLessThan(full.length)
    expect(runIifeCode(automatic.code).__result).toBe(42)
    expect(runIifeCode(full).__result).toBe(42)
    expect(fs.readdirSync(dir)).toEqual(['input.js'])
  })

  it.each(['invalid', null, true])('rejects invalid runtime mode before reading files: %s', runtime => {
    const input = path.join(makeTempDir('script-vm-next-core-runtime-invalid-'), 'missing.js')
    for (const execute of [
      () => compile(input, null, { runtime: runtime as any }),
      () => transform(input, { runtime: runtime as any }),
    ]) {
      expect(execute).toThrow(CompileError)
      try { execute() } catch (error) {
        expect(error).toMatchObject({ code: 'INVALID_OPTION', stage: 'input', filename: input })
      }
    }
  })

  it('shares the source pipeline while preserving default paths and no-output transform', () => {
    const dir = makeTempDir('script-vm-next-core-node-')
    const source = '__result = 6 * 7;'
    const input = writeTempFile(dir, 'input.js', source)
    const output = compile(input, undefined, { format: 'iife' })
    expect(output.code).toBe(compileSource(source).code)
    expect(fs.readFileSync(path.join(dir, 'input.vm.js'), 'utf8')).toBe(output.code)
    fs.unlinkSync(path.join(dir, 'input.vm.js'))
    expect(transform(input, { format: 'iife' })).toBe(output.code)
    expect(fs.existsSync(path.join(dir, 'input.vm.js'))).toBe(false)
  })

  it('wraps missing file errors with structured diagnostics', () => {
    const input = path.join(makeTempDir('script-vm-next-core-missing-'), 'missing.js')
    expect(() => compile(input, null)).toThrow(CompileError)
    try {
      compile(input, null)
    } catch (error) {
      expect(error).toMatchObject({ code: 'IO_ERROR', stage: 'read', filename: input })
    }
  })
})
