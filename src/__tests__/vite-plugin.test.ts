import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, realpathSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import compile from '../compiler/pipeline'
import { scriptVmNext } from '../plugin/vite'
import { perModuleCompileCount } from '../plugin/unplugin'

interface WatcherEvent { code: string; error?: unknown }
interface Watcher {
  on(event: 'event', listener: (event: WatcherEvent) => void): void
  off(event: 'event', listener: (event: WatcherEvent) => void): void
  close(): Promise<void>
}
// The root tsconfig uses node10 resolution, which cannot see Vite's
// export-mapped types; load the ESM API natively with a narrow local type.
const viteSpecifier = 'vite'
async function build(config: object): Promise<unknown> {
  const vite = await import(viteSpecifier) as { build: (config: object) => Promise<unknown> }
  return vite.build(config)
}

type Effects = { __vmPluginEffects?: string[] }
const effectsHost = globalThis as Effects

const temporaryDirectories: string[] = []
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  temporaryDirectories.push(directory)
  return directory
}

function leafSource(value: number): string {
  return `globalThis.__vmPluginEffects.push('leaf:${value}');\nexport const leaf = ${value};\n`
}

/** Entry imports `leaf` and default-exports `leaf + 1`; both modules record effects. */
function writeFixture(): string {
  const source = temporaryDirectory('script-vm-vite-src-')
  writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'vite-entry-fixture', private: true, type: 'module' }))
  writeFileSync(path.join(source, 'leaf.mjs'), leafSource(1))
  writeFileSync(path.join(source, 'entry.mjs'), [
    "import { leaf } from './leaf.mjs';",
    "globalThis.__vmPluginEffects.push('entry:' + leaf);",
    'export const doubled = leaf * 2;',
    'export default leaf + 1;',
    '',
  ].join('\n'))
  return source
}

function viteConfig(source: string, outDir: string, enabled: boolean, watch = false) {
  return {
    root: source,
    configFile: false as const,
    logLevel: 'silent' as const,
    plugins: enabled ? [scriptVmNext({ entries: 'entry.mjs' })] : [],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: { entry: path.join(source, 'entry.mjs'), formats: ['es' as const], fileName: () => 'entry.mjs' },
      ...(watch ? { watch: {} } : {}),
    },
  }
}

let importCounter = 0
async function execute(outDir: string): Promise<{ exports: Record<string, unknown>; effects: string[] }> {
  effectsHost.__vmPluginEffects = []
  const url = `${pathToFileURL(path.join(outDir, 'entry.mjs')).href}?run=${importCounter++}`
  const exports = { ...(await import(/* @vite-ignore */ url)) }
  const effects = effectsHost.__vmPluginEffects
  delete effectsHost.__vmPluginEffects
  return { exports, effects }
}

/** Settles at the end of the next build cycle; rejects if that cycle reported an error. */
function nextBuildEnd(watcher: Watcher): Promise<void> {
  return new Promise((resolve, reject) => {
    let failure: unknown
    let failed = false
    const listener = (event: WatcherEvent) => {
      if (event.code === 'ERROR') {
        failed = true
        failure = event.error
      } else if (event.code === 'END') {
        watcher.off('event', listener)
        if (failed) reject(failure instanceof Error ? failure : new Error(String(failure)))
        else resolve()
      }
    }
    watcher.on('event', listener)
  })
}

describe('compile() watchFiles', () => {
  it('lists the entry, inlined dependencies and the package manifests that decided resolution', () => {
    const source = writeFixture()
    const packageRoot = path.join(source, 'node_modules', 'fixture-dep')
    mkdirSync(path.join(packageRoot, 'lib'), { recursive: true })
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'fixture-dep', type: 'module', exports: './lib/index.js' }))
    writeFileSync(path.join(packageRoot, 'lib', 'index.js'), 'export const dep = 40;\n')
    writeFileSync(path.join(source, 'uses-package.mjs'), "import { dep } from 'fixture-dep';\nimport { leaf } from './leaf.mjs';\nexport default dep + leaf;\n")

    const output = compile(path.join(source, 'uses-package.mjs'), null, { format: 'esm' })
    expect(output.watchFiles).toEqual(expect.arrayContaining([
      path.join(source, 'uses-package.mjs'),
      path.join(source, 'leaf.mjs'),
      path.join(source, 'package.json'),
      path.join(packageRoot, 'package.json'),
      path.join(packageRoot, 'lib', 'index.js'),
    ]))
    expect(new Set(output.watchFiles).size).toBe(output.watchFiles!.length)
    expect(readdirSync(source).filter(name => name.includes('.vm.'))).toEqual([])
  })

  it('keeps preserved external specifiers verbatim without resolving them', () => {
    const source = writeFixture()
    writeFileSync(path.join(source, 'uses-external.mjs'), "import { value } from 'not-installed/sub?x';\nimport { leaf } from './leaf.mjs';\nexport default value + leaf;\n")
    const entry = path.join(source, 'uses-external.mjs')
    const output = compile(entry, null, { format: 'esm', external: ['not-installed/sub?x'], preserveExternals: true })
    expect(output.code).toContain('from "not-installed/sub?x"')
    expect(output.code).not.toMatch(/from "file:/)
    expect(() => compile(entry, null, { format: 'esm', external: ['not-installed/sub?x'] })).toThrow(/Cannot resolve module/)
  })

  it('lists the entry and its manifest for a program without imports', () => {
    const source = writeFixture()
    writeFileSync(path.join(source, 'script.js'), 'globalThis.__value = 1;\n')
    const output = compile(path.join(source, 'script.js'), null, { format: 'iife' })
    expect(output.watchFiles).toEqual([path.join(source, 'script.js'), path.join(source, 'package.json')])
  })
})

describe('Vite plugin, entry mode', () => {
  it('builds the same exports and side effects as the unprotected build', async () => {
    const source = writeFixture()
    const nativeOut = temporaryDirectory('script-vm-vite-native-')
    const vmOut = temporaryDirectory('script-vm-vite-vm-')

    await build(viteConfig(source, nativeOut, false))
    await build(viteConfig(source, vmOut, true))

    const native = await execute(nativeOut)
    const virtualized = await execute(vmOut)
    expect(native).toEqual({ exports: { default: 2, doubled: 2 }, effects: ['leaf:1', 'entry:1'] })
    expect(virtualized).toEqual(native)
    expect(readFileSync(path.join(nativeOut, 'entry.mjs'), 'utf8')).not.toContain('__scriptvmRun')
    expect(readFileSync(path.join(vmOut, 'entry.mjs'), 'utf8')).toContain('__scriptvmRun')
    expect(readdirSync(source).sort()).toEqual(['entry.mjs', 'leaf.mjs', 'package.json'])
  }, 60_000)

  it('rebuilds the protected entry in vite build --watch when only the leaf changes', async () => {
    const source = writeFixture()
    const outDir = temporaryDirectory('script-vm-vite-watch-')
    const watcher = await build(viteConfig(source, outDir, true, true)) as Watcher
    try {
      await nextBuildEnd(watcher)
      expect(await execute(outDir)).toEqual({ exports: { default: 2, doubled: 2 }, effects: ['leaf:1', 'entry:1'] })

      const rebuilt = nextBuildEnd(watcher)
      writeFileSync(path.join(source, 'leaf.mjs'), leafSource(6))
      await rebuilt

      expect(await execute(outDir)).toEqual({ exports: { default: 7, doubled: 12 }, effects: ['leaf:6', 'entry:6'] })
      expect(readFileSync(path.join(outDir, 'entry.mjs'), 'utf8')).toContain('__scriptvmRun')
      expect(readdirSync(source).sort()).toEqual(['entry.mjs', 'leaf.mjs', 'package.json'])
    } finally {
      await watcher.close()
    }
  }, 60_000)

  it('keeps watching the inlined graph after a dependency fails to compile', async () => {
    const source = writeFixture()
    const outDir = temporaryDirectory('script-vm-vite-recover-')
    const watcher = await build(viteConfig(source, outDir, true, true)) as Watcher
    try {
      await nextBuildEnd(watcher)
      const failed = nextBuildEnd(watcher)
      writeFileSync(path.join(source, 'leaf.mjs'), 'export const leaf = ;\n')
      await expect(failed).rejects.toThrow()

      const recovered = nextBuildEnd(watcher)
      writeFileSync(path.join(source, 'leaf.mjs'), leafSource(6))
      await recovered
      expect(await execute(outDir)).toEqual({ exports: { default: 7, doubled: 12 }, effects: ['leaf:6', 'entry:6'] })
    } finally {
      await watcher.close()
    }
  }, 60_000)

  it('hands CommonJS dependencies to the host as native imports', async () => {
    const source = writeFixture()
    writeFileSync(path.join(source, 'counter.cjs'), "globalThis.__vmPluginEffects.push('cjs');\nexports.base = 40;\n")
    writeFileSync(path.join(source, 'entry.mjs'), [
      "import { base } from './counter.cjs';",
      "import { leaf } from './leaf.mjs';",
      "globalThis.__vmPluginEffects.push('entry:' + (base + leaf));",
      'export default base + leaf;',
      '',
    ].join('\n'))
    const nativeOut = temporaryDirectory('script-vm-vite-cjs-native-')
    const vmOut = temporaryDirectory('script-vm-vite-cjs-vm-')
    await build(viteConfig(source, nativeOut, false))
    await build(viteConfig(source, vmOut, true))

    const native = await execute(nativeOut)
    expect(native).toEqual({ exports: { default: 41 }, effects: ['cjs', 'leaf:1', 'entry:41'] })
    expect(await execute(vmOut)).toEqual(native)
    const output = readFileSync(path.join(vmOut, 'entry.mjs'), 'utf8')
    expect(output).toContain('__scriptvmRun')
    // The host bundled the CommonJS file instead of leaving a native file: import.
    expect(output).not.toMatch(/(?:from|import)\s*\(?\s*["']file:/)
    expect(output).toContain('exports.base = 40')
  }, 60_000)

  it('passes the source map of the entry and its inlined dependency to the host', async () => {
    const source = writeFixture()
    const outDir = temporaryDirectory('script-vm-vite-map-')
    const config = viteConfig(source, outDir, true)
    await build({ ...config, build: { ...config.build, sourcemap: true } })
    const map = JSON.parse(readFileSync(path.join(outDir, 'entry.mjs.map'), 'utf8'))
    const names = map.sources.map((item: string) => path.basename(item)).sort()
    expect(names).toEqual(['entry.mjs', 'leaf.mjs'])
    expect(map.mappings.length).toBeGreaterThan(0)
    expect(map.sourcesContent).toEqual(expect.arrayContaining([leafSource(1)]))
  }, 60_000)

  it('selects entries with include and exclude patterns', async () => {
    const source = writeFixture()
    const nativeOut = temporaryDirectory('script-vm-vite-filter-native-')
    await build(viteConfig(source, nativeOut, false))
    const native = await execute(nativeOut)
    const variants = [
      { include: 'entry.mjs' },
      { include: ['**/*.mjs'], exclude: [/entry\.mjs$/] },
      { include: /leaf\.mjs$/ },
    ]
    for (const options of variants) {
      const outDir = temporaryDirectory('script-vm-vite-filter-')
      const config = viteConfig(source, outDir, false)
      await build({ ...config, plugins: [scriptVmNext(options)] })
      expect(readFileSync(path.join(outDir, 'entry.mjs'), 'utf8')).toContain('__scriptvmRun')
      expect(await execute(outDir)).toEqual(native)
    }
    // Excluding the only selected entry leaves the build untouched.
    const untouched = temporaryDirectory('script-vm-vite-filter-none-')
    await build({ ...viteConfig(source, untouched, false), plugins: [scriptVmNext({ entries: 'entry.mjs', exclude: '*.mjs' })] })
    expect(readFileSync(path.join(untouched, 'entry.mjs'), 'utf8')).not.toContain('__scriptvmRun')
  }, 60_000)

  it('rejects missing entries and unimplemented modes', async () => {
    const source = writeFixture()
    const outDir = temporaryDirectory('script-vm-vite-error-')
    await expect(build({
      ...viteConfig(source, outDir, false),
      plugins: [scriptVmNext({ entries: 'missing.mjs' })],
    })).rejects.toThrow(/entry 'missing\.mjs' does not exist/)
    expect(() => scriptVmNext({ entries: 'entry.mjs', mode: 'bundle' as 'entry' })).toThrow(/use 'entry' or 'per-module'/)
    expect(() => scriptVmNext({ entries: [] })).toThrow(/at least one entry/)
    expect(() => scriptVmNext({ include: [42 as unknown as string] })).toThrow(/globs or regular expressions/)
  }, 60_000)
})

describe('Vite plugin, per-module mode', () => {
  it('resolves an inlined loader against its own directory and splits its literal import', async () => {
    const source = temporaryDirectory('script-vm-vite-dynamic-')
    const out = temporaryDirectory('script-vm-vite-dynamic-out-')
    mkdirSync(path.join(source, 'lib'))
    writeFileSync(path.join(source, 'entry.mjs'), "export { load } from './lib/load.mjs'")
    writeFileSync(path.join(source, 'lib/load.mjs'), "export function load() { return import('./data.mjs') }")
    writeFileSync(path.join(source, 'lib/data.mjs'), 'export const value = 42')
    writeFileSync(path.join(source, 'data.mjs'), 'export const value = 9')
    await build(viteConfig(source, out, true))
    const url = pathToFileURL(path.join(out, 'entry.mjs')).href
    const entry = await import(/* @vite-ignore */ url)
    expect((await entry.load()).value).toBe(42)
    expect(readdirSync(out).length).toBeGreaterThan(1)
  }, 60_000)

  function writePerModuleFixture(): string {
    const source = temporaryDirectory('script-vm-vite-module-')
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'per-module-fixture', private: true, type: 'module' }),
      // Protected modules import ordinary ones and vice versa.
      'src/rates.mjs': "import { base } from './plain.mjs';\nglobalThis.__vmPluginEffects.push('rates');\nexport let rate = base * 2;\nexport function bump() { rate++; }\n",
      'src/plain.mjs': "globalThis.__vmPluginEffects.push('plain');\nexport const base = 3;\nexport { describe } from './label.mjs';\n",
      'src/label.mjs': "export function describe(value) { return 'value:' + value; }\n",
      'src/lazy.mjs': "export const lazy = 'lazy-' + 42;\n",
      'src/main.mjs': [
        "import { rate, bump } from './rates.mjs';",
        "import { describe } from './plain.mjs';",
        "globalThis.__vmPluginEffects.push('main');",
        'const before = rate; bump();',
        "export const load = () => import('./lazy.mjs').then(module => module.lazy);",
        'export default [before, rate, describe(rate)];',
      ].join('\n'),
    }
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(source, name)), { recursive: true })
      writeFileSync(path.join(source, name), text)
    }
    return source
  }

  const moduleConfig = (source: string, outDir: string, plugin: unknown) => ({
    root: source, configFile: false as const, logLevel: 'silent' as const,
    plugins: plugin ? [plugin] : [],
    build: {
      outDir, emptyOutDir: true, minify: false,
      lib: { entry: path.join(source, 'src/main.mjs'), formats: ['es' as const], fileName: () => 'main.mjs' },
    },
  })

  it('publishes initialized exports during reentrant calls in a mixed cycle', async () => {
    const source = temporaryDirectory('script-vm-vite-cycle-')
    mkdirSync(path.join(source, 'src'))
    // The host bundler flattens the native observer into the entry and rewrites
    // top-level `let` exports as `var`, so cross-module TDZ is not observable
    // here (native ESM still is: see module-evaluation.test.ts). Assert what the
    // bundler and native ESM agree on: an exported `var` reads as undefined and
    // an ordinary function is callable before evaluation, while a `let` export
    // becomes visible to the reentrant native callback as it initializes.
    writeFileSync(path.join(source, 'src/main.mjs'), `
      import { early, late } from './observer.mjs'
      export const before = early()
      export function value() { return x }
      export var v = globalThis.__vmCycleSeed
      export let x = globalThis.__vmCycleSeed
      export const after = late()
    `)
    writeFileSync(path.join(source, 'src/observer.mjs'), `
      import { v, x, value } from './main.mjs'
      export function early() { try { return [v, typeof value] } catch (error) { return error.name } }
      export function late() { try { return [v, x, value()] } catch (error) { return error.name } }
    `)
    const host = globalThis as { __vmCycleSeed?: number }
    const observe = async (plugin: unknown) => {
      const out = temporaryDirectory('script-vm-vite-cycle-out-')
      await build(moduleConfig(source, out, plugin))
      const url = pathToFileURL(path.join(out, 'main.mjs')).href
      host.__vmCycleSeed = 42
      try {
        const entry = await import(/* @vite-ignore */ url)
        return [entry.before, entry.after]
      } finally {
        delete host.__vmCycleSeed
      }
    }
    const native = await observe(null)
    expect(native).toEqual([[undefined, 'function'], [42, 42, 42]])
    expect(await observe(scriptVmNext({ mode: 'per-module', entries: 'src/main.mjs' }))).toEqual(native)
  }, 60_000)

  it('links namespace imports between two protected modules in a cycle', async () => {
    const source = temporaryDirectory('script-vm-vite-protected-cycle-')
    mkdirSync(path.join(source, 'src'))
    // The host flattens modules into one file and initializes the namespace
    // variables in bundle order. A protected module's import bridge must read
    // the namespace lazily, not snapshot it while the cycle is still linking.
    writeFileSync(path.join(source, 'src/main.mjs'), "import { bump } from './a.mjs';\nexport default bump();\n")
    writeFileSync(path.join(source, 'src/a.mjs'), [
      "import { readB } from './b.mjs';",
      'export let visits = 0;',
      'export function bump() { visits += 1; return readB(); }',
      '',
    ].join('\n'))
    writeFileSync(path.join(source, 'src/b.mjs'), [
      "import { visits } from './a.mjs';",
      'export function readB() { return visits + 1; }',
      '',
    ].join('\n'))
    const out = temporaryDirectory('script-vm-vite-protected-cycle-out-')
    await build(moduleConfig(source, out, scriptVmNext({ mode: 'per-module', include: ['src/**/*.mjs'] })))
    const entry = await import(/* @vite-ignore */ `${pathToFileURL(path.join(out, 'main.mjs')).href}?run=${importCounter++}`)
    expect(entry.default).toBe(2)
  }, 60_000)

  async function executeModule(outDir: string) {
    effectsHost.__vmPluginEffects = []
    const module = await import(/* @vite-ignore */ `${pathToFileURL(path.join(outDir, 'main.mjs')).href}?run=${importCounter++}`)
    const result = { default: module.default, lazy: await module.load(), effects: effectsHost.__vmPluginEffects }
    delete effectsHost.__vmPluginEffects
    return result
  }

  it('virtualizes selected modules that import and are imported by ordinary modules', async () => {
    const source = writePerModuleFixture()
    const nativeOut = temporaryDirectory('script-vm-vite-module-native-')
    const vmOut = temporaryDirectory('script-vm-vite-module-vm-')
    await build(moduleConfig(source, nativeOut, null))
    await build(moduleConfig(source, vmOut, scriptVmNext({ mode: 'per-module', include: ['src/**/*.mjs'], exclude: ['src/plain.mjs'] })))

    const native = await executeModule(nativeOut)
    expect(native).toEqual({ default: [6, 7, 'value:7'], lazy: 'lazy-42', effects: ['plain', 'rates', 'main'] })
    expect(await executeModule(vmOut)).toEqual(native)

    const outputs = readdirSync(vmOut).filter(name => name.endsWith('.mjs') || name.endsWith('.js'))
    const code = outputs.map(name => readFileSync(path.join(vmOut, name), 'utf8')).join('\n')
    // One shared interpreter for all protected modules.
    expect(code.split('var OPCODES = ').length - 1).toBe(1)
    // The literal dynamic import stayed analyzable: the host emitted a chunk.
    // The lazy module is itself protected: its constant pool holds "lazy-".
    const lazyChunk = outputs.find(name => name !== 'main.mjs' && readFileSync(path.join(vmOut, name), 'utf8').includes('"lazy-"'))
    expect(outputs.length).toBeGreaterThan(1)
    expect(lazyChunk).toBeDefined()
    expect(readFileSync(path.join(vmOut, 'main.mjs'), 'utf8')).toContain(`import("./${lazyChunk}")`)
  }, 60_000)

  it('recompiles only changed modules and can embed a runtime per module', async () => {
    const source = writePerModuleFixture()
    const plugin = scriptVmNext({ mode: 'per-module', include: 'src/rates.mjs', sharedRuntime: false })
    const first = perModuleCompileCount()
    const outDir = temporaryDirectory('script-vm-vite-module-cache-')
    await build(moduleConfig(source, outDir, plugin))
    expect(perModuleCompileCount() - first).toBe(1)
    await build(moduleConfig(source, outDir, plugin))
    expect(perModuleCompileCount() - first).toBe(1)
    writeFileSync(path.join(source, 'src/rates.mjs'), readFileSync(path.join(source, 'src/rates.mjs'), 'utf8').replace('base * 2', 'base * 3'))
    await build(moduleConfig(source, outDir, plugin))
    expect(perModuleCompileCount() - first).toBe(2)
    expect((await executeModule(outDir)).default).toEqual([9, 10, 'value:10'])
    expect(() => scriptVmNext({ mode: 'per-module', include: '*.mjs', external: ['x'] })).toThrow(/external/)
  }, 60_000)
})
