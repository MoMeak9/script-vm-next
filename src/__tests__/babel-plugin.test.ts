import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import * as babel from '@babel/core'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import { afterEach, describe, expect, it } from 'vitest'
import scriptVmNextBabel from '../plugin/babel'
import { createSharedRuntime } from '../index'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

interface TransformOptions {
  filename?: string
  plugins?: babel.PluginItem[]
  pluginOptions?: object
  sourceMaps?: boolean
}

function transform(code: string, options: TransformOptions = {}): babel.BabelFileResult {
  return babel.transformSync(code, {
    filename: options.filename ?? '/project/module.mjs',
    sourceType: 'module',
    configFile: false,
    babelrc: false,
    sourceMaps: options.sourceMaps,
    plugins: [...(options.plugins ?? []), [scriptVmNextBabel, options.pluginOptions ?? {}]],
  })!
}

/** Run native ESM from a temp dir, returning the default export as JSON. */
function run(files: Record<string, string>, entry: string): { status: number | null; stdout: string; stderr: string } {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-babel-')))
  directories.push(directory)
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(directory, name), source)
  const result = spawnSync(process.execPath, [path.join(directory, entry)], { encoding: 'utf8', timeout: 10_000 })
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr }
}

describe('Babel plugin', () => {
  it('virtualizes a module while keeping its imports and exports native', () => {
    const output = transform("import { rate } from './rate.mjs';\nexport const total = rate * 2;\nexport default total + 1;\n")
    expect(output.code).toContain('__scriptvmRun')
    expect(output.code).toContain("from \"./rate.mjs\"")
    const result = run({
      'rate.mjs': 'export const rate = 5;\n',
      'module.mjs': output.code,
      'main.mjs': "import mod, { total } from './module.mjs';\nconsole.log(JSON.stringify([total, mod]));\n",
    }, 'main.mjs')
    expect(result).toMatchObject({ status: 0, stdout: '[10,11]' })
  })

  it('runs after preceding plugins in the same pass', () => {
    // A plugin that rewrites a global the virtualized code then returns.
    const rewrite: babel.PluginObj = {
      visitor: { Identifier(p) { if (p.node.name === 'PLACEHOLDER') p.node.name = 'computed' } },
    }
    const output = transform('const PLACEHOLDER = 41 + 1;\nexport default PLACEHOLDER;\n', { plugins: [{ ...rewrite }] })
    // The rename happened before virtualization, so no PLACEHOLDER remains.
    expect(output.code).not.toContain('PLACEHOLDER')
    expect(output.code).toContain('__scriptvmRun')
    const result = run({ 'module.mjs': output.code, 'main.mjs': "import v from './module.mjs';\nconsole.log(JSON.stringify(v));\n" }, 'main.mjs')
    expect(result).toMatchObject({ status: 0, stdout: '42' })
  })

  it('imports a shared runtime when runtimeImport is set', () => {
    const output = transform('export default 6 * 7;\n', { pluginOptions: { runtimeImport: './runtime.mjs' } })
    expect(output.code).not.toContain('var OPCODES =')
    expect(output.code).toContain('from "./runtime.mjs"')
    const result = run({
      'runtime.mjs': createSharedRuntime({ runtime: 'full' }).code,
      'module.mjs': output.code,
      'main.mjs': "import v from './module.mjs';\nconsole.log(JSON.stringify(v));\n",
    }, 'main.mjs')
    expect(result).toMatchObject({ status: 0, stdout: '42' })
  })

  it('threads a source map that traces back through an upstream input map', () => {
    // First pass: a trivial transform that produces an input map for the second.
    const first = babel.transformSync('const answer = 6 * 7;\nexport default answer;\n', {
      filename: '/project/original.mjs', sourceType: 'module', configFile: false, babelrc: false, sourceMaps: true,
      plugins: [{ visitor: {} }],
    })!
    const second = babel.transformSync(first.code!, {
      filename: '/project/original.mjs', sourceType: 'module', configFile: false, babelrc: false,
      sourceMaps: true, inputSourceMap: first.map ?? undefined,
      plugins: [[scriptVmNextBabel, {}]],
    })!
    expect(second.map).toBeTruthy()
    const map = second.map as { version: number; sources: string[]; mappings: string }
    expect(map.version).toBe(3)
    expect(map.sources).toEqual(['original.mjs'])
    expect(map.mappings.length).toBeGreaterThan(0)
    // Every mapped generated position resolves to a real position in the original.
    const trace = new TraceMap(second.map as unknown as ConstructorParameters<typeof TraceMap>[0])
    const lines = second.code!.split('\n')
    let mapped = 0
    for (let line = 1; line <= lines.length; line++) {
      const original = originalPositionFor(trace, { line, column: 0 })
      if (original.source != null) { mapped++; expect(original.source).toBe('original.mjs') }
    }
    expect(mapped).toBeGreaterThan(0)
  })
})
