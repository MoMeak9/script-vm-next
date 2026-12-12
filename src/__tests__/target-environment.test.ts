import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vm from 'node:vm'
import { parse } from 'acorn'
import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compile, compileModule, compileSource, createSharedRuntime, CompileError,
} from '../index'
import { runIifeCode } from './helpers'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'script-vm-target-')))
  dirs.push(dir)
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source)
  return dir
}

/** First ECMAScript edition whose grammar accepts the generated program. */
function firstEdition(code: string, sourceType: 'script' | 'module' = 'script'): number | null {
  for (let edition = 2015; edition <= 2025; edition += 1) {
    try {
      parse(code, { ecmaVersion: edition as 2015, sourceType, allowHashBang: true })
      return edition
    } catch {
      // Try the next edition.
    }
  }
  return null
}

function compileFailure(run: () => unknown): CompileError {
  try {
    run()
  } catch (error) {
    if (error instanceof CompileError) return error
    throw error
  }
  throw new Error('Expected a CompileError')
}

describe('deployment target', () => {
  it('reports the minimum syntax edition actually required', () => {
    const cases: Array<{ name: string; expected: number; output: () => { code: string; environment: any }; sourceType?: 'module' }> = [
      { name: 'plain script', expected: 2015, output: () => compileSource('this.out = 1', { runtime: 'auto' }) },
      { name: 'exponentiation', expected: 2016, output: () => compileSource('this.out = 2 ** 3', { runtime: 'auto' }) },
      { name: 'async function', expected: 2017, output: () => compileSource('this.out = async function () { await 1 }', { runtime: 'auto' }) },
      { name: 'async generator', expected: 2018, output: () => compileSource('this.out = async function* () { yield 1 }', { runtime: 'auto' }) },
      { name: 'full interpreter', expected: 2018, output: () => compileSource('this.out = 1', { runtime: 'full' }) },
      { name: 'ESM module', expected: 2015, output: () => compileModule('export const out = 1', { runtime: 'auto' }), sourceType: 'module' },
      { name: 'dynamic import', expected: 2020, output: () => compileModule('export const load = () => import("./x.mjs")', { runtime: 'auto' }), sourceType: 'module' },
      { name: 'import.meta', expected: 2020, output: () => compileModule('export const url = import.meta.url', { runtime: 'auto' }), sourceType: 'module' },
      { name: 'namespace re-export', expected: 2020, output: () => compileModule('export * as ns from "./x.mjs"', { runtime: 'auto' }), sourceType: 'module' },
      { name: 'top-level await', expected: 2022, output: () => compileModule('export const out = await 1', { runtime: 'auto' }), sourceType: 'module' },
      {
        name: 'arbitrary export name', expected: 2022,
        output: () => compileModule('const out = 1; export { out as "a-b" }', { runtime: 'auto' }), sourceType: 'module',
      },
    ]
    for (const item of cases) {
      const output = item.output()
      expect(firstEdition(output.code, item.sourceType ?? 'script'), item.name).toBe(item.expected)
      expect(output.environment.syntax.edition, item.name).toBe(item.expected)
      expect(output.environment.target.label).toBe('es2022')
    }
  })

  it('accepts the required edition and rejects the edition below it', () => {
    const samples: Array<{ source: string; editions: number[] }> = [
      { source: 'this.out = 1', editions: [2015] },
      { source: 'this.out = 2 ** 3', editions: [2016] },
      { source: 'this.out = async function () { await 1 }', editions: [2017] },
      { source: 'this.out = async function* () { yield 1 }', editions: [2018] },
    ]
    for (const sample of samples) {
      for (const edition of sample.editions) {
        expect(() => compileSource(sample.source, { target: edition, runtime: 'auto' })).not.toThrow()
        if (edition === 2015) continue
        const error = compileFailure(() => compileSource(sample.source, { target: edition - 1, runtime: 'auto', filename: 'input.js' }))
        expect(error).toMatchObject({ code: 'UNSUPPORTED_FEATURE', stage: 'pack', filename: 'input.js' })
        expect(error.message).toMatch(new RegExp(`ES${edition}`))
        expect(error.message).toMatch(/Raise target/)
      }
    }
  })

  it('names every generated construct above the requested target', () => {
    const error = compileFailure(() => compileModule(
      'export const out = await (async () => 2 ** 3)()', { target: 'es2015', runtime: 'auto', filename: 'module.mjs' },
    ))
    expect(error.code).toBe('UNSUPPORTED_FEATURE')
    expect(error.message).toContain('exponentiation operator (ES2016)')
    expect(error.message).toContain('async functions (ES2017)')
    expect(error.message).toContain('top-level await (ES2022)')
  })

  it('uses identifier export names when the target predates arbitrary names', () => {
    const modern = compileModule('export const out = 1', { runtime: 'auto' })
    expect(modern.code).toContain('as out')
    expect(modern.code).not.toContain('as "out"')
    expect(firstEdition(modern.code, 'module')).toBe(2015)

    const arbitrary = compileModule('const out = 1; export { out as "a-b" }', { runtime: 'auto' })
    expect(arbitrary.code).toContain('as "a-b"')
    expect(firstEdition(arbitrary.code, 'module')).toBe(2022)

    const error = compileFailure(() => compileModule('const out = 1; export { out as "a-b" }', { target: 'es2015' }))
    expect(error.message).toMatch(/arbitrary module export names \(ES2022\)/)
  })

  it('reports syntax, host built-ins and loader requirements separately', () => {
    const asyncScript = compileSource('this.out = async function (value) { return await value }')
    expect(asyncScript.environment.builtins).toEqual(expect.arrayContaining(['Promise', 'Proxy', 'Reflect', 'Symbol', 'WeakMap']))
    expect(asyncScript.environment.module).toMatchObject({
      format: 'iife', externalSpecifiers: [], dynamicImports: [], importMeta: false, topLevelAwait: false, importAttributes: [],
    })

    const module = compileModule([
      "import { helper } from './helper.mjs';",
      "export const load = () => import('./lazy.mjs');",
      'export const out = [helper, import.meta.url];',
    ].join('\n'))
    expect(module.environment.module).toEqual({
      format: 'esm',
      externalSpecifiers: ['./helper.mjs'],
      dynamicImports: ['./lazy.mjs'],
      importMeta: true,
      topLevelAwait: false,
      importAttributes: [],
    })
    expect(module.environment.syntax.edition).toBe(2020)
  })

  it('raises the baseline for import attributes, dynamic import options and namespace re-exports', () => {
    const jsonSource = "import data from './data.json' with { type: 'json' }; export default data;"
    expect(() => compileModule(jsonSource)).toThrow(/static import attributes \(ES2025\)/)
    const attributes = compileModule(jsonSource, { target: 'es2025' })
    expect(attributes.environment.target.label).toBe('es2025')
    expect(attributes.environment.syntax.edition).toBe(2025)
    expect(attributes.environment.module.importAttributes).toEqual(['type=json'])
    expect(firstEdition(attributes.code, 'module')).toBe(2025)

    const optionsSource = "export const load = () => import('./x.json', { with: { type: 'json' } });"
    expect(() => compileModule(optionsSource, { target: 'es2024' })).toThrow(/dynamic import options \(ES2025\)/)
    const options = compileModule(optionsSource, { target: 'es2025' })
    expect(firstEdition(options.code, 'module')).toBe(2025)

    const namespace = compileModule('export * as ns from "./x.mjs"', { target: 'es2020' })
    expect(firstEdition(namespace.code, 'module')).toBe(2020)
    const rejected = compileFailure(() => compileModule('export * as ns from "./x.mjs"', { target: 'es2019' }))
    expect(rejected.message).toContain('namespace re-exports (export * as) (ES2020)')
    expect(rejected.message).not.toContain('arbitrary module export names')
  })

  it('escapes line separators instead of raising the syntax baseline', () => {
    const output = compileSource('this.out = "\\u2028\\u2029"', { target: 'es2015', runtime: 'auto' })
    expect(output.environment.syntax.edition).toBe(2015)
    expect(output.code).not.toMatch(/[\u2028\u2029]/)
    expect(firstEdition(output.code)).toBe(2015)
    expect(runIifeCode(output.code).out).toBe('\u2028\u2029')
  })

  it('does not require the ES2019 Symbol.description getter', () => {
    const context = vm.createContext({})
    vm.runInContext('delete Symbol.prototype.description', context)
    vm.runInContext(compileSource(`
      const key = Symbol('description');
      const object = { [key]: function () {}, method() {}, [Symbol()]: 1 };
      class Example { [Symbol('method')]() {} }
      globalThis.__result = [object[key].name, new Example() instanceof Example];
    `, { target: 'es2015' }).code, context)
    expect(context.__result).toEqual(['[description]', true])
  })

  it('reports host built-ins for BigInt and async iteration', () => {
    const bigint = compileSource('this.out = 1n')
    expect(bigint.environment.builtins).toContain('BigInt')
    expect(bigint.environment.syntax.edition).toBe(2015)

    const iteration = compileSource('this.out = async function* () { yield* [1] }')
    expect(iteration.environment.builtins).toEqual(expect.arrayContaining(['Symbol.asyncIterator', 'Promise']))
  })

  it('checks the shared interpreter against the same target', () => {
    expect(() => createSharedRuntime({ target: 'es2017' })).toThrow(/async generator functions \(ES2018\)/)
    expect(() => createSharedRuntime({ target: 'es2018' })).not.toThrow()
    expect(firstEdition(createSharedRuntime({ target: 'es2018' }).code, 'module')).toBe(2018)

    const sync = compileSource('this.out = 1').artifact.runtimeRequirements
    const syncRuntime = createSharedRuntime({ runtime: 'auto', requirements: [sync], target: 'es2015' })
    expect(() => createSharedRuntime({ runtime: 'auto', requirements: [sync], target: 'es2015' })).not.toThrow()
    expect(firstEdition(syncRuntime.code, 'module')).toBe(2015)
    const asyncRequirements = compileSource('this.out = async function () { await 1 }').artifact.runtimeRequirements
    expect(() => createSharedRuntime({ runtime: 'auto', requirements: [asyncRequirements], target: 'es2016' }))
      .toThrow(/async functions \(ES2017\)/)
    expect(firstEdition(createSharedRuntime({ runtime: 'auto', requirements: [asyncRequirements], target: 'es2017' }).code, 'module'))
      .toBe(2017)
  })

  it('rejects invalid target options', () => {
    expect(() => compileSource('this.out = 1', { target: 'es5' as never })).toThrow(/target must be/)
    expect(() => compileSource('this.out = 1', { target: 2026 as never })).toThrow(/target must be/)
    expect(() => compileSource('this.out = 1', { target: {} as never })).toThrow(/target must be/)
    expect(() => compileSource('this.out = 1', { target: 'es6' })).not.toThrow()
  })
})

describe('target regular expression support', () => {
  it('reports a pattern feature at the literal position', () => {
    const error = compileFailure(() => compileSource('this.out = /(?<=a)b/.test("ab")', {
      target: 'es2017', filename: 'regex.js',
    }))
    expect(error).toMatchObject({
      code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename: 'regex.js', line: 1, column: 12,
    })
    expect(error.message).toContain('RegExp lookbehind assertions (ES2018)')
  })

  it('reports flags, Unicode property escapes and pattern modifiers', () => {
    expect(compileFailure(() => compileSource('this.out = /a/d', { target: 'es2021' })).message)
      .toContain('RegExp d flag (ES2022)')
    expect(compileFailure(() => compileSource('this.out = /\\p{Letter}/u', { target: 'es2017' })).message)
      .toContain('Unicode property escapes (ES2018)')
    // Property escapes inside a character class are the same ES2018 feature.
    expect(compileFailure(() => compileSource('this.out = /[\\p{L}]/u', { target: 'es2017' })).message)
      .toContain('Unicode property escapes (ES2018)')
    expect(compileFailure(() => compileSource('this.out = /[^\\p{L}0-9]/u', { target: 'es2015' })).message)
      .toContain('Unicode property escapes (ES2018)')
    // Group names may be written with unicode escapes.
    expect(compileFailure(() => compileSource('this.out = /(?<\\u0061>b)/u', { target: 'es2017' })).message)
      .toContain('RegExp named capture groups (ES2018)')
    expect(() => compileSource('this.out = /[\\p{L}]/', { target: 'es2015' })).not.toThrow()
    expect(() => compileSource('this.out = /[\\p{L}]/u', { target: 'es2018' })).not.toThrow()
    expect(compileFailure(() => compileSource('this.out = /a/s', { target: 'es2017' })).message)
      .toContain('RegExp s flag (ES2018)')
    expect(() => compileSource('this.out = /(?<=a)b/', { target: 'es2018' })).not.toThrow()
  })

  it('classifies a build-host rejection as a syntax error and a build-host acceptance as a target diagnostic', () => {
    let hostAcceptsModifiers = true
    try {
      new RegExp('(?i:a)')
    } catch {
      hostAcceptsModifiers = false
    }
    if (hostAcceptsModifiers) {
      expect(compileFailure(() => compileSource('this.out = /(?i:a)/', { target: 'es2024' })).message)
        .toContain('RegExp pattern modifiers (ES2025)')
      expect(() => compileSource('this.out = /(?i:a)/', { target: 'es2025' })).not.toThrow()
    } else {
      const error = compileFailure(() => compileSource('this.out = /(?i:a)/', { target: 'es2025', filename: 'newer.js' }))
      expect(error).toMatchObject({ code: 'SYNTAX_ERROR', stage: 'parse', filename: 'newer.js' })
    }
  })

  it('checks bundled dependencies at their own file and position', () => {
    const dir = fixture({
      'main.mjs': "import { out } from './dep.mjs';\nexport default out;\n",
      'dep.mjs': '// header\nexport const out = /(?<=a)b/.test("ab");\n',
    })
    const error = compileFailure(() => compile(join(dir, 'main.mjs'), null, { target: 'es2017' }))
    expect(error).toMatchObject({
      code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename: join(dir, 'dep.mjs'), line: 2, column: 20,
    })
  })
})

describe('target output verification', () => {
  it('runs accepted output in a real host for every promised edition', () => {
    for (let edition = 2015; edition <= 2025; edition += 1) {
      const output = compileSource('this.out = (function (value) { return value + 1 })(41)', { target: edition, runtime: 'auto' })
      expect(firstEdition(output.code), `es${edition}`).toBeLessThanOrEqual(edition)
      expect(runIifeCode(output.code).out).toBe(42)
      expect(output.artifact.bytecode.length).toBeGreaterThan(0)
    }
  })

  it('executes an ESM module at its reported edition', async () => {
    const dir = fixture({})
    const code = compileModule('export const out = await Promise.resolve(42)', { target: 'es2022' }).code
    const file = join(dir, 'module.mjs')
    writeFileSync(file, code)
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const m = await import(${JSON.stringify(file)}); console.log(m.out)`], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('42')
    expect(firstEdition(code, 'module')).toBe(2022)
    expect(readFileSync(file, 'utf8')).toContain('__scriptvmRun')
  })

  it('emits runnable CommonJS output at the requested edition', () => {
    const dir = fixture({ 'input.cjs': 'exports.out = (function (value) { return value + 1 })(41)\n' })
    const output = compile(join(dir, 'input.cjs'), join(dir, 'out.cjs'), { format: 'cjs', target: 'es2015', runtime: 'auto' })
    expect(firstEdition(output.code)).toBeLessThanOrEqual(2015)
    const result = spawnSync(process.execPath, ['-e',
      `console.log(require(${JSON.stringify(join(dir, 'out.cjs'))}).out)`], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('42')
  })

  it('keeps a minified ESM chunk executable', async () => {
    const source = compileModule('export const out = [1, 2, 3].map(value => value * 2)').code
    const minified = transformSync(source, { loader: 'js', format: 'esm', minify: true }).code
    expect(firstEdition(minified, 'module')).not.toBeNull()
    const dir = fixture({})
    const file = join(dir, 'chunk.mjs')
    writeFileSync(file, minified)
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const m = await import(${JSON.stringify(file)}); console.log(JSON.stringify(m.out))`], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('[2,4,6]')
  })

  it('exposes the target through the CLI', () => {
    const dir = fixture({ 'input.js': 'this.out = async function () { await 1 }\n' })
    const cli = join(__dirname, '..', '..', 'dist', 'cli.js')
    const rejected = spawnSync(process.execPath, [cli, 'input.js', '-f', 'iife', '--target', 'es2015', '-o', 'out.js'],
      { cwd: dir, encoding: 'utf8' })
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toMatch(/ES2017/)
    const accepted = spawnSync(process.execPath, [cli, 'input.js', '-f', 'iife', '--target', 'es2017', '-o', 'out.js'],
      { cwd: dir, encoding: 'utf8' })
    expect(accepted.status).toBe(0)
  })
})
