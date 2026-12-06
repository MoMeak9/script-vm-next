import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createUnplugin, type UnpluginOptions } from 'unplugin'
// Only the public entry: the ESM plugin build links it to the package's own
// `index.mjs`, so one compiler instance serves the API and the plugin.
import { compile, CompileError, type CompiledOutput, type RuntimeMode } from '../index'

export interface ScriptVmPluginOptions {
  /**
   * Integration model. `entry` (the only mode in this release) virtualizes each
   * configured entry together with its inlined dependency graph, exactly as the
   * file API `compile(entry, null, { format: 'esm' })` does.
   */
  mode?: 'entry'
  /** Disk JavaScript entry files to protect, relative to the host root. */
  entries: string | string[]
  /** Runtime assembly mode passed to the compiler. Defaults to `auto`. */
  runtime?: RuntimeMode
  /** Specifiers that stay native imports instead of being inlined. */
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

interface NormalizedOptions extends Omit<ScriptVmPluginOptions, 'entries'> {
  mode: 'entry'
  entries: string[]
}

function normalizeOptions(options: ScriptVmPluginOptions): NormalizedOptions {
  if (!options || typeof options !== 'object') {
    throw new CompileError('script-vm-next plugin options must be an object with `entries`.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  const mode = options.mode ?? 'entry'
  if (mode !== 'entry') {
    throw new CompileError(`script-vm-next plugin mode '${String(mode)}' is not implemented; only 'entry' is supported.`, {
      code: 'UNSUPPORTED_FEATURE', stage: 'input',
    })
  }
  const entries = typeof options.entries === 'string' ? [options.entries] : options.entries
  if (!Array.isArray(entries) || !entries.length || entries.some(entry => typeof entry !== 'string' || !entry)) {
    throw new CompileError('script-vm-next plugin `entries` must name at least one entry file.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  return { ...options, mode, entries }
}

export const unplugin = createUnplugin<ScriptVmPluginOptions, false>((rawOptions) => {
  const options = normalizeOptions(rawOptions)
  const compileOptions = {
    format: 'esm' as const,
    runtime: options.runtime,
    external: options.external,
    debug: options.debug,
    sourcemap: options.sourcemap !== false,
  }
  let root = process.cwd()
  let entrySet: Set<string> | null = null
  const cache = new Map<string, CacheEntry>()

  const entryFiles = (): Set<string> => {
    if (entrySet) return entrySet
    entrySet = new Set(options.entries.map((entry) => {
      const absolute = path.resolve(root, entry)
      const file = realpath(absolute)
      if (!file || !fs.statSync(file).isFile()) {
        throw new CompileError(`script-vm-next entry '${entry}' does not exist (resolved to '${absolute}').`, {
          code: 'INVALID_OPTION', stage: 'input', filename: absolute,
        })
      }
      return file
    }))
    return entrySet
  }

  const compileEntry = (entry: string): CompiledOutput => {
    const cached = cache.get(entry)
    // Options are fixed per plugin instance, so input content is the cache key.
    if (cached && [...cached.inputs].every(([file, hash]) => digest(file) === hash)) {
      return cached.output
    }
    const output = compile(entry, null, compileOptions)
    const inputs = new Map((output.watchFiles ?? [entry]).map(file => [file, digest(file)]))
    cache.set(entry, { inputs, output })
    return output
  }

  const plugin: UnpluginOptions = {
    name: PLUGIN_NAME,
    enforce: 'pre',
    buildStart() {
      entryFiles()
    },
    load(id) {
      const file = moduleFile(id)
      if (!file || !entryFiles().has(file)) return null
      const output = compileEntry(file)
      for (const input of output.watchFiles ?? []) {
        if (input !== file) this.addWatchFile(input)
      }
      // Without a map, an empty one tells the host the code does not map back.
      return { code: output.code, map: output.map ?? { mappings: '' } }
    },
    watchChange(id) {
      const changed = realpath(id) ?? path.resolve(id)
      for (const [entry, cached] of cache) {
        if (cached.inputs.has(changed) || cached.inputs.has(id)) cache.delete(entry)
      }
    },
    vite: {
      configResolved(config) {
        root = config.root
        entrySet = null
      },
    },
  }
  return plugin
})

export default unplugin
