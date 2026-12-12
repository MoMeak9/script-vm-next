import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileModule, CompileError } from '../index'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

interface Observation {
  status: number | null
  stdout: string
  /** First `XxxError: message` line printed for an uncaught error. */
  error: string | null
}

function run(files: Record<string, string>, entry: string): Observation {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-module-')))
  directories.push(directory)
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(directory, name), source)
  const result = spawnSync(process.execPath, [path.join(directory, entry)], { encoding: 'utf8', timeout: 10_000 })
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    error: result.stderr.split('\n').find(line => /^\w*Error\b/.test(line))?.trim() ?? null,
  }
}

/**
 * Run the same graph natively and with `virtualize` replaced by compileModule
 * output. Compilation uses a filename that does not exist and happens before
 * any dependency is written, so nothing can be read or resolved.
 */
function differential(
  files: Record<string, string>, virtualize: string[], entry = 'main.mjs',
  options: Parameters<typeof compileModule>[1] = {},
) {
  const compiled = { ...files }
  for (const name of virtualize) {
    compiled[name] = compileModule(files[name], { filename: path.join('/script-vm-missing', name), ...options }).code
    expect(compiled[name]).toContain('__scriptvmRun')
  }
  return { native: run(files, entry), vm: run(compiled, entry) }
}

const print = (expression: string) => `console.log(JSON.stringify(${expression}));\n`

describe('compileModule', () => {
  it('keeps missing named exports a native link-time SyntaxError', () => {
    const { native, vm } = differential({
      'dep.mjs': 'export const present = 1;\n',
      'virtual.mjs': "import { missing } from './dep.mjs';\nexport const value = 1;\nexport function read() { return missing; }\n",
      'main.mjs': "import { value } from './virtual.mjs';\n" + print('value'),
    }, ['virtual.mjs'])
    expect(native.status).not.toBe(0)
    expect(native.error).toMatch(/^SyntaxError: .*does not provide an export named 'missing'/)
    expect(vm).toEqual(native)
  })

  it('publishes export let updates, var exports and default function exports as live bindings', () => {
    const { native, vm } = differential({
      'counter.mjs': [
        'export let count = 0;',
        'export var label = "counter";',
        'export function increment() { count++; label = "changed"; }',
        'export default function current() { return count; }',
        'export async function later() { await null; count += 10; }',
      ].join('\n'),
      'main.mjs': [
        "import current, { count, label, increment, later } from './counter.mjs';",
        'const seen = [count, label, current(), current.name, increment.length];',
        'increment(); increment();',
        'seen.push(count, label, current());',
        'await later();',
        'seen.push(count);',
        print('seen'),
      ].join('\n'),
    }, ['counter.mjs'])
    expect(native).toEqual({ status: 0, stdout: '[0,"counter",0,"current",0,2,"changed",2,12]', error: null })
    expect(vm).toEqual(native)
  })

  it('links re-exports, export * and namespace re-exports natively with live bindings', () => {
    const { native, vm } = differential({
      'a.mjs': 'export const a = "a";\n',
      'b.mjs': 'export const own = "shadowed"; export let live = 1; export function bump() { live++; }\nexport default "b-default";\n',
      'c.mjs': 'export const c = "c";\n',
      're.mjs': [
        "export { a as renamed } from './a.mjs';",
        "export * from './b.mjs';",
        "export * as ns from './c.mjs';",
        "import { a } from './a.mjs';",
        'export { a };',
        'export const own = "own";',
      ].join('\n'),
      'main.mjs': [
        "import * as re from './re.mjs';",
        'const before = Object.keys(re).map(key => [key, key === "ns" ? Object.keys(re.ns) : re[key] instanceof Function ? "fn" : re[key]]);',
        're.bump();',
        print('[before, re.live, re.default, re.ns.c]'),
      ].join('\n'),
    }, ['re.mjs'])
    expect(native.status).toBe(0)
    expect(JSON.parse(native.stdout)[1]).toBe(2)
    expect(vm).toEqual(native)
  })

  it('preserves original specifiers and the evaluation order of side-effect imports', () => {
    const { native, vm } = differential({
      'one.mjs': '(globalThis.order ??= []).push("one");\n',
      'two.mjs': '(globalThis.order ??= []).push("two"); export const two = 2;\n',
      'three.mjs': '(globalThis.order ??= []).push("three");\n',
      'mid.mjs': "import './one.mjs';\nexport * from './two.mjs';\nimport './three.mjs?query';\n(globalThis.order ??= []).push('mid');\n",
      'main.mjs': "import { two } from './mid.mjs';\n" + print('[globalThis.order, two]'),
    }, ['mid.mjs'])
    expect(native).toEqual({ status: 0, stdout: '[["one","two","three","mid"],2]', error: null })
    expect(vm).toEqual(native)
  })

  it('matches native cycles: early calls to exported functions and reads of uninitialized bindings', () => {
    const files = {
      'vm.mjs': [
        "import { nativeValue, nativeEarly } from './native.mjs';",
        'export function helper(value) { return "helper:" + value; }',
        'export function readNative() { try { return nativeValue; } catch (error) { return error.name; } }',
        'export let later = "later";',
        'export var hoisted = "hoisted";',
        'export const early = nativeEarly;',
      ].join('\n'),
      'native.mjs': [
        "import { helper, readNative, later, hoisted } from './vm.mjs';",
        'export const fromHelper = helper(1);',
        'export const nativeRead = readNative();',
        'let laterError; try { later; } catch (error) { laterError = error.name; }',
        'export { laterError };',
        'export const hoistedEarly = hoisted;',
        'export function nativeEarly() { return "native-fn"; }',
        'export const nativeValue = "nv";',
      ].join('\n'),
      'main.mjs': [
        "import * as vm from './vm.mjs';",
        "import * as native from './native.mjs';",
        print('[native.fromHelper, native.nativeRead, native.laterError, native.hoistedEarly, vm.readNative(), vm.later, vm.hoisted, vm.early(), vm.helper.name]'),
      ].join('\n'),
    }
    const { native, vm } = differential(files, ['vm.mjs'])
    expect(native).toEqual({
      status: 0,
      stdout: '["helper:1","ReferenceError","ReferenceError",null,"nv","later","hoisted","native-fn","helper"]',
      error: null,
    })
    expect(vm).toEqual(native)
  })

  it('matches native cycles when the VM module evaluates first and reads native bindings early', () => {
    const files = {
      'native.mjs': [
        "import { observed } from './vm.mjs';",
        'export let value = "native";',
        'export function call() { return "called"; }',
        'export const seen = observed;',
      ].join('\n'),
      'vm.mjs': [
        "import { value, call } from './native.mjs';",
        'let early; try { early = value; } catch (error) { early = error.name; }',
        'export const observed = [early, call()];',
      ].join('\n'),
      'main.mjs': "import { seen } from './native.mjs';\n" + print('seen'),
    }
    const { native, vm } = differential(files, ['vm.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["ReferenceError","called"]', error: null })
    expect(vm).toEqual(native)
  })

  it('resolves dynamic import() relative to the module location at run time', () => {
    const { native, vm } = differential({
      'lazy.mjs': 'export const lazy = "lazy";\n',
      'loader.mjs': "export function load() { return import('./lazy.mjs'); }\n",
      'main.mjs': "import { load } from './loader.mjs';\nconst { lazy } = await load();\n" + print('lazy'),
    }, ['loader.mjs'])
    expect(native).toEqual({ status: 0, stdout: '"lazy"', error: null })
    expect(vm).toEqual(native)
  })

  it('reads import.meta from the host module', () => {
    const { native, vm } = differential({
      'sibling.mjs': 'export const sibling = true;\n',
      'meta.mjs': [
        'export const file = new URL(import.meta.url).pathname.split("/").pop();',
        'export const sibling = new URL("./sibling.mjs", import.meta.url).pathname.split("/").pop();',
        'export const resolved = import.meta.resolve("./sibling.mjs").split("/").pop();',
        'export const same = () => import.meta === import.meta;',
      ].join('\n'),
      'main.mjs': "import * as meta from './meta.mjs';\n" + print('[meta.file, meta.sibling, meta.resolved, meta.same()]'),
    }, ['meta.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["meta.mjs","sibling.mjs","sibling.mjs",true]', error: null })
    expect(vm).toEqual(native)
  })

  it('spells literal dynamic imports and import.meta.hot use as static host syntax', () => {
    const output = compileModule([
      "export const load = () => import('./lazy.mjs');",
      'export const loadTemplate = () => import(`./other.mjs`);',
      'export const computed = name => import(name);',
      "if (import.meta.hot) import.meta.hot.accept('./dep.mjs', () => {});",
    ].join('\n'), { filename: 'hot.mjs' }).code
    expect(output).toContain('case "./lazy.mjs": return import("./lazy.mjs");')
    expect(output).toContain('case "./other.mjs": return import("./other.mjs");')
    expect(output).toContain('return import(s);')
    expect(output).toContain('if (false) { import.meta.hot.accept("./dep.mjs"); }')
    expect(compileModule('import.meta.hot.accept();', { filename: 'self.mjs' }).code)
      .toContain('if (false) { import.meta.hot.accept(); }')
    expect(compileModule('export const x = 1;').code).not.toContain('import.meta')
  })

  it('matches native top-level await publication and ordering', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        "globalThis.log = ['start'];",
        "export let state = 'before';",
        "log.push('declared', state);",
        "export const value = await Promise.resolve(42).then(x => (log.push('tick'), x));",
        "log.push('resumed'); state = 'after';",
        "export let late = await Promise.resolve('late');",
        "log.push('done', late);",
      ].join('\n'),
      'main.mjs': "import * as mod from './virtual.mjs';\n" + print('[globalThis.log, mod.value, mod.state, mod.late]'),
    }, ['virtual.mjs'])
    expect(native).toEqual({
      status: 0, stdout: '[["start","declared","before","tick","resumed","done","late"],42,"after","late"]', error: null,
    })
    expect(vm).toEqual(native)
  })

  it('runs top-level for-await over sync and thenable iterables', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        'export const out = [];',
        'for await (const value of [Promise.resolve(1), 2, { then(resolve) { resolve(3); } }]) out.push(value);',
      ].join('\n'),
      'main.mjs': "import { out } from './virtual.mjs';\n" + print('out'),
    }, ['virtual.mjs'])
    expect(native).toEqual({ status: 0, stdout: '[1,2,3]', error: null })
    expect(vm).toEqual(native)
  })

  it('propagates top-level await rejections and evaluates a failed module once', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        "globalThis.log = [];",
        "log.push('start');",
        "export const value = await Promise.reject(new Error('boom'));",
      ].join('\n'),
      'main.mjs': [
        "globalThis.log = [];",
        'for (let attempt = 0; attempt < 2; attempt++) {',
        "  try { await import('./virtual.mjs'); } catch (error) { log.push(error.message); }",
        '}',
        print('log'),
      ].join('\n'),
    }, ['virtual.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["start","boom","boom"]', error: null })
    expect(vm).toEqual(native)
  })

  it('matches native top-level await in a cycle', () => {
    const { native, vm } = differential({
      'a.mjs': [
        "import './b.mjs';",
        "export let a = 'a';",
        "export const done = await Promise.resolve('a-done');",
      ].join('\n'),
      'b.mjs': [
        "import { a } from './a.mjs';",
        'export const read = () => a;',
        "export const done = await Promise.resolve('b-done');",
      ].join('\n'),
      'main.mjs': [
        "import { read, done as bDone } from './b.mjs';",
        "import { done as aDone } from './a.mjs';",
        print('[read(), aDone, bDone]'),
      ].join('\n'),
    }, ['a.mjs', 'b.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["a","a-done","b-done"]', error: null })
    expect(vm).toEqual(native)
  })

  it('links JSON modules and re-exports with their import attributes', () => {
    const { native, vm } = differential({
      'data.json': '{"x":42,"nested":{"__proto__":{"polluted":true}}}',
      'virtual.mjs': [
        "import data from './data.json' with { type: 'json' };",
        "export { default as forwarded } from './data.json' with { type: 'json' };",
        'export const out = [data.x, Object.prototype.hasOwnProperty.call(data.nested, "__proto__"), data.nested.__proto__.polluted];',
      ].join('\n'),
      'main.mjs': "import { out, forwarded } from './virtual.mjs';\n" + print('[out, forwarded.x, forwarded.nested.__proto__.polluted]'),
    }, ['virtual.mjs'], 'main.mjs', { target: 'es2025' })
    expect(native).toEqual({ status: 0, stdout: '[[42,true,true],42,true]', error: null })
    expect(vm).toEqual(native)

    const output = compileModule("import data from './d.json' with { type: 'json' };\nexport default data.x;\n", { filename: 'json.mjs', target: 'es2025' })
    expect(output.code).toMatch(/from "\.\/d\.json" with \{ "type": "json" \}/)
  })

  it('accepts module-level await in computed method keys', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        "export class C { [await Promise.resolve('a')]() { return 'c'; } }",
        "export const o = { [await Promise.resolve('m')]() { return 'o'; } };",
        'export const value = [Object.getOwnPropertyNames(C.prototype), Object.getOwnPropertyNames(o)];',
      ].join('\n'),
      'main.mjs': "import { C, o, value } from './virtual.mjs';\n" + print('[new C().a(), o.m(), value]'),
    }, ['virtual.mjs'])
    expect(native).toEqual({
      status: 0, stdout: '["c","o",[["constructor","a"],["m"]]]', error: null,
    })
    expect(vm).toEqual(native)
  })

  it('reports unsupported import attributes at their source position', () => {
    let error: CompileError | undefined
    try {
      compileModule("import data from './d.css' with { type: 'css' };\nexport default data;\n", { filename: '/nowhere/style.mjs' })
    } catch (caught) {
      error = caught as CompileError
    }
    expect(error).toBeInstanceOf(CompileError)
    expect(error).toMatchObject({
      code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: '/nowhere/style.mjs', line: 1, column: 35,
    })
    expect(error!.message).toMatch(/only \{ type: 'json' \} is available/)

    expect(() => compileModule([
      "import data from './d.json' with { type: 'json' };",
      "import plain from './d.json';",
      'export default [data, plain];',
    ].join('\n'), { filename: '/nowhere/both.mjs' })).toThrow(/both with and without/)
  })

  it('reads no files and validates its options', () => {
    const output = compileModule("import x from './does-not-exist.mjs';\nexport default x;\n", { filename: '/nowhere/entry.mjs' })
    expect(output.code).toContain('"./does-not-exist.mjs"')
    expect(output.watchFiles).toBeUndefined()
    expect(() => compileModule('export const = 1;')).toThrow(CompileError)
    expect(compileModule("import data from './x.json' with { type: 'json' };\nexport default data;", { target: 'es2025' }).code)
      .toContain('with { "type": "json" }')
    expect(compileModule('await null; export const x = 1;').code).toContain('__vm_AwaitRecord')
    expect(() => compileModule('export {}', { externalizeAll: false as true })).toThrow(/externalizeAll/)
    expect(() => compileModule(42 as unknown as string)).toThrow(/Source must be a string/)
  })
})
