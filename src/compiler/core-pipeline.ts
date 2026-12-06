import type * as t from '@babel/types'
import { CompileError, compileStep } from './diagnostics'
import { emitBytecode } from './emit'
import { findDirectEval, normalizeAst, parseSource } from './frontend'
import { lowerToIR } from './lowering'
import { packArtifact } from './pack'
import { allocateRegisters } from './regalloc'
import type { CompiledOutput, ModuleFormat, ProgramArtifact, RuntimeMode } from './types'

export interface ProgramCompileOptions {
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
  moduleInstance?: ProgramArtifact['moduleInstance']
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

/** Shared, filesystem-free compiler pipeline used after module resolution. */
export function compileProgram(source: string | t.File, options: ProgramCompileOptions): CompiledOutput {
  const { filename, format } = options
  const parsed = typeof source === 'string'
    ? compileStep('parse', filename, () => parseSource(source, format === 'esm' ? 'module' : 'script'))
    : source
  rejectDirectEval(parsed, filename)
  const file = compileStep('normalize', filename, () => normalizeAst(parsed))
  // Only script output shares the host's global object; modules stay isolated.
  const lowered = compileStep('lower', filename, () => lowerToIR(file, options.exportsIdentifier, format === 'iife'))
  const allocated = compileStep('allocate', filename, () => allocateRegisters(lowered))
  const artifact = compileStep('emit', filename, () => emitBytecode(
    allocated, format, options.exportNames ?? [], Boolean(options.debug)
  ))
  if (options.notifyIdentifier) artifact.notifyIdentifier = options.notifyIdentifier
  if (options.hostImports?.length) artifact.hostImports = options.hostImports
  if (options.hostExports?.length) artifact.hostExports = options.hostExports
  if (options.hostStarExports?.length) artifact.hostStarExports = options.hostStarExports
  if (options.moduleInstance) artifact.moduleInstance = options.moduleInstance
  const code = compileStep('pack', filename, () => packArtifact(artifact, options.runtime))
  return { code, artifact }
}
