import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compile, CompileError } from '../index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Observation {
  status: number | null
  stdout: string
  /** First `XxxError: message` line printed for an uncaught error. */
  error: string | null
}

function fixture(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'script-vm-tla-')))
  dirs.push(dir)
  for (const [name, source] of Object.entries(files)) {
    const file = join(dir, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  return dir
}

function run(dir: string, entry = 'main.mjs'): Observation {
  const result = spawnSync(process.execPath, [join(dir, entry)], { encoding: 'utf8', timeout: 10_000 })
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    error: result.stderr.split('\n').find(line => /^\w*Error\b/.test(line))?.trim() ?? null,
  }
}

const print = (expression: string) => `console.log(JSON.stringify(${expression}));\n`

/**
 * Run the same graph natively and with the listed modules replaced by file API
 * ESM output. Output keeps the source path, so import.meta identity and
 * relative imports refer to the same location as the native module.
 */
function differential(files: Record<string, string>, virtualize: string[], entry = 'main.mjs') {
  const native = run(fixture(files), entry)
  const dir = fixture(files)
  for (const name of virtualize) {
    const file = join(dir, name)
    writeFileSync(file, compile(file, null).code)
  }
  return { native, vm: run(dir, entry) }
}

describe('file API top-level await', () => {
  it('awaits the module before publishing exports and running the importer', () => {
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

  it('evaluates multiple asynchronous dependencies in native order through a diamond', () => {
    const { native, vm } = differential({
      'shared.mjs': [
        "globalThis.log = [];",
        "log.push('shared:start');",
        "await null;",
        "log.push('shared:end');",
        'export const shared = 1;',
      ].join('\n'),
      'left.mjs': [
        "import { shared } from './shared.mjs';",
        "log.push('left:start');",
        'await null;',
        "log.push('left:end');",
        'export const left = shared + 1;',
      ].join('\n'),
      'right.mjs': [
        "import { shared } from './shared.mjs';",
        "log.push('right:start');",
        'await null;',
        "log.push('right:end');",
        'export const right = shared + 2;',
      ].join('\n'),
      'main.mjs': [
        "import { left } from './left.mjs';",
        "import { right } from './right.mjs';",
        "log.push('main');",
        print('[log, left, right]'),
      ].join('\n'),
    }, ['main.mjs'])
    expect(native.status).toBe(0)
    expect(vm).toEqual(native)
  })

  it('propagates rejections, evaluates once, and caches the failed evaluation', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        "log.push('start');",
        "export const value = await Promise.reject(new Error('boom'));",
      ].join('\n'),
      'main.mjs': [
        'globalThis.log = [];',
        'for (let attempt = 0; attempt < 2; attempt++) {',
        "  try { await import('./virtual.mjs'); } catch (error) { log.push(error.message); }",
        '}',
        print('log'),
      ].join('\n'),
    }, ['virtual.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["start","boom","boom"]', error: null })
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

  it('keeps module evaluation single-shot with competing importers', () => {
    const { native, vm } = differential({
      'shared.mjs': [
        "log.push('shared:start');",
        "await new Promise(resolve => setTimeout(resolve, 5));",
        "log.push('shared:end');",
        'export const value = 7;',
      ].join('\n'),
      'main.mjs': [
        'globalThis.log = [];',
        "const [a, b] = await Promise.all([import('./shared.mjs'), import('./shared.mjs')]);",
        "log.push(a === b, a.value);",
        print('log'),
      ].join('\n'),
    }, ['shared.mjs'])
    expect(native).toEqual({ status: 0, stdout: '["shared:start","shared:end",true,7]', error: null })
    expect(vm).toEqual(native)
  })

  it('rejects top-level await in a bundled cycle with the original position', () => {
    const dir = fixture({
      'a.mjs': "import './b.mjs';\nexport const a = 1;\n",
      'b.mjs': "import './a.mjs';\nexport const b = await 1;\n",
    })
    let error: CompileError | undefined
    try {
      compile(join(dir, 'a.mjs'), null)
    } catch (caught) {
      error = caught as CompileError
    }
    expect(error).toBeInstanceOf(CompileError)
    expect(error).toMatchObject({
      code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: join(dir, 'b.mjs'), line: 2, column: 18,
    })
    expect(error!.message).toMatch(/cyclic bundled graph/)
  })
})

describe('file API import attributes', () => {
  it('treats await in computed method keys as module-level', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        "const key = await Promise.resolve('a');",
        "export class C { [key]() { return 'c'; } }",
        "export const o = { [await Promise.resolve('m')]() { return 'o'; } };",
        'export const value = [key, Object.getOwnPropertyNames(C.prototype), Object.getOwnPropertyNames(o)];',
      ].join('\n'),
      'main.mjs': "import { C, o, value } from './virtual.mjs';\nconsole.log(JSON.stringify([new C().a(), o.m(), value]));\n",
    }, ['virtual.mjs'])
    expect(native).toEqual({
      status: 0, stdout: '["c","o",["a",["constructor","a"],["m"]]]', error: null,
    })
    expect(vm).toEqual(native)
  })

  it('inlines JSON modules with own __proto__ keys and live default exports', () => {
    const { native, vm } = differential({
      'data.json': '{"x":42,"nested":{"__proto__":{"polluted":true}}}',
      'virtual.mjs': [
        "import data from './data.json' with { type: 'json' };",
        "export { default as forwarded } from './data.json' with { type: 'json' };",
        'export const out = [data.x, Object.prototype.hasOwnProperty.call(data.nested, "__proto__"), data.nested.__proto__.polluted];',
      ].join('\n'),
      'main.mjs': "import { out, forwarded } from './virtual.mjs';\n" + print('[out, forwarded.x, forwarded.nested.__proto__.polluted]'),
    }, ['virtual.mjs'])
    expect(native).toEqual({ status: 0, stdout: '[[42,true,true],42,true]', error: null })
    expect(vm).toEqual(native)
  })

  it('preserves non-finite numbers from an inlined JSON module', () => {
    const { native, vm } = differential({
      'data.json': '{"max":1e400,"min":-1e400,"zero":-0,"list":[1e400,-1e400]}',
      'main.mjs': [
        "import data from './data.json' with { type: 'json' };",
        "console.log([String(data.max), String(data.min), Object.is(data.zero, -0), data.list.map(String).join('|')].join(','));",
      ].join('\n'),
    }, ['main.mjs'])
    expect(native).toEqual({ status: 0, stdout: 'Infinity,-Infinity,true,Infinity|-Infinity', error: null })
    expect(vm).toEqual(native)
  })

  it('requires the JSON attribute, a JSON file, and a supported type', () => {
    const missing = fixture({ 'main.mjs': "import data from './data.json';\nexport default data;\n", 'data.json': '{"x":1}' })
    expect(() => compile(join(missing, 'main.mjs'), null)).toThrow(/requires the import attribute \{ type: 'json' \}/)

    const wrongFile = fixture({ 'main.mjs': "import data from './data.mjs' with { type: 'json' };\n", 'data.mjs': 'export default {};\n' })
    expect(() => compile(join(wrongFile, 'main.mjs'), null)).toThrow(/requires a \.json file/)

    const unsupported = fixture({ 'main.mjs': "import sheet from './sheet.css' with { type: 'css' };\n" })
    let error: CompileError | undefined
    try {
      compile(join(unsupported, 'main.mjs'), null)
    } catch (caught) {
      error = caught as CompileError
    }
    expect(error).toMatchObject({ code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: join(unsupported, 'main.mjs'), line: 1 })
    expect(error!.message).toMatch(/only \{ type: 'json' \}/)
  })

  it('reports invalid JSON at its own position', () => {
    const dir = fixture({ 'main.mjs': "import data from './data.json' with { type: 'json' };\n", 'data.json': '{"x":\n}' })
    let error: CompileError | undefined
    try {
      compile(join(dir, 'main.mjs'), null)
    } catch (caught) {
      error = caught as CompileError
    }
    expect(error).toMatchObject({ code: 'BUNDLE_ERROR', stage: 'bundle', filename: join(dir, 'data.json'), line: 2 })
  })

  it('rejects one specifier that is imported both with and without the attribute', () => {
    const dir = fixture({
      'main.mjs': [
        "import data from './data.json' with { type: 'json' };",
        "import plain from './data.json';",
        'export default [data, plain];',
      ].join('\n'),
      'data.json': '{"x":1}',
    })
    expect(() => compile(join(dir, 'main.mjs'), null)).toThrow(/both with and without/)
  })
})

describe('file API import.meta', () => {
  it('uses the output module identity for an entry without imports', () => {
    const { native, vm } = differential({
      'virtual.mjs': [
        'export const out = [',
        "  import.meta.url.endsWith('/virtual.mjs'),",
        "  new URL('./sibling.mjs', import.meta.url).pathname.endsWith('/sibling.mjs'),",
        "  import.meta.resolve('./sibling.mjs').endsWith('/sibling.mjs'),",
        '  import.meta === import.meta,',
        '];',
      ].join('\n'),
      'sibling.mjs': 'export const sibling = true;\n',
      'main.mjs': "import { out } from './virtual.mjs';\n" + print('out'),
    }, ['virtual.mjs'])
    expect(native).toEqual({ status: 0, stdout: '[true,true,true,true]', error: null })
    expect(vm).toEqual(native)
  })

  it('rejects import.meta in an inlined dependency with its own position', () => {
    const dir = fixture({
      'main.mjs': "import { url } from './dep.mjs';\nexport default url;\n",
      'dep.mjs': '// header\nexport const url = import.meta.url;\n',
    })
    let error: CompileError | undefined
    try {
      compile(join(dir, 'main.mjs'), null)
    } catch (caught) {
      error = caught as CompileError
    }
    expect(error).toMatchObject({
      code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: join(dir, 'dep.mjs'), line: 2, column: 20,
    })
    expect(error!.message).toMatch(/cannot keep that module's own URL/)
  })
})
