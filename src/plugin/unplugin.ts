import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import picomatch from 'picomatch'
import { createUnplugin, type UnpluginOptions } from 'unplugin'
// Only the public entry: the ESM plugin builds link it to the package's own
// `index.mjs`, so one compiler instance serves the API and the plugin.
import { compile, compileModule, createSharedRuntime, CompileError, VERSION, type CompiledOutput, type EcmaTarget, type RuntimeMode } from '../index'

/** A glob relative to the host root, an absolute path glob, or a RegExp tested on the absolute path. */
export type FilterPattern = string | RegExp | ReadonlyArray<string | RegExp>

export interface ScriptVmPluginOptions {
  /**
   * Integration model. `entry` (default) virtualizes each selected entry
   * together with its inlined dependency graph, exactly as the file API
   * `compile(entry, null, { format: 'esm' })` does. `per-module` virtualizes
   * each selected module separately with `compileModule()` after the host's
   * other transforms; the host resolves and links every import.
   */
  mode?: 'entry' | 'per-module'
  /** Disk JavaScript entry files to protect, relative to the host root. */
  entries?: string | string[]
  /** Also protect every loaded module matching these patterns. */
  include?: FilterPattern
  /** Never protect modules matching these patterns, even when listed in `entries`. */
  exclude?: FilterPattern
  /** Runtime assembly mode passed to the compiler. Defaults to `auto`. */
  runtime?: RuntimeMode
  /** Deployment syntax baseline passed to the compiler. Defaults to `es2022`. */
  target?: EcmaTarget
  /**
   * `per-module` only: import one shared full interpreter from a virtual
   * module (default true) instead of embedding an assembled one per module.
   */
  sharedRuntime?: boolean
  /**
   * Specifiers that stay native imports instead of being inlined. They are kept
   * verbatim, so the host resolves them and can keep them external or shared.
   */
  external?: string[]
  /** Keep debug instruction listings in the artifact. */
  debug?: boolean
  /**
   * Pass a source map v3 to the host (default true): bytecode instruction
   * starts map to the entry and its inlined dependencies.
   */
  sourcemap?: boolean
}

interface CacheEntry {
  /** Content hash of every compiler input when the entry was compiled. */
  inputs: Map<string, string>
  output: CompiledOutput
}

const PLUGIN_NAME = 'script-vm-next'
const SCRIPT_EXTENSIONS = /\.[cm]?[jt]s$/

// Shared by plugin instances in one process. The key carries the compiler
// version and options; input content hashes validate an entry before reuse.
const sharedCache = new Map<string, CacheEntry>()

function digest(file: string): string {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return 'missing'
  }
}

function realpath(file: string): string | null {
  try {
    return fs.realpathSync(file)
  } catch {
    return null
  }
}

/** Host module ids may carry a query (`?v=…`); virtual ids start with NUL. */
function moduleFile(id: string): string | null {
  if (id.startsWith('\0')) return null
  const file = id.replace(/[?#].*$/, '')
  return path.isAbsolute(file) ? realpath(file) : null
}

function patterns(value: FilterPattern | undefined, name: string): Array<string | RegExp> {
  const list = value === undefined ? [] : typeof value === 'string' || value instanceof RegExp ? [value] : [...value]
  if (list.some(item => !(item instanceof RegExp) && (typeof item !== 'string' || !item))) {
    throw new CompileError(`script-vm-next plugin \`${name}\` must contain globs or regular expressions.`, {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  return list
}

interface NormalizedOptions extends Omit<ScriptVmPluginOptions, 'entries' | 'include' | 'exclude'> {
  mode: 'entry' | 'per-module'
  entries: string[]
  include: Array<string | RegExp>
  exclude: Array<string | RegExp>
}

function normalizeOptions(options: ScriptVmPluginOptions): NormalizedOptions {
  if (!options || typeof options !== 'object') {
    throw new CompileError('script-vm-next plugin options must be an object with `entries` or `include`.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  const mode = options.mode ?? 'entry'
  if (mode !== 'entry' && mode !== 'per-module') {
    throw new CompileError(`script-vm-next plugin mode '${String(mode)}' is not supported; use 'entry' or 'per-module'.`, {
      code: 'UNSUPPORTED_FEATURE', stage: 'input',
    })
  }
  if (mode === 'per-module' && options.external !== undefined) {
    throw new CompileError('`external` applies to entry mode; in per-module mode the host resolves every import.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  const entries = options.entries === undefined ? [] : typeof options.entries === 'string' ? [options.entries] : options.entries
  if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string' || !entry)) {
    throw new CompileError('script-vm-next plugin `entries` must be entry file paths.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  const include = patterns(options.include, 'include')
  if (!entries.length && !include.length) {
    throw new CompileError('script-vm-next plugin needs at least one entry: set `entries` or `include`.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  return { ...options, mode, entries, include, exclude: patterns(options.exclude, 'exclude') }
}

/** Match an absolute file against globs (relative to `root`) and RegExps. */
function matcher(list: Array<string | RegExp>, root: string): (file: string) => boolean {
  const tests = list.map((item) => {
    if (item instanceof RegExp) return (file: string) => { item.lastIndex = 0; return item.test(file) }
    const glob = path.isAbsolute(item) ? item : path.join(root, item)
    const match = picomatch(glob.split(path.sep).join('/'), { dot: true })
    return (file: string) => match(file.split(path.sep).join('/'))
  })
  return file => tests.some(test => test(file))
}

export const unplugin = createUnplugin<ScriptVmPluginOptions, false>((rawOptions) => {
  const options = normalizeOptions(rawOptions)
  const compileOptions = {
    format: 'esm' as const,
    runtime: options.runtime,
    target: options.target,
    external: options.external,
    preserveExternals: true,
    debug: options.debug,
    sourcemap: options.sourcemap !== false,
  }
  const cacheKey = JSON.stringify([VERSION, compileOptions])
  let root = process.cwd()
  let selection: { entries: Set<string>; include: (file: string) => boolean; exclude: (file: string) => boolean } | null = null

  const select = () => {
    if (selection) return selection
    const entries = new Set(options.entries.map((entry) => {
      const absolute = path.resolve(root, entry)
      const file = realpath(absolute)
      if (!file || !fs.statSync(file).isFile()) {
        throw new CompileError(`script-vm-next entry '${entry}' does not exist (resolved to '${absolute}').`, {
          code: 'INVALID_OPTION', stage: 'input', filename: absolute,
        })
      }
      return file
    }))
    selection = { entries, include: matcher(options.include, root), exclude: matcher(options.exclude, root) }
    return selection
  }

  /** Whether a host module id is a protected entry. */
  const protects = (id: string): string | null => {
    const file = moduleFile(id)
    if (!file) return null
    const { entries, include, exclude } = select()
    const original = id.replace(/[?#].*$/, '')
    if (exclude(file) || exclude(original)) return null
    if (entries.has(file)) return file
    return SCRIPT_EXTENSIONS.test(file) && (include(file) || include(original)) ? file : null
  }

  const compileEntry = (entry: string): CompiledOutput => {
    const key = `${cacheKey}\0${entry}`
    const cached = sharedCache.get(key)
    if (cached && [...cached.inputs].every(([file, hash]) => digest(file) === hash)) return cached.output
    const output = compile(entry, null, compileOptions)
    const inputs = new Map((output.watchFiles ?? [entry]).map(file => [file, digest(file)]))
    sharedCache.set(key, { inputs, output })
    return output
  }

  if (options.mode === 'per-module') return perModulePlugin(options, cacheKey, protects, (value: string) => { root = value; selection = null })

  const plugin: UnpluginOptions = {
    name: PLUGIN_NAME,
    enforce: 'pre',
    buildStart() {
      select()
    },
    // webpack and Rspack route only matching modules through the loader.
    loadInclude(id) {
      return protects(id) !== null
    },
    load(id) {
      const file = protects(id)
      if (!file) return null
      const output = compileEntry(file)
      for (const input of output.watchFiles ?? []) {
        if (input !== file) this.addWatchFile(input)
      }
      // Without a map, an empty one tells the host the code does not map back.
      return { code: output.code, map: output.map ?? { mappings: '' } }
    },
    watchChange(id) {
      const changed = realpath(id) ?? path.resolve(id)
      for (const [key, cached] of sharedCache) {
        if (cached.inputs.has(changed) || cached.inputs.has(id)) sharedCache.delete(key)
      }
    },
    vite: {
      configResolved(config) {
        root = config.root
        selection = null
      },
    },
  }
  return plugin
})

// Bare (scheme-less) so webpack and Rspack hand it to plugin resolvers.
const RUNTIME_ID = 'script-vm-next-shared-runtime'
const RESOLVED_RUNTIME_ID = '\0script-vm-next-runtime.mjs'

/**
 * Per-module mode: each selected module is compiled from the host's source
 * text after upstream transforms, keeping imports, literal dynamic imports and
 * `import.meta` for the host. Results are cached by host module id, source
 * hash and options, so an unchanged module is not recompiled.
 */
function perModulePlugin(
  options: NormalizedOptions, cacheKey: string,
  protects: (id: string) => string | null, setRoot: (root: string) => void,
): UnpluginOptions {
  const shared = options.sharedRuntime !== false
  const moduleOptions = {
    runtime: options.runtime,
    target: options.target,
    debug: options.debug,
    sourcemap: options.sourcemap !== false,
    ...(shared ? { sharedRuntime: 'import' as const, runtimeImport: RUNTIME_ID } : {}),
  }
  const key = JSON.stringify([cacheKey, 'per-module', moduleOptions])
  let runtimeCode: string | undefined
  return {
    name: PLUGIN_NAME,
    // After the host's own transforms (TypeScript, JSX, define replacement).
    enforce: 'post',
    resolveId(id) {
      return shared && id === RUNTIME_ID ? RESOLVED_RUNTIME_ID : null
    },
    loadInclude(id) {
      return id === RESOLVED_RUNTIME_ID
    },
    load(id) {
      if (id !== RESOLVED_RUNTIME_ID) return null
      runtimeCode ??= createSharedRuntime({ runtime: 'full', target: options.target }).code
      return { code: runtimeCode, map: { mappings: '' } }
    },
    transformInclude(id) {
      return protects(id) !== null
    },
    transform(code, id) {
      const file = protects(id)
      if (!file) return null
      const entry = `${key}\0${id}\0${createHash('sha256').update(code).digest('hex')}`
      let output = moduleCache.get(entry)
      if (!output) {
        output = compileModule(code, { ...moduleOptions, filename: file })
        moduleCompiles++
        moduleCache.set(entry, output)
        if (moduleCache.size > MODULE_CACHE_LIMIT) moduleCache.delete(moduleCache.keys().next().value!)
      }
      return { code: output.code, map: output.map ?? { mappings: '' } }
    },
    vite: {
      configResolved(config) {
        setRoot(config.root)
      },
    },
  }
}

const moduleCache = new Map<string, CompiledOutput>()
const MODULE_CACHE_LIMIT = 2000

/** Number of modules compiled by per-module mode in this process (diagnostics and tests). */
export function perModuleCompileCount(): number {
  return moduleCompiles
}
let moduleCompiles = 0

export default unplugin
