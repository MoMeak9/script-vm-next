import type * as t from '@babel/types'
import { CompileError, compileStep } from './diagnostics'
import { emitBytecode } from './emit'
import { findDirectEval, findImportMeta, findTopLevelAwait, liftModuleInstanceAwait, normalizeAst, parseSource } from './frontend'
import { lowerToIR } from './lowering'
import { packArtifact } from './pack'
import { buildAiNotice, buildLicenseFooter, collectLicenses } from './ai-notice'
import { buildProgramSourceMap, type EncodedSourceMap } from './sourcemap'
import type { SourceMapInput } from '@jridgewell/trace-mapping'
import { allocateRegisters } from './regalloc'
import { analyzeRuntimeRequirements } from './runtime-requirements'
import {
  assertRegExpTarget, assertTargetSyntax, describeEnvironment, resolveTarget, type ResolvedTarget,
} from './target'
import type { CompiledOutput, ModuleFormat, OutputOptions, ProgramArtifact, RuntimeMode } from './types'

export interface ProgramCompileOptions extends OutputOptions {
  filename?: string
  format: ModuleFormat
  debug?: boolean
  runtime?: RuntimeMode
  exportNames?: string[]
  exportsIdentifier?: string
  notifyIdentifier?: string
  hostImports?: ProgramArtifact['hostImports']
  hostExports?: ProgramArtifact['hostExports']
  hostStarExports?: ProgramArtifact['hostStarExports']
  /** Split module evaluation at normalized declaration boundaries. */
  stageModule?: (file: t.File) => ProgramArtifact['moduleInstance']
  /** Compile the program entry as an async module (top-level await). */
  moduleAsync?: boolean
  /** Turn module-instance factory awaits into host-settled yields. */
  liftModuleAwait?: { instance: string; bridge: string }
  /** Resolved deployment syntax baseline; defaults to es2022. */
  target?: ResolvedTarget
  /** The caller already checked original source regexes against the target. */
  targetSourceChecked?: boolean
  sharedRuntime?: ProgramArtifact['sharedRuntime']
  hostModule?: ProgramArtifact['hostModule']
  relativeImportMarker?: string
  prepareImports?: (file: t.File) => void
  /** Tagged notices from the original modules, before bundling. */
  licenses?: string[]
  /** Produce a source map v3 for the packed program. */
  sourceMap?: {
    /** Generated file name recorded in the map. */
    file?: string
    /** Map from `source` (for example a bundle) back to the original files. */
    inputMap?: SourceMapInput | EncodedSourceMap | null
    /** Original text when `source` is an already parsed AST. */
    sourceText?: string
    /** Source name for unbundled positions; defaults to `filename`. */
    sourceName?: string
  }
}

export function resolveRuntimeMode(runtime: unknown, filename?: string): RuntimeMode | undefined {
  if (runtime === undefined) return undefined
  if (runtime !== 'auto' && runtime !== 'full') {
    throw new CompileError('runtime must be auto or full.', {
      code: 'INVALID_OPTION', stage: 'input', filename,
    })
  }
  return runtime
}

function rejectDirectEval(file: t.File, filename?: string): void {
  const call = compileStep('validate', filename, () => findDirectEval(file))
  if (!call) return
  throw new CompileError(
    'Direct eval is not supported: evaluated code cannot access the VM\'s bindings. Use indirect eval ((0, eval)(code)) for global code.',
    {
      code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename,
      line: call.loc?.start.line,
      column: typeof call.loc?.start.column === 'number' ? call.loc.start.column + 1 : undefined,
    }
  )
}

function validateOutputOptions(options: ProgramCompileOptions): void {
  const { filename } = options
  if (options.stripMetadata !== undefined && typeof options.stripMetadata !== 'boolean') {
    throw new CompileError('stripMetadata must be a boolean.', { code: 'INVALID_OPTION', stage: 'input', filename })
  }
  if (options.stripMetadata) {
    if (options.debug || options.sourceMap) {
      throw new CompileError('stripMetadata is incompatible with debug and sourcemap.', {
        code: 'INVALID_OPTION', stage: 'input', filename,
      })
    }
    // A native file URL is executable import syntax. Rewriting it silently
    // could change module identity or break resolution in the release directory.
    const imports = [
      ...(options.hostImports ?? []).map(item => item.source),
      ...(options.hostExports ?? []).map(item => item.source),
      ...(options.hostStarExports ?? []).map(item => item.source),
      ...(options.hostModule?.dynamicImports ?? []),
      options.sharedRuntime?.specifier ?? '',
    ]
    if (imports.some(source => /^(?:file:|[/\\]|[a-z]:[/\\])/i.test(source))) {
      throw new CompileError('stripMetadata cannot publish absolute module paths. Use portable specifiers with external and preserveExternals.', {
        code: 'INVALID_OPTION', stage: 'input', filename,
      })
    }
  }
}

/** Shared, filesystem-free compiler pipeline used after module resolution. */
export function compileProgram(source: string | t.File, options: ProgramCompileOptions): CompiledOutput {
  const { filename, format } = options
  const target = options.target ?? resolveTarget(undefined)
  const parsed = typeof source === 'string'
    ? compileStep('parse', filename, () => parseSource(source, format === 'esm' ? 'module' : 'script'))
    : source
  if (!options.targetSourceChecked) {
    compileStep('validate', filename, () => assertRegExpTarget(parsed, target, filename))
  }
  const topLevelAwait = findTopLevelAwait(parsed)
  const importMeta = findImportMeta(parsed)
  if (importMeta && format !== 'esm') {
    throw new CompileError('import.meta exists only in ES modules; use ESM output.', {
      code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename,
      line: importMeta.line, column: importMeta.column,
    })
  }
  if (importMeta && !options.notifyIdentifier) {
    throw new CompileError('import.meta requires module bundling or compileModule to provide the host module identity.', {
      code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename,
      line: importMeta.line, column: importMeta.column,
    })
  }
  if (importMeta && options.hostModule) options.hostModule.importMeta = true
  if (topLevelAwait && format !== 'esm') {
    throw new CompileError('Top-level await requires ESM output; it has no native equivalent in CommonJS or IIFE code.', {
      code: 'UNSUPPORTED_FEATURE', stage: 'normalize', filename,
      line: topLevelAwait.line, column: topLevelAwait.column,
    })
  }
  const moduleAsync = Boolean(options.moduleAsync || topLevelAwait)
  if (options.prepareImports) compileStep('bundle', filename, () => options.prepareImports!(parsed))
  validateOutputOptions(options)
  const licenses = options.stripMetadata || options.aiNotice ? options.licenses ?? collectLicenses(parsed) : []
  const header = buildAiNotice(options.aiNotice, filename)
  const footer = buildLicenseFooter(licenses)
  if (options.stripMetadata && /source(?:Mapping)?URL\s*=/.test(header + footer)) {
    throw new CompileError('stripMetadata cannot include source URLs in notices.', {
      code: 'INVALID_INPUT', stage: 'validate', filename,
    })
  }
  rejectDirectEval(parsed, filename)
  const file = compileStep('normalize', filename, () => normalizeAst(parsed, filename, options.relativeImportMarker))
  if (options.liftModuleAwait) compileStep('normalize', filename, () => liftModuleInstanceAwait(
    file, options.liftModuleAwait!.instance, options.liftModuleAwait!.bridge,
  ))
  const moduleInstance = compileStep('normalize', filename, () => options.stageModule?.(file))
  // Only script output shares the host's global object; modules stay isolated.
  const lowered = compileStep('lower', filename, () => lowerToIR(file, options.exportsIdentifier, format === 'iife', moduleAsync))
  const allocated = compileStep('allocate', filename, () => allocateRegisters(lowered))
  const artifact = compileStep('emit', filename, () => emitBytecode(
    allocated, format, options.exportNames ?? [], Boolean(options.debug)
  ))
  if (options.notifyIdentifier) artifact.notifyIdentifier = options.notifyIdentifier
  if (options.hostImports?.length) artifact.hostImports = options.hostImports
  if (options.hostExports?.length) artifact.hostExports = options.hostExports
  if (options.hostStarExports?.length) artifact.hostStarExports = options.hostStarExports
  if (moduleInstance) artifact.moduleInstance = moduleInstance
  if (options.sharedRuntime) artifact.sharedRuntime = options.sharedRuntime
  if (options.hostModule && (moduleInstance || options.hostModule.dynamicImports.length || options.hostModule.importMeta)) {
    artifact.hostModule = options.hostModule
  }
  // Include all header lines before locating bytecode positions for source maps.
  const requirements = compileStep('pack', filename, () => analyzeRuntimeRequirements(artifact))
  const runtimeMode = options.runtime === 'full' ? 'full' : 'auto'
  compileStep('pack', filename, () => assertTargetSyntax(artifact, target, filename, requirements, runtimeMode))
  const packed = compileStep('pack', filename, () => packArtifact(artifact, options.runtime, options.stripMetadata))
  const code = header + packed + footer
  const output: CompiledOutput = {
    code, artifact, environment: describeEnvironment(artifact, requirements, target, runtimeMode),
  }
  if (options.sourceMap) {
    output.map = compileStep('pack', filename, () => buildProgramSourceMap(code, artifact, {
      file: options.sourceMap.file,
      filename: options.sourceMap.sourceName ?? filename ?? 'input.js',
      source: options.sourceMap.sourceText ?? (typeof source === 'string' ? source : ''),
      inputMap: options.sourceMap.inputMap as SourceMapInput | null | undefined,
    }))
  }
  // The position table is an internal compiler product; the map replaces it.
  delete artifact.sourcePositions
  return output
}
