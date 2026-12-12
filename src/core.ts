import traverseModule from '@babel/traverse'
import type * as t from '@babel/types'
import { outputOptions } from './compiler/ai-notice'
import { compileProgram, resolveRuntimeMode } from './compiler/core-pipeline'
import { CompileError, compileStep } from './compiler/diagnostics'
import { parseSource } from './compiler/frontend'
import { resolveTarget } from './compiler/target'
import type { CompiledOutput, EcmaTarget, OutputOptions, RuntimeMode } from './compiler/types'

export { CompileError } from './compiler/diagnostics'
export type { CompileErrorCode, CompileErrorDetails, CompileStage } from './compiler/diagnostics'
export type {
  CompiledOutput, ProgramArtifact, FunctionMeta, ModuleFormat, RuntimeMode, RuntimeRequirements,
  AiNoticeOption, AiNoticeOptions, EcmaTarget, EnvironmentReport,
} from './compiler/types'

const traverse: typeof traverseModule = typeof traverseModule === 'function'
  ? traverseModule
  : (traverseModule as unknown as { default: typeof traverseModule }).default

export interface CompileSourceOptions extends OutputOptions {
  /** Label used in diagnostics. No file is read or written. */
  filename?: string
  debug?: boolean
  /** Assemble the required interpreter by default; use full for diagnostics. */
  runtime?: RuntimeMode
  /** Deployment ECMAScript baseline for the interpreter (default es2022). */
  target?: EcmaTarget
  /** The source API accepts a standalone script and emits an IIFE. */
  format?: 'iife'
  /** Return a source map v3 in `map`, with `filename` as its source. */
  sourcemap?: boolean
}

/** Alias matching the source-first API naming convention. */
export type SourceCompileOptions = CompileSourceOptions

function rejectModules(file: t.File, filename: string): void {
  const position = (node: t.Node) => ({
    line: node.loc?.start.line,
    column: typeof node.loc?.start.column === 'number' ? node.loc.start.column + 1 : undefined,
  })
  const reject = (node: t.Node, feature: string): never => {
    throw new CompileError(
      `${feature} is not supported by compileSource; use the Node file API for modules.`,
      { code: 'UNSUPPORTED_MODULE', stage: 'validate', filename, ...position(node) }
    )
  }
  // Static module declarations and import.meta are not part of the Script
  // grammar, so they are syntax errors rather than unsupported features.
  const rejectSyntax = (node: t.Node, feature: string): never => {
    const message = `${feature} is only valid in a module; use the Node file API for modules.`
    throw new CompileError(message, {
      code: 'SYNTAX_ERROR', stage: 'parse', filename, ...position(node),
      cause: Object.assign(new SyntaxError(message), { loc: node.loc?.start }),
    })
  }

  traverse(file, {
    ImportDeclaration(path) { rejectSyntax(path.node, 'Static import') },
    ExportNamedDeclaration(path) { rejectSyntax(path.node, 'Export') },
    ExportDefaultDeclaration(path) { rejectSyntax(path.node, 'Export') },
    ExportAllDeclaration(path) { rejectSyntax(path.node, 'Re-export') },
    Import(path) { reject(path.node, 'Dynamic import') },
    MetaProperty(path) {
      if (path.node.meta.name === 'import') rejectSyntax(path.node, 'import.meta')
    },
    ReferencedIdentifier(path) {
      const name = path.node.name
      if (['require', 'module', 'exports'].includes(name) && !path.scope.getBinding(name)) {
        reject(path.node, `CommonJS global '${name}'`)
      }
    },
  })
}

/**
 * Compile a single JavaScript script without filesystem access or code execution.
 * Module syntax and unbound CommonJS globals are rejected. The emitted IIFE uses
 * its execution host's globals; it is not a security sandbox.
 */
export function compileSource(source: string, options: CompileSourceOptions = {}): CompiledOutput {
  if (typeof source !== 'string') {
    throw new CompileError('Source must be a string.', { code: 'INVALID_INPUT', stage: 'input' })
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new CompileError('Options must be an object.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  if (options.filename !== undefined && typeof options.filename !== 'string') {
    throw new CompileError('filename must be a string.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  const filename = options.filename ?? 'source.js'
  const runtime = resolveRuntimeMode(options.runtime, filename)
  const target = resolveTarget(options.target, filename)
  if (options.format !== undefined && options.format !== 'iife') {
    throw new CompileError('compileSource only supports the iife format.', {
      code: 'INVALID_FORMAT', stage: 'input', filename,
    })
  }
  if (options.debug !== undefined && typeof options.debug !== 'boolean') {
    throw new CompileError('debug must be a boolean.', { code: 'INVALID_OPTION', stage: 'input', filename })
  }
  const file = compileStep('parse', filename, () => parseSource(source, 'unambiguous'))
  compileStep('validate', filename, () => rejectModules(file, filename))
  // Unambiguous parsing identifies module constructs for useful diagnostics;
  // still enforce script grammar (for example, reject top-level await).
  const script = file.program.sourceType === 'module'
    ? compileStep('parse', filename, () => parseSource(source, 'script'))
    : file
  if (options.sourcemap !== undefined && typeof options.sourcemap !== 'boolean') {
    throw new CompileError('sourcemap must be a boolean.', { code: 'INVALID_OPTION', stage: 'input', filename })
  }
  return compileProgram(script, {
    filename, format: 'iife', debug: options.debug, runtime, target,
    ...outputOptions(options),
    sourceMap: options.sourcemap ? { sourceText: source } : undefined,
  })
}
