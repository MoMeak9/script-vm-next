import { CompileError } from './diagnostics'
import { assembleRuntimeSource } from './runtime-assembly'
import { generateRuntimeSource } from './runtime-gen'
import { assertRuntimeTarget, resolveTarget } from './target'
import type { EcmaTarget, RuntimeMode, RuntimeRequirements } from './types'

export interface SharedRuntimeOptions {
  /** `full` (default) keeps every capability; `auto` assembles the union of `requirements`. */
  runtime?: RuntimeMode
  /** `artifact.runtimeRequirements` of every module that imports this runtime. */
  requirements?: RuntimeRequirements[]
  /** Deployment syntax baseline for the interpreter itself (default es2022). */
  target?: EcmaTarget
}

export interface SharedRuntime {
  /** ESM source exporting `__scriptvmRun` and `__scriptvmCapabilities`. */
  code: string
  /** Capabilities of an `auto` runtime; null for `full`. */
  requirements: RuntimeRequirements | null
}

const LISTS = ['opcodes', 'binaryOperators', 'unaryOperators', 'intrinsics', 'functionKinds'] as const

/** Union of several programs' runtime requirements. */
export function mergeRuntimeRequirements(requirements: RuntimeRequirements[]): RuntimeRequirements {
  const merged: RuntimeRequirements = {
    version: 1, opcodes: [], binaryOperators: [], unaryOperators: [], intrinsics: [], functionKinds: [],
    needsArguments: false, needsDynamicImport: false,
  }
  for (const item of requirements) {
    if (!item || item.version !== 1) {
      throw new CompileError('Runtime requirements must come from artifact.runtimeRequirements (version 1).', {
        code: 'INVALID_OPTION', stage: 'input',
      })
    }
    for (const key of LISTS) {
      const values = merged[key] as string[]
      for (const value of item[key] as string[]) if (!values.includes(value)) values.push(value)
    }
    merged.needsArguments ||= item.needsArguments
    merged.needsDynamicImport ||= item.needsDynamicImport
  }
  for (const key of LISTS) (merged[key] as string[]).sort()
  return merged
}

/**
 * Generate one interpreter module for every module compiled with
 * `compileModule(source, { sharedRuntime: 'import', runtimeImport })`. Each
 * module keeps its own bytecode, scope and export callbacks; only the
 * interpreter is shared. Both exports are function declarations, so they are
 * usable while a module cycle is still instantiating.
 */
export function createSharedRuntime(options: SharedRuntimeOptions = {}): SharedRuntime {
  const runtime = options.runtime ?? 'full'
  if (runtime !== 'full' && runtime !== 'auto') {
    throw new CompileError('runtime must be auto or full.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  const target = resolveTarget(options.target)
  if (runtime === 'auto' && !options.requirements?.length) {
    throw new CompileError('An auto shared runtime needs the requirements of every module that uses it.', {
      code: 'INVALID_OPTION', stage: 'input',
    })
  }
  const requirements = runtime === 'auto' ? mergeRuntimeRequirements(options.requirements!) : null
  assertRuntimeTarget(requirements, target)
  const full = generateRuntimeSource(undefined, 'full')
  const source = requirements ? assembleRuntimeSource(full, requirements) : full
  const code = [
    source,
    `function __scriptvmCapabilities() { return ${JSON.stringify(requirements)}; }`,
    'export { __scriptvmRun, __scriptvmCapabilities };', '',
  ].join('\n')
  return { code, requirements }
}
