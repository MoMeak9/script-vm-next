import { bundleModuleSource } from './bundler'
import { stageModuleEvaluation } from './module-evaluation'
import { outputOptions } from './ai-notice'
import { compileProgram, resolveRuntimeMode } from './core-pipeline'
import { CompileError, compileStep } from './diagnostics'
import { resolveTarget } from './target'
import type { CompiledOutput, EcmaTarget, OutputOptions, RuntimeMode } from './types'

export interface CompileModuleOptions extends OutputOptions {
  /** Module identity for diagnostics; it is never read and need not exist. */
  filename?: string
  /** Assemble only required runtime capabilities by default. */
  runtime?: RuntimeMode
  debug?: boolean
  /** Deployment ECMAScript baseline for the wrapper and interpreter (default es2022). */
  target?: EcmaTarget
  /**
   * Keep every import as a native import with its original specifier (the
   * only mode: the string API never reads or resolves dependencies).
   */
  externalizeAll?: true
  /** Return a source map v3 in `map`, with `filename` as its source. */
  sourcemap?: boolean
  /**
   * `import`: do not embed the interpreter; import it from `runtimeImport`, a
   * module produced by `createSharedRuntime()`. `runtime` is then ignored.
   */
  sharedRuntime?: 'import'
  /** Specifier of the shared runtime module, kept verbatim in the import. */
  runtimeImport?: string
}

/**
 * Virtualize one ES module given as source text. Imports keep their original
 * specifiers and order as native imports; `export * from` and re-exports of
 * imported bindings are linked natively by the host; local exports are live
 * bindings of the VM module. No file is read or written and no resolver runs.
 */
export function compileModule(source: string, options: CompileModuleOptions = {}): CompiledOutput {
  if (typeof source !== 'string') {
    throw new CompileError('Source must be a string.', { code: 'INVALID_INPUT', stage: 'input' })
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new CompileError('Options must be an object.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  if (options.filename !== undefined && (typeof options.filename !== 'string' || !options.filename)) {
    throw new CompileError('filename must be a non-empty string.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  const filename = options.filename ?? 'module.mjs'
  if (options.externalizeAll !== undefined && options.externalizeAll !== true) {
    throw new CompileError('compileModule never reads dependencies; externalizeAll must be true or omitted.', {
      code: 'UNSUPPORTED_FEATURE', stage: 'input', filename,
    })
  }
  const runtime = resolveRuntimeMode(options.runtime, filename)
  const target = resolveTarget(options.target, filename)
  if (options.sharedRuntime !== undefined && options.sharedRuntime !== 'import') {
    throw new CompileError("sharedRuntime must be 'import' or omitted.", { code: 'INVALID_OPTION', stage: 'input', filename })
  }
  if (options.sharedRuntime && (typeof options.runtimeImport !== 'string' || !options.runtimeImport)) {
    throw new CompileError('sharedRuntime: \'import\' needs runtimeImport, the shared runtime module specifier.', {
      code: 'INVALID_OPTION', stage: 'input', filename,
    })
  }
  if (options.sourcemap !== undefined && typeof options.sourcemap !== 'boolean') {
    throw new CompileError('sourcemap must be a boolean.', { code: 'INVALID_OPTION', stage: 'input', filename })
  }
  const linked = compileStep('bundle', filename, () => bundleModuleSource(
    source, filename, Boolean(options.sourcemap), target,
  ))
  return compileProgram(linked.code, {
    filename, format: 'esm', debug: options.debug, runtime,
    ...outputOptions(options),
    target,
    bundledInputsChecked: true,
    licenses: linked.licenses,
    exportNames: linked.entryExports,
    exportsIdentifier: linked.exportsIdentifier,
    notifyIdentifier: linked.notifyIdentifier,
    hostImports: linked.hostImports,
    hostExports: linked.hostExports,
    hostStarExports: linked.hostStarExports,
    stageModule: file => stageModuleEvaluation(file, linked),
    liftModuleAwait: linked.asyncModule
      ? { instance: linked.instanceIdentifier, bridge: linked.notifyIdentifier }
      : undefined,
    sourceMap: options.sourcemap ? { inputMap: linked.map } : undefined,
    sharedRuntime: options.sharedRuntime ? { specifier: options.runtimeImport! } : undefined,
    hostModule: { dynamicImports: linked.dynamicImports, importMeta: linked.importMeta, hotMarkers: linked.hotMarkers },
  })
}
