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

function compare(files: Record<string, string>, virtual: string[], shared: boolean) {
  const dir = fixture(files)
  const expected = run(dir)
  if (shared) writeFileSync(join(dir, 'runtime.mjs'), createSharedRuntime().code)
  for (const name of virtual) {
    const filename = join(dir, name)
    const runtime = shared ? { sharedRuntime: 'import' as const, runtimeImport: './runtime.mjs' } : {}
    writeFileSync(filename, compileModule(files[name], { filename, ...runtime }).code)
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

