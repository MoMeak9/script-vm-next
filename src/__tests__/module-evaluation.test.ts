import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compile, compileModule, createSharedRuntime } from '../index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(files: Record<string, string>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'script-vm-evaluation-')))
  dirs.push(dir)
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), source)
  }
  return dir
}

function run(dir: string) {
  return execFileSync(process.execPath, [join(dir, 'main.mjs')], { encoding: 'utf8', timeout: 10_000 }).trim()
}

function compare(
  files: Record<string, string>, virtual: string[], shared: boolean,
  options: Parameters<typeof compileModule>[1] = {},
) {
  const dir = fixture(files)
  const expected = run(dir)
  if (shared) writeFileSync(join(dir, 'runtime.mjs'), createSharedRuntime().code)
  for (const name of virtual) {
    const filename = join(dir, name)
    const runtime = shared ? { sharedRuntime: 'import' as const, runtimeImport: './runtime.mjs' } : {}
    writeFileSync(filename, compileModule(files[name], { filename, ...runtime, ...options }).code)
  }
  expect(run(dir)).toBe(expected)
  return expected
}

describe('module evaluation across native ESM cycles', () => {
  const cycle = {
    'main.mjs': `import { observations } from './entry.mjs'; console.log(JSON.stringify(observations))`,
    'entry.mjs': `
      import { read, captured } from './observer.mjs'
      export function fn() { return fn }
      export { fn as alias }
      export const observations = [read(), captured === fn, captured() === fn]
      export var v = 1, snapshot = read()
      observations.push(snapshot)
      export let x = 42, y = read()
      observations.push(y)
      x++
      observations.push(read())
      export class C {}
      observations.push(read())
      export let [a, b = read()] = [7]
      observations.push(b)
      export default 5
      observations.push(read())
      fn = () => 9
      observations.push(captured === fn, fn(), captured() === fn)
    `,
    'observer.mjs': `
      import * as entry from './entry.mjs'
      export const captured = entry.fn
      export function read() {
        return ['v','x','C','a','default'].map(k => {
          try { const value = entry[k]; return k === 'C' ? value.name : value }
          catch (e) { return e.name }
        })
      }
    `,
  }

  it.each([false, true])('publishes each initialization without reading later TDZ bindings (shared=%s)', shared => {
    for (const virtual of [['entry.mjs'], ['entry.mjs', 'observer.mjs']]) {
      const expected = JSON.parse(compare(cycle, virtual, shared))
      expect(expected[0]).toEqual([null, 'ReferenceError', 'ReferenceError', 'ReferenceError', 'ReferenceError'])
      expect(expected[4][1]).toBe(42)
      expect(expected[7][3]).toBe(7)
    }
  })

  it('observes callback writes and partially initialized destructuring when evaluation throws', () => {
    const result = compare({
      'main.mjs': `import('./entry.mjs').catch(e => console.log(e.message, JSON.stringify(globalThis.seen)))`,
      'entry.mjs': `
        import { read } from './observer.mjs'
        export let x = 1
        export function update() { x += 2 }
        export const { a, b } = { a: 2, get b() { read(); throw Error('stop') } }
      `,
      'observer.mjs': `
        import { a, b, x, update } from './entry.mjs'
        export function read() {
          update()
          globalThis.seen = [a, x]
          try { globalThis.seen.push(b) } catch(e) { globalThis.seen.push(e.name) }
        }
      `,
    }, ['entry.mjs'], false)
    expect(result).toBe('stop [2,3,"ReferenceError"]')
  })

  it('keeps anonymous default functions, renamed exports and constructor identity across early calls', () => {
    compare({
      'main.mjs': `import { result } from './entry.mjs'; console.log(JSON.stringify(result))`,
      'entry.mjs': `
        import { before, Klass, instance } from './observer.mjs'
        export default function () { return 42 }
        function C(x) { this.x = x; this.target = new.target }
        export { C as X, C as Y }
        export const result = [before(), Klass === C, instance instanceof C, instance.target === C, instance.x, C.length, C.name]
      `,
      'observer.mjs': `
        import f, { X, Y } from './entry.mjs'
        export const before = f, Klass = X, instance = new Y(7)
      `,
    }, ['entry.mjs'], false)
  })
})

describe('dynamic imports in generated modules', () => {
  const files = {
    'main.mjs': `import { load } from './entry.mjs'; console.log(JSON.stringify(await load()))`,
    'entry.mjs': `import { load } from './lib/loader.mjs'; export { load }`,
    'lib/loader.mjs': `
      export async function load() {
        const name = './leaf.mjs'
        const a = await import('./leaf.mjs')
        const b = await import(name)
        const c = await import(\`./leaf.mjs\`)
        let error
        try { await import('./missing.mjs') } catch(e) { error = e.code }
        return [a.value, a === b, b === c, globalThis.loads, error]
      }
    `,
    'leaf.mjs': 'export const value = 9',
    'missing.mjs': 'export const unexpected = 1',
    'lib/leaf.mjs': 'globalThis.loads = (globalThis.loads || 0) + 1; export const value = 42',
  }
  it('keeps the original importer for literal, template and computed paths, including relocation', () => {
    const dir = fixture(files)
    const expected = run(dir)
    const code = compile(join(dir, 'entry.mjs'), null).code
    expect(expected).toBe('[42,true,true,1,"ERR_MODULE_NOT_FOUND"]')
    expect(run(fixture({ ...files, 'entry.mjs': code }))).toBe(expected)
  })
  it('resolves relative to the original source when writing to another directory', () => {
    const dir = fixture(files)
    const out = fixture({ 'main.mjs': files['main.mjs'] })
    compile(join(dir, 'entry.mjs'), join(out, 'entry.mjs'))
    expect(run(out)).toBe(run(dir))
  })
  it('pins literal package requests to the importing dependency without eagerly evaluating it', () => {
    const sources = {
      ...files,
      'lib/loader.mjs': "export async function load() { return (await import('lazy-pkg')).value }",
      'lib/node_modules/lazy-pkg/package.json': '{"name":"lazy-pkg","type":"module","exports":"./index.js"}',
      'lib/node_modules/lazy-pkg/index.js': 'export const value = 42',
      'node_modules/lazy-pkg/package.json': '{"name":"lazy-pkg","type":"module","exports":"./index.js"}',
      'node_modules/lazy-pkg/index.js': 'export const value = 9',
    }
    const dir = fixture(sources)
    const { code, watchFiles } = compile(join(dir, 'entry.mjs'), null)
    expect(watchFiles).toContain(join(dir, 'lib/node_modules/lazy-pkg/package.json'))
    expect(run(fixture({ ...sources, 'entry.mjs': code }))).toBe('42')
  })
  it('does not silently pick another package when a moved request cannot be resolved', () => {
    const dir = fixture({ ...files, 'lib/loader.mjs': "export function load() { return import('missing-p0-package') }" })
    expect(() => compile(join(dir, 'entry.mjs'), null)).toThrowError(expect.objectContaining({
      code: 'UNSUPPORTED_MODULE', filename: join(dir, 'lib/loader.mjs'), line: 1,
    }))
  })
  it('converts computed names after options evaluation and rejects throwing conversions asynchronously', () => {
    const dir = fixture({
      ...files,
      'lib/loader.mjs': `
        const __vm_import = () => null, __scriptvmRelativeImport = () => null
        export async function load() {
          const log = []
          const value = { [Symbol.toPrimitive](hint) { log.push(hint); return './leaf.mjs' } }
          const a = await import(value, (log.push('options'), {}))
          const b = import({ toString() { throw Error('bad') } })
          log.push('after')
          try { await b } catch(e) { log.push(e.message) }
          return [a.value, log]
        }
      `,
    })
    const expected = run(dir)
    expect(expected).toBe('[42,["options","string","after","bad"]]')
    const entry = join(dir, 'entry.mjs')
    const output = compile(entry, null, { stripMetadata: true, target: 'es2025' })
    writeFileSync(entry, output.code)
    expect(run(dir)).toBe(expected)
  })
  it('keeps import hooks private when several modules share an interpreter', () => {
    const sources = {
      'main.mjs': `import { load as first } from './one/api.mjs'; import { load as second } from './two/api.mjs';
        console.log(JSON.stringify([await first(), await second(), await first(), '__vm_import' in globalThis]))`,
      'one/api.mjs': "export const load = () => import('./data.mjs').then(m => m.x)",
      'two/api.mjs': "export const load = () => import('./data.mjs').then(m => m.x)",
      'one/data.mjs': 'export const x = 1',
      'two/data.mjs': 'export const x = 2',
    }
    const dir = fixture(sources)
    const expected = run(dir)
    writeFileSync(join(dir, 'runtime.mjs'), createSharedRuntime().code)
    for (const name of ['one/api.mjs', 'two/api.mjs'] as const) {
      writeFileSync(join(dir, name), compileModule(sources[name], {
        filename: name, sharedRuntime: 'import', runtimeImport: '../runtime.mjs',
      }).code)
    }
    expect(run(dir)).toBe(expected)
  })
  it('preserves import options and runs each getter once', () => {
    const sources = {
      'main.mjs': files['main.mjs'],
      'entry.mjs': `
        export async function load() {
          let count = 0
          const opts = { get with() { count++; return { type: 'json' } } }
          const a = await import('./data.json', opts)
          const b = await import('./data.json', {with:{type:'json'}})
          let synchronous = true, error
          const p = import('./data.json', { get with() { throw Error('options') } })
            .catch(e => { error = [e.message, synchronous] })
          synchronous = false
          await p
          return [a.default.x, a === b, count, error]
        }
      `,
      'data.json': '{"x":42}',
    }
    const expected = compare(sources, ['entry.mjs'], false, { target: 'es2025' })
    compare(sources, ['entry.mjs'], true, { target: 'es2025' })
    const dir = fixture(sources)
    const code = compile(join(dir, 'entry.mjs'), null, { target: 'es2025' }).code
    expect(run(fixture({ ...sources, 'entry.mjs': code }))).toBe(expected)
  })
})
