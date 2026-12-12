import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import * as babel from '@babel/core'
import { TraceMap, generatedPositionFor, originalPositionFor } from '@jridgewell/trace-mapping'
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

  it.each([false, true])('maps bytecode through an upstream map (compact: %s)', compact => {
    // The first pass collapses the original lines, and the plugin prints the
    // transformed AST again before compiling. All three coordinate spaces differ.
    const source = '\n\nexport const one = 1;\n\nexport const two = 7;\nexport default one + two;\n'
    const first = babel.transformSync(source, {
      filename: '/project/original.mjs', configFile: false, babelrc: false, sourceMaps: true, compact: true,
    })!
    const second = babel.transformSync(first.code!, {
      filename: '/project/intermediate.mjs', configFile: false, babelrc: false, sourceMaps: true,
      inputSourceMap: first.map, compact, plugins: [scriptVmNextBabel],
    })!
    expect(second.map).toMatchObject({ version: 3, sources: ['original.mjs'], sourcesContent: [source] })
    const trace = new TraceMap(second.map)
    const lines = second.code!.split('\n')
    for (const line of [3, 5]) {
      const original = { source: 'original.mjs', line, column: 7 } // const
      const pos = generatedPositionFor(trace, original)
      expect(pos.line).not.toBeNull()
      const generated = lines[pos.line! - 1]
      expect(generated.slice(0, pos.column!)).toMatch(/"bytecode":\s*\[[^\]]*$/)
      expect(generated.slice(pos.column!)).toMatch(/^\d/)
      expect(originalPositionFor(trace, pos)).toMatchObject(original)
      const end = generated.indexOf(']', pos.column!)
      expect(originalPositionFor(trace, { line: pos.line!, column: end }).source).toBeNull()
    }
    expect(originalPositionFor(trace, { line: 1, column: 0 }).source).toBeNull()
  })

  it('maps a shared-runtime module without an upstream map', () => {
    const source = '\n\nexport const price = 42;'
    const result = transform(source, { sourceMaps: true, pluginOptions: { runtimeImport: './runtime.mjs' } })
    const trace = new TraceMap(result.map)
    const original = { source: 'module.mjs', line: 3, column: 7 }
    const pos = generatedPositionFor(trace, original)
    expect(pos.line).not.toBeNull()
    expect(originalPositionFor(trace, pos)).toMatchObject(original)
    expect(originalPositionFor(trace, { line: 1, column: 0 }).source).toBeNull()
  })
})
