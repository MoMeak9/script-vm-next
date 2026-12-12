import generatorModule from '@babel/generator'
import { GenMapping, addMapping, setSourceContent, toEncodedMap } from '@jridgewell/gen-mapping'
import { TraceMap, eachMapping, originalPositionFor, type EncodedSourceMap } from '@jridgewell/trace-mapping'
import { compileModule, type CompileModuleOptions } from '../index'

// Interop for @babel/generator's default export across ESM and CJS builds.
const generate = (generatorModule as unknown as { default?: typeof generatorModule }).default ?? generatorModule

interface BabelFile {
  code: string
  opts: { filename?: string; generatorOpts?: { sourceMaps?: boolean | 'inline' | 'both'; sourceFileName?: string } }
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
  /** Deployment syntax baseline for the wrapper and interpreter. Defaults to `es2022`. */
  target?: CompileModuleOptions['target']
  /** Keep debug instruction listings in the artifact. */
  debug?: boolean
  /**
   * Import one shared interpreter from this module specifier instead of
   * embedding an assembled one. Use `createSharedRuntime()` to emit it.
   */
  runtimeImport?: string
}

const virtualized = Symbol('script-vm-next virtualized')

// Babel's final printer reads locations in the reparsed VM output. Trace each
// instruction through the printed module (including any upstream input map),
// then let Babel account for its final formatting and any later transforms.
function composeInstructionMap(vm: EncodedSourceMap, printed: TraceMap) {
  const map = new GenMapping()
  printed.resolvedSources.forEach((source, index) => {
    setSourceContent(map, source, printed.sourcesContent?.[index] ?? null)
  })
  eachMapping(new TraceMap(vm), ({ generatedLine: line, generatedColumn: column, originalLine, originalColumn }) => {
    if (originalLine == null) return
    const original = originalPositionFor(printed, { line: originalLine, column: originalColumn })
    if (original.source == null) return
    addMapping(map, { generated: { line, column }, source: original.source, original, name: original.name })
    // Only the start of the opcode is mapped. Do not carry this position
    // across operands or the remaining module metadata on the same line.
    addMapping(map, { generated: { line, column: column + 1 } })
  })
  return toEncodedMap(map)
}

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
          const { generatorOpts } = this.file.opts
          const sourcemap = Boolean(generatorOpts?.sourceMaps)
          const printOptions = {
            sourceMaps: sourcemap,
            sourceFileName: generatorOpts?.sourceFileName ?? 'module.mjs',
            inputSourceMap: sourcemap ? this.file.inputMap?.toObject() : undefined,
          }
          const ast = babel.types.cloneNode(path.node) as unknown as Parameters<typeof generate>[0]
          const printed = generate(ast, printOptions, this.file.code)
          const output = compileModule(printed.code, {
            filename: this.file.opts.filename ?? 'module.mjs',
            runtime: options.runtime,
            target: options.target,
            debug: options.debug,
            sourcemap,
            ...(options.runtimeImport ? { sharedRuntime: 'import' as const, runtimeImport: options.runtimeImport } : {}),
          })
          const parsed = babel.parse(output.code, { sourceType: 'module', filename: this.file.opts.filename, configFile: false, babelrc: false })
          if (!parsed) throw new Error('script-vm-next: cannot reparse the virtualized module')
          if (output.map && printed.map) {
            const map = composeInstructionMap(output.map, new TraceMap(printed.map as EncodedSourceMap))
            this.file.inputMap = { toObject: () => map }
          }
          path.node.body = parsed.program.body as typeof path.node.body
          path.node.directives = parsed.program.directives as typeof path.node.directives
          path.scope.crawl()
        },
      },
    },
  }
}

export { scriptVmNextBabel }
