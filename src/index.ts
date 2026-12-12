import compile, { resolveFormat } from './compiler'
import type { CompileOptions } from './compiler/types'
import { compileModule, type CompileModuleOptions } from './compiler/module-api'
import { createSharedRuntime, mergeRuntimeRequirements, type SharedRuntime, type SharedRuntimeOptions } from './compiler/shared-runtime'

export { compile, resolveFormat, compileModule, createSharedRuntime, mergeRuntimeRequirements }
export type { CompileModuleOptions, SharedRuntime, SharedRuntimeOptions }
export { VERSION } from './version'
export { compileSource, CompileError } from './core'
export type { CompileOptions }
export type {
  CompileSourceOptions, SourceCompileOptions, CompileErrorCode, CompileErrorDetails, CompileStage,
  CompiledOutput, ProgramArtifact, FunctionMeta, ModuleFormat, RuntimeMode, RuntimeRequirements,
  AiNoticeOption, AiNoticeOptions, EcmaTarget, EnvironmentReport,
} from './core'

export function transform(inputPath: string, options?: CompileOptions): string {
  return compile(inputPath, null, options).code
}
