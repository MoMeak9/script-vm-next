import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileModule, createSharedRuntime, mergeRuntimeRequirements, CompileError } from '../index'
import type { RuntimeRequirements } from '../index'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

// Both modules declare the same top-level names: state must stay per module.
const arithmetic = [
  'let state = 0;',
  'export let calls = 0;',
  'export function add(a, b) { calls++; state += a + b; return state; }',
  'export function read() { return state; }',
].join('\n')
const generator = [
  'let state = 100;',
  'export let calls = 0;',
  'export async function* ticks(count) {',
  '  for (let index = 0; index < count; index++) { calls++; state++; await null; yield index * 2; }',
  '}',
  'export function read() { return state; }',
].join('\n')
const main = [
  "import * as math from './arithmetic.mjs';",
  "import * as gen from './generator.mjs';",
  'const values = [];',
  'for await (const value of gen.ticks(3)) values.push(value);',
  'const sums = [math.add(1, 2), math.add(3, 4)];',
  'console.log(JSON.stringify({ values, sums, math: [math.calls, math.read()], gen: [gen.calls, gen.read()] }));',
].join('\n')
const expected = '{"values":[0,2,4],"sums":[3,10],"math":[2,10],"gen":[3,103]}'

/** The interpreter declares its opcode table once per copy. */
const interpreterCopies = (code: string) => code.split('var OPCODES = ').length - 1

function run(files: Record<string, string>) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-shared-')))
  directories.push(directory)
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(directory, name), source)
  const result = spawnSync(process.execPath, [path.join(directory, 'main.mjs')], { encoding: 'utf8', timeout: 10_000 })
  return { directory, status: result.status, stdout: result.stdout.trim(), stderr: result.stderr }
}

function compileBoth() {
  const options = { sharedRuntime: 'import' as const, runtimeImport: './runtime.mjs' }
  return {
    arithmetic: compileModule(arithmetic, { ...options, filename: 'arithmetic.mjs' }),
    generator: compileModule(generator, { ...options, filename: 'generator.mjs' }),
  }
}

describe('shared runtime', () => {
  it('runs two modules against one full interpreter with isolated module state', () => {
    expect(run({ 'arithmetic.mjs': arithmetic, 'generator.mjs': generator, 'main.mjs': main }).stdout).toBe(expected)
    const modules = compileBoth()
    const runtime = createSharedRuntime({ runtime: 'full' })
    expect(runtime.requirements).toBeNull()
    for (const output of Object.values(modules)) {
      expect(interpreterCopies(output.code)).toBe(0)
      expect(output.code.startsWith('import { __scriptvmRun as __vm_runtime_run')).toBe(true)
    }
    expect(interpreterCopies(runtime.code)).toBe(1)

    const result = run({
      'arithmetic.mjs': modules.arithmetic.code, 'generator.mjs': modules.generator.code,
      'runtime.mjs': runtime.code, 'main.mjs': main,
    })
    expect(result).toMatchObject({ status: 0, stdout: expected })
    const total = readdirSync(result.directory).reduce((count, name) =>
      count + interpreterCopies(readFileSync(path.join(result.directory, name), 'utf8')), 0)
    expect(total).toBe(1)
  })

  it('assembles an auto runtime from the union of every module requirement', () => {
    const modules = compileBoth()
    const requirements = [modules.arithmetic.artifact.runtimeRequirements!, modules.generator.artifact.runtimeRequirements!]
    const runtime = createSharedRuntime({ runtime: 'auto', requirements })
    expect(runtime.requirements).toEqual(mergeRuntimeRequirements(requirements))
    expect(runtime.requirements!.functionKinds).toEqual(expect.arrayContaining(['async-generator', 'sync']))
    expect(runtime.code.length).toBeLessThan(createSharedRuntime().code.length)
    expect(interpreterCopies(runtime.code)).toBe(1)
    const result = run({
      'arithmetic.mjs': modules.arithmetic.code, 'generator.mjs': modules.generator.code,
      'runtime.mjs': runtime.code, 'main.mjs': main,
    })
    expect(result).toMatchObject({ status: 0, stdout: expected })
  })

  it('fails before execution when the shared runtime lacks a module capability', () => {
    const modules = compileBoth()
    const runtime = createSharedRuntime({ runtime: 'auto', requirements: [modules.arithmetic.artifact.runtimeRequirements!] })
    const result = run({
      'arithmetic.mjs': modules.arithmetic.code, 'generator.mjs': modules.generator.code,
      'runtime.mjs': runtime.code, 'main.mjs': main,
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/shared runtime is missing capabilities: .*functionKinds:async-generator/)
  })

  it('keeps one interpreter in a Vite bundle of both modules', async () => {
    const modules = compileBoth()
    const requirements = [modules.arithmetic.artifact.runtimeRequirements!, modules.generator.artifact.runtimeRequirements!]
    const source = run({
      'arithmetic.mjs': modules.arithmetic.code, 'generator.mjs': modules.generator.code,
      'runtime.mjs': createSharedRuntime({ runtime: 'auto', requirements }).code, 'main.mjs': main,
    }).directory
    const outDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-shared-out-')))
    directories.push(outDir)
    // node10 resolution in the root tsconfig cannot see Vite's types.
    const viteSpecifier = 'vite'
    const vite = await import(viteSpecifier) as { build: (config: object) => Promise<unknown> }
    await vite.build({
      root: source, configFile: false, logLevel: 'silent',
      build: { outDir, minify: false, lib: { entry: path.join(source, 'main.mjs'), formats: ['es'], fileName: () => 'main.mjs' } },
    })
    const bundle = readFileSync(path.join(outDir, 'main.mjs'), 'utf8')
    expect(interpreterCopies(bundle)).toBe(1)
    const executed = spawnSync(process.execPath, [path.join(outDir, 'main.mjs')], { encoding: 'utf8', timeout: 10_000 })
    expect(executed.stdout.trim()).toBe(expected)
  }, 60_000)

  it('validates its options', () => {
    expect(() => createSharedRuntime({ runtime: 'auto' })).toThrow(/requirements of every module/)
    expect(() => createSharedRuntime({ runtime: 'auto', requirements: [{} as RuntimeRequirements] })).toThrow(CompileError)
    expect(() => compileModule('export {}', { sharedRuntime: 'import' })).toThrow(/runtimeImport/)
    expect(() => compileModule('export {}', { sharedRuntime: 'yes' as 'import', runtimeImport: 'x' })).toThrow(/sharedRuntime/)
  })
})
