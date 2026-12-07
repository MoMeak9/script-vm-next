import generatorModule from '@babel/generator'
import { compileModule, type CompileModuleOptions } from '../index'

// Interop for @babel/generator's default export across ESM and CJS builds.
const generate = (generatorModule as unknown as { default?: typeof generatorModule }).default ?? generatorModule

interface BabelFile {
  code: string
  opts: { filename?: string; generatorOpts?: { sourceMaps?: boolean | 'inline' | 'both' } }
  inputMap?: { toObject(): object } | null
}

interface BabelPluginPass {
  file: BabelFile
  opts: ScriptVmBabelOptions
  key: string
  [marker: symbol]: boolean
}

interface BabelCore {
  types: { cloneNode<T>(node: T): T }
  parse(code: string, options: object): { program: { body: unknown[]; directives: unknown[] } } | null
  version: string
}

interface BabelPlugin {
  name: string
  visitor: {
    Program: {
      exit(this: BabelPluginPass, path: { node: { body: unknown[]; directives: unknown[] }; scope: { crawl(): void } }): void
    }
  }
}

export interface ScriptVmBabelOptions {
  /** Runtime assembly mode for the embedded interpreter. Defaults to `auto`. */
  runtime?: CompileModuleOptions['runtime']
  /** Keep debug instruction listings in the artifact. */
  debug?: boolean
  /**
   * Import one shared interpreter from this module specifier instead of
   * embedding an assembled one. Use `createSharedRuntime()` to emit it.
   */
  runtimeImport?: string
}

const virtualized = Symbol('script-vm-next virtualized')

/**
 * Babel plugin that virtualizes each module it processes with `compileModule`.
 * It runs on the result of the preceding plugins and presets in the same pass
 * (at `Program` exit), generates the current module's source, and replaces the
 * program with the virtualized ESM. Imports, re-exports and literal dynamic
 * imports stay native for the host toolchain; see `compileModule`.
 */
export default function scriptVmNextBabel(babel: BabelCore): BabelPlugin {
  // Babel re-parses the replacement body, so the virtualized program is skipped
  // on the second visit via a per-file marker.
  return {
    name: 'script-vm-next',
    visitor: {
      Program: {
        exit(path) {
          if (this.file[virtualized]) return
          this.file[virtualized] = true
          const options = this.opts ?? {}
          const sourcemap = this.file.opts.generatorOpts?.sourceMaps
          const output = compileModule(generate(babel.types.cloneNode(path.node) as unknown as Parameters<typeof generate>[0]).code, {
            filename: this.file.opts.filename ?? 'module.mjs',
            runtime: options.runtime,
            debug: options.debug,
            sourcemap: Boolean(sourcemap),
            ...(options.runtimeImport ? { sharedRuntime: 'import' as const, runtimeImport: options.runtimeImport } : {}),
          })
          const parsed = babel.parse(output.code, { sourceType: 'module', filename: this.file.opts.filename, configFile: false, babelrc: false })
          if (!parsed) throw new Error('script-vm-next: cannot reparse the virtualized module')
          path.node.body = parsed.program.body as typeof path.node.body
          path.node.directives = parsed.program.directives as typeof path.node.directives
          path.scope.crawl()
        },
      },
    },
  }
}

export { scriptVmNextBabel }
