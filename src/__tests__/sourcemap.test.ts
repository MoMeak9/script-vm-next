import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { TraceMap, generatedPositionFor, originalPositionFor } from '@jridgewell/trace-mapping'
import { afterEach, describe, expect, it } from 'vitest'
import { compile, compileModule, compileSource } from '../index'
import type { SourceMapV3 } from '../compiler/types'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(files: Record<string, string>): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-map-')))
  directories.push(directory)
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(directory, name), source)
  return directory
}

/**
 * Look up a known original position in the final program, check that it lands
 * on a bytecode instruction start in the serialized program, and that the map
 * leads back to the same original position.
 */
function roundTrip(code: string, map: SourceMapV3, source: string, line: number, column: number) {
  expect(map.version).toBe(3)
  const trace = new TraceMap(map as unknown as ConstructorParameters<typeof TraceMap>[0])
  const generated = generatedPositionFor(trace, { source, line, column })
  expect(generated.line, `${source}:${line}:${column} is mapped`).not.toBeNull()
  const generatedLine = code.split('\n')[generated.line! - 1]
  // Instruction starts are elements of the `"bytecode":[...]` array.
  expect(generatedLine.lastIndexOf('"bytecode":[', generated.column!)).toBeGreaterThanOrEqual(0)
  expect(generatedLine[generated.column! - 1]).toMatch(/[[,]/)
  expect(generatedLine.slice(generated.column!)).toMatch(/^-?\d/)
  expect(originalPositionFor(trace, { line: generated.line!, column: generated.column! }))
    .toMatchObject({ source, line, column })
}

const dependency = [
  'export let total = 0;',
  'export function add(value) {',
  '  total += value;',
  '  return total;',
  '}',
  '',
].join('\n')
const entry = [
  "import { add } from './dep.mjs';",
  'export const first = add(2);',
  'export default add(3);',
  '',
].join('\n')

describe('source maps', () => {
  it('maps the file API bundle back to the entry and its dependency', async () => {
    const directory = fixture({ 'dep.mjs': dependency, 'entry.mjs': entry })
    const entryFile = path.join(directory, 'entry.mjs')
    const output = compile(entryFile, null, { format: 'esm', sourcemap: true })
    expect(output.map).toBeDefined()
    const map = output.map!
    expect(map.sources).toEqual(expect.arrayContaining([entryFile, path.join(directory, 'dep.mjs')]))
    expect(map.sourcesContent![map.sources.indexOf(path.join(directory, 'dep.mjs'))]).toBe(dependency)
    roundTrip(output.code, map, path.join(directory, 'dep.mjs'), 3, 2)
    roundTrip(output.code, map, entryFile, 2, 7)
    expect(output.artifact.sourcePositions).toBeUndefined()

    // The map does not change the program.
    writeFileSync(path.join(directory, 'out.mjs'), output.code)
    const module = await import(path.join(directory, 'out.mjs'))
    expect([module.first, module.default]).toEqual([2, 5])
    expect(compile(entryFile, null, { format: 'esm' }).map).toBeUndefined()
  })

  it('maps unbundled scripts and CommonJS bundles', () => {
    const directory = fixture({
      'script.js': 'var a = 1;\nglobalThis.__mapped = a + 1;\n',
      'helper.cjs': 'exports.twice = function (value) {\n  return value * 2;\n};\n',
      'main.cjs': "const { twice } = require('./helper.cjs');\nmodule.exports = twice(4);\n",
    })
    const script = compile(path.join(directory, 'script.js'), null, { format: 'iife', sourcemap: true })
    roundTrip(script.code, script.map!, path.join(directory, 'script.js'), 2, 0)
    const cjs = compile(path.join(directory, 'main.cjs'), null, { format: 'cjs', sourcemap: true })
    roundTrip(cjs.code, cjs.map!, path.join(directory, 'helper.cjs'), 2, 2)
    roundTrip(cjs.code, cjs.map!, path.join(directory, 'main.cjs'), 2, 0)
  })

  it('writes the map beside a written output with relative sources', () => {
    const directory = fixture({ 'dep.mjs': dependency, 'entry.mjs': entry })
    const target = path.join(directory, 'entry.vm.mjs')
    const output = compile(path.join(directory, 'entry.mjs'), target, { format: 'esm', sourcemap: true })
    const written = readFileSync(target, 'utf8')
    expect(written).toBe(output.code)
    expect(written.trimEnd().endsWith('//# sourceMappingURL=entry.vm.mjs.map')).toBe(true)
    const map = JSON.parse(readFileSync(`${target}.map`, 'utf8'))
    expect(map.file).toBe('entry.vm.mjs')
    expect(map.sources.sort()).toEqual(['dep.mjs', 'entry.mjs'])
    roundTrip(written, map, 'dep.mjs', 3, 2)
  })

  it('maps compileModule and compileSource output to their filenames', () => {
    const module = compileModule(dependency, { filename: '/virtual/dep.mjs', sourcemap: true })
    roundTrip(module.code, module.map!, '/virtual/dep.mjs', 3, 2)
    expect(module.map!.sourcesContent).toEqual([dependency])

    const script = compileSource('let x = 1;\nx += 2;\nconsole.log(x);\n', { filename: 'demo.js', sourcemap: true })
    roundTrip(script.code, script.map!, 'demo.js', 3, 0)
    expect(() => compileSource('1', { sourcemap: 'yes' as unknown as boolean })).toThrow(/sourcemap must be a boolean/)
  })
})
