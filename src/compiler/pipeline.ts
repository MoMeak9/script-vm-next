import * as fs from 'node:fs'
import * as path from 'node:path'
import { bundle, detectModuleFormat, hasCJSSyntax, hasModuleSyntax } from './bundler'
import { outputOptions } from './ai-notice'
import { compileProgram, resolveRuntimeMode } from './core-pipeline'
import { resolutionManifests } from './module-resolution'
import { CompileError, compileStep } from './diagnostics'
import { rebaseDynamicImports } from './dynamic-import'
import { resolveTarget } from './target'
import type { BundleResult } from './bundler'
import type { CompiledOutput, CompileOptions, ModuleFormat, ProgramArtifact } from './types'

function defaultOutputPath(inputPath: string, format: ModuleFormat): string {
  const ext = path.extname(inputPath)
  const name = path.basename(inputPath, ext)
  const fileExt = format === 'esm' ? '.vm.mjs' : format === 'cjs' ? '.vm.cjs' : '.vm.js'
  return path.join(path.dirname(inputPath), `${name}${fileExt}`)
}

export function resolveFormat(sourceFile: string, sourceCode: string, format?: string): ModuleFormat {
  if (format !== undefined && format !== 'auto') {
    if (format !== 'iife' && format !== 'esm' && format !== 'cjs') {
      throw new CompileError(`Unknown output format '${format}'; expected auto, iife, esm, or cjs.`, {
        code: 'INVALID_FORMAT', stage: 'input', filename: sourceFile,
      })
    }
    return format
  }
  return detectModuleFormat(sourceFile, sourceCode)
}

export default function compile(
  sourceFile: string,
  outputFile?: string | null,
  options: CompileOptions = {}
): CompiledOutput {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new CompileError('Options must be an object.', { code: 'INVALID_OPTION', stage: 'input' })
  }
  const release = outputOptions(options)
  const runtime = resolveRuntimeMode(options.runtime, sourceFile)
  if (options.obfuscate) {
    throw new CompileError('obfuscate is reserved and is not implemented.', {
      code: 'UNSUPPORTED_FEATURE', stage: 'input', filename: sourceFile,
    })
  }

  const sourceCode = compileStep('read', sourceFile, () => fs.readFileSync(sourceFile, 'utf-8'))
  const format = resolveFormat(sourceFile, sourceCode, options.format)
  const targetEnvironment = resolveTarget(options.target, sourceFile)
  const entryPath = fs.realpathSync(sourceFile)
  const outputDir = typeof outputFile === 'string' ? path.dirname(path.resolve(outputFile)) : path.dirname(entryPath)
  // Format detection reads the nearest manifest, so it is an input as well.
  const watchFiles = new Set([entryPath, ...resolutionManifests(path.resolve(sourceFile)), ...resolutionManifests(entryPath)])

  let codeToCompile = sourceCode
  let exportNames: string[] = []
  let notifyIdentifier: string | undefined
  let exportsIdentifier: string | undefined
  let hostImports: ProgramArtifact['hostImports']
  let hostExports: ProgramArtifact['hostExports']
  const shouldBundle = options.bundle !== false
  let inputMap: BundleResult['map']
  let licenses: string[] | undefined
  let relativeImportMarker: string | undefined
  let moduleAsync = false
  let bundled = false
  const hostModule: ProgramArtifact['hostModule'] = { dynamicImports: [], importMeta: false, hotMarkers: [] }

  if (shouldBundle && (
    format === 'esm' && hasModuleSyntax(sourceCode) ||
    format === 'cjs' && hasCJSSyntax(sourceCode)
  )) {
    const bundledResult = compileStep('bundle', sourceFile, () => bundle(sourceFile, {
      outputDir,
      external: options.external,
      basePath: options.basePath,
      sourceType: format === 'esm' ? 'module' : 'script',
      sourceMap: Boolean(options.sourcemap),
      preserveExternals: Boolean(options.preserveExternals),
      target: targetEnvironment,
    }))
    bundled = true
    codeToCompile = bundledResult.code
    exportNames = bundledResult.entryExports
    notifyIdentifier = bundledResult.notifyIdentifier
    exportsIdentifier = bundledResult.exportsIdentifier
    hostImports = bundledResult.hostImports
    hostExports = bundledResult.hostExports
    for (const input of bundledResult.inputs) watchFiles.add(input)
    inputMap = bundledResult.map
    licenses = bundledResult.licenses
    relativeImportMarker = bundledResult.relativeImportMarker
    hostModule.dynamicImports = bundledResult.dynamicImports
    hostModule.importMeta = Boolean(bundledResult.importMeta)
    moduleAsync = Boolean(bundledResult.asyncModule)
  }

  const output = compileProgram(codeToCompile, {
    filename: sourceFile, format, debug: options.debug, runtime,
    exportNames, exportsIdentifier, notifyIdentifier, hostImports, hostExports, licenses,
    hostModule, relativeImportMarker, moduleAsync, target: targetEnvironment,
    bundledInputsChecked: bundled,
    prepareImports: relativeImportMarker ? undefined : file => {
      const literals = new Set<string>()
      rebaseDynamicImports(file, entryPath, outputDir, '@script-vm/intrinsic/RelativeSpecifier', literals,
        watchFiles, options.preserveExternals ? new Set(options.external) : undefined)
      hostModule.dynamicImports = [...literals]
    },
    ...release,
    // Without bundling, positions refer to the entry file itself.
    sourceMap: options.sourcemap ? { inputMap, sourceText: sourceCode, sourceName: path.resolve(sourceFile) } : undefined,
  })

  output.watchFiles = [...watchFiles]

  const target = typeof outputFile === 'string' ? outputFile
    : outputFile === undefined ? defaultOutputPath(sourceFile, format) : null
  if (target !== null) {
    if (release.stripMetadata && fs.existsSync(`${target}.map`)) {
      throw new CompileError('A source map already exists beside this output. Use a clean release directory.', {
        code: 'IO_ERROR', stage: 'write', filename: `${target}.map`,
      })
    }
    if (output.map) {
      // Written maps use sources relative to the map, beside the output.
      const directory = path.dirname(path.resolve(target))
      output.map.file = path.basename(target)
      output.map.sources = output.map.sources.map(source => source === null ? null
        : path.relative(directory, source).split(path.sep).join('/'))
      output.code += `\n//# sourceMappingURL=${encodeURIComponent(path.basename(target))}.map\n`
      compileStep('write', `${target}.map`, () => fs.writeFileSync(`${target}.map`, JSON.stringify(output.map)))
    }
    compileStep('write', target, () => fs.writeFileSync(target, output.code))
  }

  return output
}
