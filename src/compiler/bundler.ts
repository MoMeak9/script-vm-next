/**
 * Module bundler for script-vm-next
 *
 * Resolves local and package ESM imports, inlines dependent modules into a single
 * source string, and converts import/export syntax into plain ES5 that the VM
 * can execute.
 *
 * CommonJS, builtin and explicitly external imports use the native ESM loader.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as parser from '@babel/parser'
import traverse from '@babel/traverse'
import type { NodePath } from '@babel/traverse'
import * as types from '@babel/types'
import generator from '@babel/generator'
import { collectLicenses } from './ai-notice'
import { findImportMeta, findTopLevelAwait, parseSource, rejectDirectEval, validateResourceDeclarations } from './frontend'
import { CompileError, compileStep } from './diagnostics'
import { assertRegExpTarget } from './target'
import { rebaseDynamicImports } from './dynamic-import'
import type { ImportAttributes, ProgramArtifact } from './types'
import { resolutionManifests, resolveStaticImports, type ResolvedImport } from './module-resolution'
import { MappedConcat, type MappedCode } from './sourcemap'

/** Generate rewritten module code, with a map to `sourceFileName` if given. */
function generate(ast: types.File, source: string, sourceFileName?: string): MappedCode {
  if (!sourceFileName) return { code: generator(ast).code }
  const result = generator(ast, { sourceMaps: true, sourceFileName }, source)
  return { code: result.code, map: result.map as MappedCode['map'] }
}

export interface BundleOptions {
  /** Dynamic imports are evaluated relative to the output module. */
  outputDir?: string
  /** Extra module names to treat as external (not inlined) */
  external?: string[]
  /** Base path for resolving relative imports. Defaults to entry file's directory */
  basePath?: string
  /** Source type hint: 'module' for ESM, 'script' for CJS. Auto-detected if omitted. */
  sourceType?: 'module' | 'script'
  /** Return a map from the bundled code back to each module file. */
  sourceMap?: boolean
  /** Keep `external` specifiers verbatim instead of resolving them to file URLs. */
  preserveExternals?: boolean
  /** Deployment syntax baseline; validates original source regular expressions. */
  target?: import('./target').ResolvedTarget
}

interface ModuleInfo {
  id: string // normalised relative path used as key
  absPath: string
  source: string
  deps: string[] // ids of modules this module imports
  imports?: Map<string, ResolvedImport>
  licenses: string[]
  /** Module-level await suspends evaluation until the value settles. */
  asyncModule?: boolean
  asyncPosition?: { line: number; column: number }
  /** First `import.meta` use; only the entry may keep its host identity. */
  importMeta?: { line: number; column: number }
}

// ────────────────────────────────────────────────
// Module resolution
// ────────────────────────────────────────────────

function isRelative(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../')
}

const EXTENSIONS = ['.js', '.ts', '.mjs', '.cjs', '']

function resolveModulePath(specifier: string, fromDir: string): string | null {
  const base = path.resolve(fromDir, specifier)

  // Try exact path first, then with extensions, then as directory/index
  for (const ext of EXTENSIONS) {
    const candidate = base + ext
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  // Try directory index
  for (const ext of ['.js', '.ts', '.mjs', '.cjs']) {
    const candidate = path.join(base, 'index' + ext)
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

// ────────────────────────────────────────────────
// Dependency graph building
// ────────────────────────────────────────────────

/** Record a file read for the bundle and the manifests that classified it. */
function recordInput(inputs: Set<string>, filename: string): void {
  inputs.add(filename)
  for (const manifest of resolutionManifests(filename)) inputs.add(manifest)
}

/** Validate user input before module rewriting changes positions and bindings. */
function parseBundleInput(
  source: string, sourceType: 'module' | 'script', filename: string,
  target?: import('./target').ResolvedTarget,
): types.File {
  const ast = compileStep('parse', filename, () => parseSource(source, sourceType))
  validateResourceDeclarations(ast, filename)
  if (target) assertRegExpTarget(ast, target, filename)
  rejectDirectEval(ast, filename)
  return ast
}

function collectModules(
  entryPath: string,
  externals: Set<string>,
  entryDir: string,
  inputs: Set<string>,
  preserveExternals = false,
  target?: import('./target').ResolvedTarget,
): Map<string, ModuleInfo> {
  const modules = new Map<string, ModuleInfo>()
  function visit(absPath: string, json = false) {
    const realPath = fs.realpathSync(absPath)
    const id = path.relative(entryDir, realPath)
    if (modules.has(id)) return
    recordInput(inputs, realPath)
    const source = json ? jsonModuleSource(realPath) : fs.readFileSync(realPath, 'utf-8')
    const ast = json ? parseModule(source) : parseBundleInput(source, 'module', realPath, target)
    const asyncPosition = findTopLevelAwait(ast)
    const importMeta = findImportMeta(ast)
    const specifiers: string[] = []
    const jsonSpecifiers = new Set<string>()
    const attributesBySpecifier = new Map<string, ImportAttributes | undefined>()
    const importPosition = new Map<string, types.Node>()
    for (const node of ast.program.body) {
      if (!(types.isImportDeclaration(node) || types.isExportAllDeclaration(node)
        || types.isExportNamedDeclaration(node) && node.source)) continue
      const attributes = readImportAttributes(node, realPath)
      const specifier = node.source!.value
      if (attributesBySpecifier.has(specifier)
        && attributesBySpecifier.get(specifier)?.type !== attributes?.type) {
        const start = node.loc?.start
        throw new CompileError(
          `Import '${specifier}' is used both with and without { type: 'json' } in '${realPath}'.`,
          {
            code: 'BUNDLE_ERROR', stage: 'bundle', filename: realPath,
            line: start?.line, column: start ? start.column + 1 : undefined,
          },
        )
      }
      attributesBySpecifier.set(specifier, attributes)
      importPosition.set(specifier, node)
      if (attributes?.type === 'json') jsonSpecifiers.add(specifier)
      specifiers.push(specifier)
    }
    const imports = resolveStaticImports(specifiers, realPath, externals, preserveExternals)
    for (const resolved of imports.values()) {
      // A native file: import was classified (CommonJS or ESM) from its source
      // and package scope; a change there can move it into the inlined graph.
      if (resolved.external?.startsWith('file:')) recordInput(inputs, fileURLToPath(resolved.external))
    }
    const deps: string[] = []
    modules.set(id, {
      id, absPath: realPath, source, deps, imports, licenses: collectLicenses(ast),
      asyncModule: Boolean(asyncPosition), asyncPosition, importMeta,
    })
    for (const [specifier, resolved] of imports) {
      if (!resolved.filename) continue
      const expectJson = jsonSpecifiers.has(specifier)
      const isJsonFile = path.extname(resolved.filename) === '.json'
      if (expectJson && !isJsonFile) {
        const start = importPosition.get(specifier)?.loc?.start
        throw new CompileError(
          `Import attribute { type: 'json' } on '${specifier}' requires a .json file, but it resolves to '${resolved.filename}'.`,
          {
            code: 'BUNDLE_ERROR', stage: 'bundle', filename: realPath,
            line: start?.line, column: start ? start.column + 1 : undefined,
          },
        )
      }
      if (isJsonFile && !expectJson) {
        const start = importPosition.get(specifier)?.loc?.start
        throw new CompileError(
          `JSON module '${specifier}' in '${realPath}' requires the import attribute { type: 'json' }.`,
          {
            code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: realPath,
            line: start?.line, column: start ? start.column + 1 : undefined,
          },
        )
      }
      deps.push(path.relative(entryDir, resolved.filename))
      visit(resolved.filename, isJsonFile)
    }
  }
  visit(entryPath)
  return modules
}

// ────────────────────────────────────────────────
// Dependency evaluation order with cycle detection
// ────────────────────────────────────────────────

function topoSort(modules: Map<string, ModuleInfo>, entryId: string, allowCycles: boolean): { sorted: string[]; cyclic: boolean } {
  const sorted: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>() // grey nodes for cycle detection
  let cyclic = false

  function dfs(id: string) {
    if (visited.has(id)) return
    if (visiting.has(id)) {
      if (!allowCycles) throw new Error(`Circular dependency detected involving '${id}'`)
      cyclic = true
      return
    }
    visiting.add(id)
    const mod = modules.get(id)
    if (mod) {
      for (const dep of mod.deps) {
        dfs(dep)
      }
    }
    visiting.delete(id)
    visited.add(id)
    sorted.push(id)
  }

  // Start at the entry: module discovery inserts dependencies first, which
  // would otherwise choose the wrong evaluation order within a cycle.
  dfs(entryId)
  for (const id of modules.keys()) dfs(id)

  return { sorted, cyclic }
}

/** Native imports run before the VM. Reject graphs that would reorder effects. */
function nativeDependencyOrder(modules: Map<string, ModuleInfo>, entryId: string, entryDir: string): string[] {
  const visited = new Set<string>()
  const native = new Set<string>()
  let completedModule: string | undefined
  const visit = (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    const mod = modules.get(id)!
    for (const [specifier, resolved] of mod.imports!) {
      if (resolved.filename) {
        visit(path.relative(entryDir, resolved.filename))
      } else if (!native.has(resolved.external!)) {
        if (completedModule !== undefined && !resolved.external!.startsWith('node:')) {
          throw new Error(`Cannot preserve module evaluation order: host external '${specifier}' in '${id}' would execute before inlined module '${completedModule}'. Keep this dependency in the inlined ESM graph instead of marking it external; CommonJS dependencies interleaved after inlined module evaluation require a loader that this compiler does not support`)
        }
        native.add(resolved.external!)
      }
    }
    completedModule = id
  }
  visit(entryId)
  return [...native]
}

// ────────────────────────────────────────────────
// Transform a single module's AST
// ────────────────────────────────────────────────

interface ExportBinding {
  local: string
  source?: string
  namespace?: boolean
  identity: string
  host?: { source: string; imported: string; namespace?: boolean; attributes?: ImportAttributes }
}

type ModuleExports = Map<string, ExportBinding>

function exportName(node: types.Identifier | types.StringLiteral): string {
  return types.isIdentifier(node) ? node.name : node.value
}

function parseModule(source: string): types.File {
  return parser.parse(source, { sourceType: 'module' })
}

/** Read the attributes of one static import/export edge. Only JSON modules
 * have a native loader in the supported target set; everything else is a
 * positioned unsupported-feature diagnostic rather than a loader error. */
function readImportAttributes(
  node: types.ImportDeclaration | types.ExportAllDeclaration | types.ExportNamedDeclaration,
  filename: string,
): ImportAttributes | undefined {
  const attributes = (node as unknown as { attributes?: types.ImportAttribute[] | null }).attributes
    ?? (node as unknown as { assertions?: types.ImportAttribute[] | null }).assertions
  if (!attributes?.length) return undefined
  const result: ImportAttributes = {}
  for (const attribute of attributes) {
    const key = types.isIdentifier(attribute.key) ? attribute.key.name : attribute.key.value
    const value = attribute.value.value
    if (key !== 'type' || value !== 'json') {
      const start = attribute.loc?.start
      throw new CompileError(
        `Unsupported import attribute ${key}=${JSON.stringify(value)} in '${filename}'; only { type: 'json' } is available.`,
        {
          code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename,
          line: start?.line, column: start ? start.column + 1 : undefined,
        },
      )
    }
    result[key] = value
  }
  return result
}

/** Serialize a parsed JSON value without turning an own "__proto__" key into a
 * prototype assignment. Computed keys keep every property an own data property. */
function jsonLiteral(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0'
    // JSON.parse turns an overflowing literal such as 1e400 into Infinity.
    if (value === Infinity) return '(1/0)'
    if (value === -Infinity) return '(-1/0)'
    if (Number.isNaN(value)) return '(0/0)'
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(jsonLiteral).join(', ')}]`
  const entries = Object.keys(value as object).map(key =>
    `[${JSON.stringify(key)}]: ${jsonLiteral((value as Record<string, unknown>)[key])}`)
  return entries.length ? `{ ${entries.join(', ')} }` : '{}'
}

/**
 * Best-effort offset of the first JSON syntax error. V8's JSON.parse message
 * includes a position only for some failures and the wording changes between
 * Node versions, so the diagnostic must not depend on it.
 */
function jsonErrorOffset(text: string): number | undefined {
  let index = 0
  const fail = (): never => { throw index }
  const skip = () => {
    while (index < text.length && ' \t\n\r'.includes(text[index])) index += 1
  }
  const literal = (word: string) => {
    if (text.slice(index, index + word.length) !== word) fail()
    index += word.length
  }
  const string = () => {
    if (text[index] !== '"') fail()
    index += 1
    while (index < text.length) {
      const code = text.charCodeAt(index++)
      if (code === 0x22) return
      if (code === 0x5c) {
        const escape = text[index++]
        if (escape === 'u') {
          for (let digit = 0; digit < 4; digit += 1) {
            if (!/^[0-9a-fA-F]$/.test(text[index++] ?? '')) fail()
          }
        } else if (!escape || !'"\\/bfnrt'.includes(escape)) fail()
      } else if (code < 0x20) fail()
    }
    fail()
  }
  const number = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index))
    if (!match) fail()
    index += match[0].length
  }
  const value = (): void => {
    skip()
    const char = text[index]
    if (char === '{') {
      index += 1; skip()
      if (text[index] === '}') { index += 1; return }
      while (true) {
        skip(); string(); skip()
        if (text[index] !== ':') fail()
        index += 1; value(); skip()
        if (text[index] === '}') { index += 1; return }
        if (text[index] !== ',') fail()
        index += 1
      }
    } else if (char === '[') {
      index += 1; skip()
      if (text[index] === ']') { index += 1; return }
      while (true) {
        value(); skip()
        if (text[index] === ']') { index += 1; return }
        if (text[index] !== ',') fail()
        index += 1
      }
    } else if (char === '"') {
      string()
    } else if (char === 't') {
      literal('true')
    } else if (char === 'f') {
      literal('false')
    } else if (char === 'n') {
      literal('null')
    } else {
      number()
    }
  }
  try {
    value(); skip()
    if (index !== text.length) fail()
    return undefined
  } catch (offset) {
    return typeof offset === 'number' ? offset : 0
  }
}

/** A JSON module has one default export: the parsed value. */
function jsonModuleSource(realPath: string): string {
  const text = fs.readFileSync(realPath, 'utf-8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const reported = Number(/position (\d+)/.exec(message)?.[1])
    const offset = Number.isInteger(reported) ? reported : jsonErrorOffset(text) ?? 0
    const before = text.slice(0, offset).split('\n')
    const line = before.length
    const column = before[before.length - 1].length + 1
    throw new CompileError(`Invalid JSON module '${realPath}': ${message}`, {
      code: 'BUNDLE_ERROR', stage: 'bundle', filename: realPath, line, column,
    })
  }
  return `export default ${jsonLiteral(value)}\n`
}

function dependencyId(specifier: string, moduleId: string, modules: Map<string, ModuleInfo>, entryDir: string): string {
  const resolved = modules.get(moduleId)!.imports!.get(specifier)!
  if (!resolved.filename) throw new Error(`Module '${specifier}' from '${moduleId}' is external`)
  return path.relative(entryDir, resolved.filename)
}

/** Resolve names and binding identities independently of module evaluation. */
function collectModuleExports(
  modules: Map<string, ModuleInfo>,
  sortedIds: string[],
  externals: Set<string>,
  entryDir: string,
  /** When provided, host star re-exports are collected for native linking. */
  hostStars?: Array<{ source: string; attributes?: ImportAttributes }>
): Map<string, ModuleExports> {
  const records = new Map<string, { explicit: ModuleExports; imports: ModuleExports; stars: string[] }>()
  const attributesById = new Map<string, Map<string, ImportAttributes | undefined>>()
  const attributesOf = (id: string, source: string) => attributesById.get(id)?.get(source)
  const internal = (id: string, source: string) => Boolean(modules.get(id)!.imports!.get(source)?.filename)
  const from = (id: string, source: string, local: string, namespace = false): ExportBinding => {
    const external = modules.get(id)!.imports!.get(source)!.external
    return {
      source, local, namespace,
      identity: `${external ?? dependencyId(source, id, modules, entryDir)}:${namespace ? '*' : local}`,
      host: external
        ? { source: external, imported: local, namespace, attributes: attributesOf(id, source) }
        : undefined,
    }
  }
  for (const id of modules.keys()) {
    const module = modules.get(id)!
    if (!module.source) continue
    const ast = parseModule(module.source)
    const attributes = new Map<string, ImportAttributes | undefined>()
    for (const node of ast.program.body) {
      if (!(types.isImportDeclaration(node) || types.isExportAllDeclaration(node)
        || types.isExportNamedDeclaration(node) && node.source)) continue
      const specifier = node.source!.value
      if (!attributes.has(specifier)) attributes.set(specifier, readImportAttributes(node, module.absPath))
    }
    attributesById.set(id, attributes)
  }
  for (const [id, module] of modules) {
    const ast = parseModule(module.source)
    const explicit: ModuleExports = new Map()
    const imports: ModuleExports = new Map()
    const stars: string[] = []
    for (const node of ast.program.body) {
      if (!types.isImportDeclaration(node)) continue
      for (const spec of node.specifiers) {
        const namespace = types.isImportNamespaceSpecifier(spec)
        const name = types.isImportSpecifier(spec) ? exportName(spec.imported) : 'default'
        imports.set(spec.local.name, from(id, node.source.value, name, namespace))
      }
    }
    for (const node of ast.program.body) {
      if (types.isExportAllDeclaration(node)) {
        if (!internal(id, node.source.value) && hostStars) {
          // The host links `export * from` itself, including ambiguity and
          // shadowing by this module's explicit exports.
          if (!hostStars.some(star => star.source === node.source.value)) {
            hostStars.push({ source: node.source.value, attributes: readImportAttributes(node, module.absPath) })
          }
          continue
        }
        if (!internal(id, node.source.value)) {
          throw new Error(`Star re-exports from host external module '${node.source.value}' cannot be statically linked. Bundle an ESM dependency instead; CommonJS, builtin and explicitly external star exports are not supported`)
        }
        stars.push(node.source.value)
      } else if (types.isExportDefaultDeclaration(node)) {
        const decl = node.declaration
        const local = (types.isFunctionDeclaration(decl) || types.isClassDeclaration(decl)) && decl.id
          ? decl.id.name : '*default*'
        explicit.set('default', { local, identity: `${id}:${local}` })
      } else if (types.isExportNamedDeclaration(node)) {
        if (node.declaration) {
          for (const name of Object.keys(types.getOuterBindingIdentifiers(node.declaration))) {
            explicit.set(name, { local: name, identity: `${id}:${name}` })
          }
        }
        for (const spec of node.specifiers) {
          const name = exportName(spec.exported)
          if (types.isExportNamespaceSpecifier(spec)) {
            explicit.set(name, from(id, node.source!.value, '*', true))
          } else if (types.isExportSpecifier(spec)) {
            const local = exportName(spec.local)
            explicit.set(name, node.source ? from(id, node.source.value, local)
              : imports.get(local) ?? { local, identity: `${id}:${local}` })
          }
        }
      }
    }
    records.set(id, { explicit, imports, stars })
  }

  // Mirrors GetExportedNames/ResolveExport: visiting the same module/name pair
  // breaks a cyclic search, while distinct star bindings remain ambiguous.
  const namesOf = (id: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(id)) return new Set()
    seen.add(id)
    const record = records.get(id)!
    const names = new Set(record.explicit.keys())
    for (const source of record.stars) {
      for (const name of namesOf(dependencyId(source, id, modules, entryDir), seen)) {
        if (name !== 'default') names.add(name)
      }
    }
    return names
  }
  const ambiguous = Symbol('ambiguous export')
  type Resolution = ExportBinding | typeof ambiguous | null
  const resolve = (id: string, name: string, seen = new Set<string>()): Resolution => {
    const key = JSON.stringify([id, name])
    if (seen.has(key)) return null
    seen.add(key)
    const record = records.get(id)!
    const direct = record.explicit.get(name)
    if (direct) {
      if (!direct.source || direct.namespace || !internal(id, direct.source)) return direct
      const original = resolve(dependencyId(direct.source, id, modules, entryDir), direct.local, seen)
      return original && original !== ambiguous ? { ...direct, identity: original.identity, host: original.host } : original
    }
    if (name === 'default') return null
    let found: ExportBinding | null = null
    for (const source of record.stars) {
      const original = resolve(dependencyId(source, id, modules, entryDir), name, seen)
      if (original === ambiguous) return ambiguous
      if (!original) continue
      if (found && found.identity !== original.identity) return ambiguous
      found = { source, local: name, identity: original.identity, host: original.host }
    }
    return found
  }
  const all = new Map<string, ModuleExports>()
  for (const id of sortedIds) {
    const resolved: ModuleExports = new Map()
    for (const name of namesOf(id)) {
      const binding = resolve(id, name)
      if (binding && binding !== ambiguous) resolved.set(name, binding)
    }
    for (const binding of [...records.get(id)!.imports.values(), ...records.get(id)!.explicit.values()]) {
      if (!binding.source || binding.namespace || !internal(id, binding.source)) continue
      const original = resolve(dependencyId(binding.source, id, modules, entryDir), binding.local)
      if (!original || original === ambiguous) {
        throw new Error(`Module '${binding.source}' has no unambiguous export named '${binding.local}' (imported by '${id}')`)
      }
    }
    all.set(id, resolved)
  }
  return all
}

/**
 * Keep local bindings in place and expose them through getters. Import reads are
 * rewritten at their binding's reference paths, so shadowed names remain local.
 * A write notification updates the native ESM wrapper after an exported binding
 * changes, including changes made by an asynchronous or escaped closure.
 */
function transformModule(
  source: string,
  moduleId: string,
  entryId: string,
  externals: Set<string>,
  entryDir: string,
  exports: ModuleExports,
  notifyIdentifier: string,
  registryIdentifier: string,
  exportsIdentifier: string,
  instantiateBeforeEvaluation = false,
  modules: Map<string, ModuleInfo>,
  hostImports: Map<string, { index: number; names: Set<string>; attributes?: ImportAttributes }>,
  /** Original file name for a source map of the rewritten module, if wanted. */
  sourceFileName?: string,
  /** Read `import.meta` from the host module through the private bridge. */
  importMeta = false,
  prepareImports?: (ast: types.File) => void,
): { code: string; exportNames: string[]; map?: MappedCode['map'] } {
  const ast = parseModule(source)
  prepareImports?.(ast)
  // Attributes belong to the source edge, not to the local binding: collect
  // them before import declarations are removed. The same specifier may be
  // re-exported through several declarations; the validator keeps them equal.
  const sourceAttributes = new Map<string, ImportAttributes | undefined>()
  for (const node of ast.program.body) {
    if (!(types.isImportDeclaration(node) || types.isExportAllDeclaration(node)
      || types.isExportNamedDeclaration(node) && node.source)) continue
    const attributes = readImportAttributes(node, sourceFileName ?? moduleId)
    const specifier = node.source!.value
    if (!sourceAttributes.has(specifier)) sourceAttributes.set(specifier, attributes)
    const external = modules.get(moduleId)?.imports?.get(specifier)?.external
    if (external && !sourceAttributes.has(external)) sourceAttributes.set(external, attributes)
  }
  let program: import('@babel/traverse').NodePath<types.Program>
  traverse(ast, { Program(p) { program = p; p.stop() } })

  const prelude: types.Statement[] = []
  const namespaceFor = (specifier: string, name?: string): types.Expression => {
    const resolved = modules.get(moduleId)!.imports!.get(specifier)!
    if (resolved.filename) {
      return types.memberExpression(types.identifier(registryIdentifier), types.stringLiteral(dependencyId(specifier, moduleId, modules, entryDir)), true)
    }
    const url = resolved.external!
    if (!hostImports.has(url)) hostImports.set(url, {
      index: hostImports.size, names: new Set(), attributes: sourceAttributes.get(url),
    })
    else if (!hostImports.get(url)!.attributes) hostImports.get(url)!.attributes = sourceAttributes.get(url)
    if (name !== undefined) hostImports.get(url)!.names.add(name)
    return types.memberExpression(
      types.memberExpression(types.identifier(notifyIdentifier), types.identifier('imports')),
      types.numericLiteral(hostImports.get(url)!.index), true,
    )
  }
  const immutableImportTarget = (access: types.Expression, name: string) => types.memberExpression(types.objectExpression([
    types.objectMethod('get', types.identifier('value'), [], types.blockStatement([types.returnStatement(types.cloneNode(access, true))])),
    types.objectMethod('set', types.identifier('value'), [types.identifier('_')], types.blockStatement([types.throwStatement(types.newExpression(
      types.memberExpression(types.identifier(notifyIdentifier), types.identifier('TypeError')),
      [types.stringLiteral(`Assignment to imported binding '${name}'`)]))])),
  ]), types.identifier('value'))
  const property = (object: types.Expression, name: string) =>
    types.memberExpression(object, types.stringLiteral(name), true)

  // Instrument local writes before removing the import/export declarations.
  const publishedBindings = new Set([...exports.values()]
    .filter(binding => !binding.source && binding.local !== '*default*')
    .map(binding => program!.scope.getBinding(binding.local)))
  const notify = (expression: types.Expression): types.CallExpression =>
    types.callExpression(types.identifier(notifyIdentifier), [expression])
  const changesExport = (node: types.Node, scope: import('@babel/traverse').Scope): boolean =>
    Object.keys(types.getBindingIdentifiers(node)).some(name => {
      const binding = scope.getBinding(name)
      return binding !== undefined && publishedBindings.has(binding)
    })
  // A notification after the entire pattern would miss writes observed by the
  // next default initializer/getter, or completed before a later target throws.
  // Setter references publish each individual binding write at its actual step.
  const publishedTarget = (node: types.Node, scope: import('@babel/traverse').Scope): types.Node => {
    if (types.isIdentifier(node) && changesExport(node, scope)) {
      const value = program!.scope.generateUidIdentifier('assigned')
      return types.memberExpression(types.objectExpression([
        types.objectMethod('set', types.identifier('value'), [value], types.blockStatement([
          types.expressionStatement(notify(types.assignmentExpression('=', types.cloneNode(node), types.cloneNode(value)))),
        ])),
      ]), types.identifier('value'))
    }
    if (types.isArrayPattern(node)) {
      node.elements = node.elements.map(item => item ? publishedTarget(item, scope) as typeof item : null)
    } else if (types.isObjectPattern(node)) {
      for (const property of node.properties) {
        if (types.isRestElement(property)) property.argument = publishedTarget(property.argument, scope) as typeof property.argument
        else {
          property.value = publishedTarget(property.value, scope) as typeof property.value
          property.shorthand = false
        }
      }
    } else if (types.isAssignmentPattern(node)) {
      node.left = publishedTarget(node.left, scope) as typeof node.left
    } else if (types.isRestElement(node)) {
      node.argument = publishedTarget(node.argument, scope) as typeof node.argument
    }
    return node
  }
  traverse(ast, {
    AssignmentExpression: {
      exit(p) {
        if (changesExport(p.node.left, p.scope)) {
          if (types.isPattern(p.node.left)) {
            p.node.left = publishedTarget(p.node.left, p.scope) as typeof p.node.left
          } else {
            p.replaceWith(notify(p.node))
          }
          p.skip()
        }
      },
    },
    UpdateExpression: {
      exit(p) {
        if (changesExport(p.node.argument, p.scope)) { p.replaceWith(notify(p.node)); p.skip() }
      },
    },
    'ForInStatement|ForOfStatement'(p) {
      const node = p.node as types.ForInStatement | types.ForOfStatement
      if (changesExport(node.left, p.scope)) {
        const target = types.isVariableDeclaration(node.left) ? node.left.declarations[0].id : node.left
        if (types.isPattern(target)) {
          if (types.isVariableDeclaration(node.left)) {
            // Only function-scoped var declarations can refer to an exported
            // binding here. Retain their hoisting before replacing the target.
            const declarationScope = p.scope.getFunctionParent() ?? p.scope.getProgramParent()
            for (const name of Object.keys(types.getBindingIdentifiers(target))) {
              declarationScope.push({ id: types.identifier(name), kind: 'var' })
            }
          }
          node.left = publishedTarget(target, p.scope) as typeof node.left
          return
        }
        const body = types.isBlockStatement(node.body) ? node.body : types.blockStatement([node.body])
        body.body.unshift(types.expressionStatement(notify(types.unaryExpression('void', types.numericLiteral(0)))))
        node.body = body
      }
    },
  })

  const inModuleContext = (p: import('@babel/traverse').NodePath): boolean => {
    let child = p
    for (let parent = p.parentPath; parent; child = parent, parent = parent.parentPath) {
      if (parent.isStaticBlock()) return false
      if ((parent.isClassProperty() || parent.isClassPrivateProperty()) && child.key === 'value') return false
      if (parent.isFunction() && !parent.isArrowFunctionExpression() && child.key !== 'key') return false
    }
    return true
  }
  traverse(ast, {
    ThisExpression(p) {
      // Modules have an undefined top-level receiver, including arrows. A
      // strict script alone is insufficient because its top-level this is the
      // global object. Method keys are evaluated outside the method body;
      // class field initializers/static blocks establish their own receiver.
      if (inModuleContext(p)) p.replaceWith(types.unaryExpression('void', types.numericLiteral(0)))
    },
    ReferencedIdentifier(p) {
      // Module factories must not leak their own arguments object into source
      // that is lexically at module scope. Ordinary functions keep arguments.
      if (p.node.name !== 'arguments' || p.scope.getBinding('arguments') || !inModuleContext(p)) return
      const allowMissing = p.parentPath.isUnaryExpression({ operator: 'typeof' })
      p.replaceWith(types.callExpression(
        types.memberExpression(types.identifier(notifyIdentifier), types.identifier('getGlobal')),
        [types.stringLiteral('arguments'), types.booleanLiteral(allowMissing)],
      ))
    },
    ImportDeclaration(p) {
      const specifier = p.node.source.value
      const namespace = namespaceFor(specifier)
      for (const spec of p.node.specifiers) {
        const binding = p.scope.getBinding(spec.local.name)!
        let access: types.Expression
        if (types.isImportNamespaceSpecifier(spec)) {
          access = namespace
        } else if (types.isImportDefaultSpecifier(spec)) {
          access = property(namespaceFor(specifier, 'default'), 'default')
        } else {
          access = property(namespaceFor(specifier, exportName(spec.imported)), exportName(spec.imported))
        }
        // Import bindings are immutable but writing one is not an early error:
        // each write target becomes an accessor that reads the live binding
        // and throws TypeError when the write executes.
        for (const violation of binding.constantViolations) {
          const target = (violation.isUpdateExpression() ? violation.get('argument')
            : violation.isAssignmentExpression() || violation.isForXStatement() ? violation.get('left') : null) as NodePath | null
          if (!target) throw new Error(`Cannot assign to imported binding '${spec.local.name}' in '${moduleId}'`)
          // Only assignment targets are rewritten, never property keys; a
          // shorthand `{ x }` pattern keeps its key and loses the shorthand.
          const writes = (target.getOuterBindingIdentifierPaths()[spec.local.name] ?? []) as NodePath<types.Identifier>[]
          for (const write of [].concat(writes) as NodePath<types.Identifier>[]) {
            const replacement = immutableImportTarget(access, spec.local.name)
            if (write.parentPath.isObjectProperty() && write.key === 'value') {
              write.parentPath.node.shorthand = false
              write.parentPath.node.key = types.identifier(spec.local.name)
              write.parentPath.node.value = replacement
            } else if (write.parentPath.isAssignmentPattern() && write.parentPath.parentPath.isObjectProperty({ shorthand: true })) {
              write.parentPath.parentPath.node.shorthand = false
              write.replaceWith(replacement)
            } else {
              write.replaceWith(replacement)
            }
          }
        }
        for (const reference of binding.referencePaths) {
          if (reference.parentPath.isExportSpecifier()) continue
          let replacement = types.cloneNode(access, true)
          if ((reference.parentPath.isCallExpression() || reference.parentPath.isOptionalCallExpression() || reference.parentPath.isTaggedTemplateExpression())
            && (reference.key === 'callee' || reference.key === 'tag')) {
            replacement = types.sequenceExpression([types.numericLiteral(0), replacement])
          }
          reference.replaceWith(replacement)
        }
      }
      p.remove()
    },
    ExportDefaultDeclaration(p) {
      const declaration = p.node.declaration
      // Anonymous default exports are named "default" (NamedEvaluation). A
      // property key performs that naming once the generated code is reparsed.
      const namedDefault = (value: types.Expression) => types.memberExpression(
        types.objectExpression([types.objectProperty(types.identifier('default'), value)]), types.identifier('default'))
      if (types.isFunctionDeclaration(declaration) && !declaration.id) {
        // Keep hoisting: name the generated declaration when the module starts.
        declaration.id = program!.scope.generateUidIdentifier('default')
        exports.get('default')!.local = declaration.id.name
        p.replaceWith(declaration)
        // The prelude runs at instantiation, before cyclic importers can
        // observe the hoisted function.
        prelude.push(types.expressionStatement(types.callExpression(
          types.memberExpression(types.memberExpression(types.identifier(notifyIdentifier), types.identifier('Object')), types.identifier('defineProperty')),
          [types.identifier(declaration.id.name), types.stringLiteral('name'), types.objectExpression([
            types.objectProperty(types.identifier('value'), types.stringLiteral('default')),
            types.objectProperty(types.identifier('configurable'), types.booleanLiteral(true)),
          ])])))
      } else if (types.isFunctionDeclaration(declaration) || types.isClassDeclaration(declaration) && declaration.id) {
        exports.get('default')!.local = declaration.id!.name
        p.replaceWith(declaration)
      } else {
        const temp = program!.scope.generateUidIdentifier('default')
        exports.get('default')!.local = temp.name
        const value = types.isClassDeclaration(declaration)
          ? types.classExpression(null, declaration.superClass, declaration.body, declaration.decorators)
          : declaration as types.Expression
        const anonymous = types.isClassExpression(value) || types.isArrowFunctionExpression(value) || types.isFunctionExpression(value)
        p.replaceWith(types.variableDeclaration(types.isClassDeclaration(declaration) ? 'let' : 'const',
          [types.variableDeclarator(temp, anonymous && !(value as { id?: unknown }).id ? namedDefault(value) : value)]))
      }
    },
    ExportNamedDeclaration(p) {
      if (p.node.declaration) p.replaceWith(p.node.declaration)
      else p.remove()
    },
    ExportAllDeclaration(p) { p.remove() },
    MetaProperty(p) {
      if (!importMeta || p.node.meta.name !== 'import') return
      p.replaceWith(types.memberExpression(types.identifier(notifyIdentifier), types.identifier('meta')))
    },
  })

  const getters: types.Statement[] = []
  for (const [name, binding] of exports) {
    const value = binding.source
      ? binding.namespace ? namespaceFor(binding.source) : property(namespaceFor(binding.source, binding.local), binding.local)
      : types.identifier(binding.local)
    getters.push(types.expressionStatement(types.callExpression(
      types.memberExpression(types.memberExpression(types.identifier(notifyIdentifier), types.identifier('Object')), types.identifier('defineProperty')),
      [types.identifier(exportsIdentifier), types.stringLiteral(name), types.objectExpression([
        types.objectProperty(types.identifier('enumerable'), types.booleanLiteral(true)),
        types.objectProperty(types.identifier('get'), types.functionExpression(null, [], types.blockStatement([types.returnStatement(value)]))),
      ])]
    )))
  }
  if (instantiateBeforeEvaluation) {
    // A suspended generator retains each module's lexical environment. Getter
    // installation and hoisted functions are available during instantiation;
    // let/const/class declarations remain in their temporal dead zones until
    // evaluation resumes after every dependency namespace has been linked.
    ast.program.body.unshift(...prelude, ...getters, types.expressionStatement(types.yieldExpression(types.identifier(exportsIdentifier))))
  } else {
    ast.program.body.unshift(...prelude, ...getters)
  }
  return { ...generate(ast, source, sourceFileName), exportNames: [...exports.keys()] }
}

// ────────────────────────────────────────────────
// CJS dependency graph building
// ────────────────────────────────────────────────

function collectCJSModules(
  entryPath: string,
  externals: Set<string>,
  inputs: Set<string>,
  target?: import('./target').ResolvedTarget,
): Map<string, ModuleInfo> {
  const modules = new Map<string, ModuleInfo>()
  const visited = new Set<string>()

  function visit(absPath: string) {
    const realPath = fs.realpathSync(absPath)
    if (visited.has(realPath)) return
    visited.add(realPath)
    recordInput(inputs, realPath)

    const source = fs.readFileSync(realPath, 'utf-8')
    const entryDir = path.dirname(realPath)
    const id = path.relative(path.dirname(entryPath), realPath)

    const ast = parseBundleInput(source, 'script', realPath, target)
    const deps: string[] = []

    traverse(ast, {
      CallExpression(p) {
        if (
          types.isIdentifier(p.node.callee, { name: 'require' }) &&
          p.node.arguments.length === 1 &&
          types.isStringLiteral(p.node.arguments[0])
        ) {
          const spec = p.node.arguments[0].value
          if (!isRelative(spec) || externals.has(spec)) return
          const resolved = resolveModulePath(spec, entryDir)
          if (!resolved) {
            throw new Error(`Cannot resolve module '${spec}' from '${realPath}'`)
          }
          const depId = path.relative(path.dirname(entryPath), resolved)
          deps.push(depId)
          visit(resolved)
        }
      },
    })

    modules.set(id, { id, absPath: realPath, source, deps, licenses: collectLicenses(ast) })
  }

  visit(entryPath)
  return modules
}

// ────────────────────────────────────────────────
// Transform a single CJS module's AST
// ────────────────────────────────────────────────

/**
 * Transform a CJS module's source:
 *  - require('./helper')              → __m['helper']
 *  - const x = require('./helper')    → var x = __m['helper']
 *  - const { a, b } = require('./x')  → var a = __m['x'].a; var b = __m['x'].b
 *  - require('lodash')                → require('lodash') (preserved)
 *  - module.exports = expr            → __exports['default'] = expr
 *  - module.exports = { a, b }        → __exports.a = a; __exports.b = b
 *  - module.exports.xxx = expr        → __exports.xxx = expr
 *  - exports.xxx = expr               → __exports.xxx = expr
 */
function transformCJSModule(
  source: string,
  moduleId: string,
  entryId: string,
  externals: Set<string>,
  entryDir: string,
  sourceFileName?: string,
  prepareImports?: (ast: types.File) => void,
): { code: string; exportNames: string[]; map?: MappedCode['map'] } {
  const ast = parser.parse(source, {
    sourceType: 'script',
    plugins: [
      'classProperties',
      'classPrivateProperties',
      'classPrivateMethods',
      'optionalChaining',
      'nullishCoalescingOperator',
    ],
  })

  prepareImports?.(ast)
  const exportNames: string[] = []
  const moduleDir = path.dirname(path.resolve(entryDir, moduleId))

  traverse(ast, {
    CallExpression(p) {
      // Only handle require('string')
      if (
        !types.isIdentifier(p.node.callee, { name: 'require' }) ||
        p.node.arguments.length !== 1 ||
        !types.isStringLiteral(p.node.arguments[0])
      ) {
        return
      }

      const spec = p.node.arguments[0].value

      if (!isRelative(spec) || externals.has(spec)) {
        // External require — keep as-is
        return
      }

      // Relative require → __m['depId']
      const resolved = resolveModulePath(spec, moduleDir)
      const depId = path.relative(entryDir, resolved!)
      const depAccess = types.memberExpression(
        types.identifier('__m'),
        types.stringLiteral(depId),
        true
      )

      const parentNode = p.parent

      // Check for destructuring: const { a, b } = require('./x')
      if (
        types.isVariableDeclarator(parentNode) &&
        types.isObjectPattern(parentNode.id)
      ) {
        const replacements: types.Statement[] = []
        for (const prop of parentNode.id.properties) {
          if (types.isObjectProperty(prop) && types.isIdentifier(prop.value)) {
            const key = types.isIdentifier(prop.key) ? prop.key.name : (prop.key as types.StringLiteral).value
            replacements.push(
              types.variableDeclaration('var', [
                types.variableDeclarator(
                  types.identifier(prop.value.name),
                  types.memberExpression(
                    types.memberExpression(types.identifier('__m'), types.stringLiteral(depId), true),
                    types.identifier(key)
                  )
                ),
              ])
            )
          } else if (types.isRestElement(prop) && types.isIdentifier(prop.argument)) {
            replacements.push(
              types.variableDeclaration('var', [
                types.variableDeclarator(prop.argument, depAccess),
              ])
            )
          }
        }
        // Replace the entire VariableDeclaration (parent of VariableDeclarator)
        const declPath = p.parentPath?.parentPath
        if (declPath && types.isVariableDeclaration(declPath.node)) {
          declPath.replaceWithMultiple(replacements)
        }
        return
      }

      // Simple: const x = require('./y') or bare require('./y')
      p.replaceWith(depAccess)
    },

    AssignmentExpression(p) {
      const left = p.node.left

      // module.exports = expr
      if (
        types.isMemberExpression(left) &&
        !left.computed &&
        types.isIdentifier(left.object, { name: 'module' }) &&
        types.isIdentifier(left.property, { name: 'exports' })
      ) {
        const right = p.node.right

        // module.exports = { a, b, c } — expand object literal
        if (types.isObjectExpression(right)) {
          const replacements: types.Statement[] = []
          for (const prop of right.properties) {
            if (types.isObjectProperty(prop)) {
              const key = types.isIdentifier(prop.key)
                ? prop.key.name
                : types.isStringLiteral(prop.key)
                  ? prop.key.value
                  : null
              if (key) {
                exportNames.push(key)
                replacements.push(
                  types.expressionStatement(
                    types.assignmentExpression(
                      '=',
                      types.memberExpression(types.identifier('__exports'), types.identifier(key)),
                      prop.value as types.Expression
                    )
                  )
                )
              }
            }
          }
          if (replacements.length > 0) {
            // If this is an ExpressionStatement, replace it
            if (p.parentPath && types.isExpressionStatement(p.parentPath.node)) {
              p.parentPath.replaceWithMultiple(replacements)
            } else {
              // Fallback: replace the assignment itself with a sequence
              const assigns = replacements.map((r) => (r as types.ExpressionStatement).expression)
              p.replaceWith(types.sequenceExpression(assigns))
            }
            return
          }
        }

        // module.exports = expr (non-object-literal)
        exportNames.push('default')
        p.node.left = types.memberExpression(
          types.identifier('__exports'),
          types.stringLiteral('default'),
          true
        )
        return
      }

      // module.exports.xxx = expr
      if (
        types.isMemberExpression(left) &&
        types.isMemberExpression(left.object) &&
        !left.object.computed &&
        types.isIdentifier(left.object.object, { name: 'module' }) &&
        types.isIdentifier(left.object.property, { name: 'exports' })
      ) {
        const propName = left.computed
          ? null
          : types.isIdentifier(left.property)
            ? left.property.name
            : types.isStringLiteral(left.property)
              ? left.property.value
              : null
        if (propName) exportNames.push(propName)
        // Replace module.exports.xxx with __exports.xxx
        p.node.left = types.memberExpression(
          types.identifier('__exports'),
          left.property,
          left.computed
        )
        return
      }

      // exports.xxx = expr
      if (
        types.isMemberExpression(left) &&
        types.isIdentifier(left.object, { name: 'exports' })
      ) {
        const propName = left.computed
          ? null
          : types.isIdentifier(left.property)
            ? left.property.name
            : types.isStringLiteral(left.property)
              ? left.property.value
              : null
        if (propName) exportNames.push(propName)
        // Replace exports.xxx with __exports.xxx
        p.node.left = types.memberExpression(
          types.identifier('__exports'),
          left.property,
          left.computed
        )
      }
    },
  })

  // Deduplicate export names
  const uniqueExports = [...new Set(exportNames)]

  return { ...generate(ast, source, sourceFileName), exportNames: uniqueExports }
}

// ────────────────────────────────────────────────
// Main bundle function
// ────────────────────────────────────────────────

export interface BundleResult {
  dynamicImports: string[]
  relativeImportMarker?: string
  /** The entry graph suspends at top-level await. */
  asyncModule?: boolean
  /** The bundled entry reads `import.meta`; served by the output module. */
  importMeta?: boolean
  /** The bundled source code (single string, no import/export) */
  code: string
  /** Export names from the entry module (for ESM output wrapping) */
  entryExports: string[]
  /** Private runtime hook used to refresh native ESM bindings. */
  notifyIdentifier?: string
  /** Native namespaces required by CommonJS, builtin and explicit externals. */
  hostImports?: ProgramArtifact['hostImports']
  hostExports?: ProgramArtifact['hostExports']
  /** Generated name of the entry namespace returned by the VM. */
  exportsIdentifier?: string
  /** Absolute paths of every file and package manifest the bundle read. */
  inputs: string[]
  /** Tagged license comments from the inlined modules. */
  licenses: string[]
  /** Map from `code` back to the module files, when requested. */
  map?: ReturnType<MappedConcat['toMap']>
}

/**
 * Bundle modules starting from entryPath into a single source string.
 * Returns the merged code with all import/export statements resolved.
 */
export function bundle(entryPath: string, options: BundleOptions = {}): BundleResult {
  const absEntry = fs.realpathSync(path.resolve(entryPath))
  const entryDir = options.basePath ? path.resolve(options.basePath) : path.dirname(absEntry)
  const externals = new Set(options.external || [])
  const isCJS = options.sourceType === 'script'

  // Build dependency graph (ESM or CJS)
  const inputSet = new Set<string>()
  const modules = isCJS
    ? collectCJSModules(absEntry, externals, inputSet, options.target)
    : collectModules(absEntry, externals, entryDir, inputSet, options.preserveExternals, options.target)

  const entryId = path.relative(entryDir, absEntry)
  const { sorted: sortedIds, cyclic } = topoSort(modules, entryId, !isCJS)

  // A module importing an async module is itself evaluated asynchronously
  // (ECMA-262 InnerModuleEvaluation).
  const asyncModules = new Set<string>()
  if (!isCJS) {
    for (const [id, mod] of modules) if (mod.asyncModule) asyncModules.add(id)
    for (let grew = true; grew;) {
      grew = false
      for (const [id, mod] of modules) {
        if (asyncModules.has(id)) continue
        if (mod.deps.some(dep => asyncModules.has(dep))) {
          asyncModules.add(id)
          grew = true
        }
      }
    }
    if (cyclic && asyncModules.size) {
      const owner = [...modules.values()].find(mod => mod.asyncPosition)
      throw new CompileError(
        'Top-level await in a cyclic bundled graph cannot preserve native async evaluation order; compile the graph per module instead.',
        {
          code: 'UNSUPPORTED_FEATURE', stage: 'bundle',
          filename: owner?.absPath, line: owner?.asyncPosition?.line, column: owner?.asyncPosition?.column,
        },
      )
    }
  }

  // The output file is one module: only the entry can honestly expose that
  // identity. A dependency's import.meta must not silently become the entry's.
  let importMeta = false
  if (!isCJS) {
    for (const [id, mod] of modules) {
      if (!mod.importMeta) continue
      if (id !== entryId) {
        throw new CompileError(
          `import.meta in inlined module '${mod.absPath}' cannot keep that module's own URL after bundling; compile the graph per module instead.`,
          {
            code: 'UNSUPPORTED_FEATURE', stage: 'bundle', filename: mod.absPath,
            line: mod.importMeta.line, column: mod.importMeta.column,
          },
        )
      }
      importMeta = true
    }
  }

  const nativeOrder = isCJS ? [] : nativeDependencyOrder(modules, entryId, entryDir)
  const moduleExports = isCJS ? undefined : collectModuleExports(modules, sortedIds, externals, entryDir)
  const usedNames = new Set<string>()
  for (const mod of modules.values()) {
    const ast = isCJS ? parser.parse(mod.source, { sourceType: 'script' }) : parseModule(mod.source)
    traverse(ast, { Identifier(p) { usedNames.add(p.node.name) }, noScope: true })
  }
  const uniqueName = (preferred: string) => {
    let name = preferred
    while (usedNames.has(name)) name += '_'
    usedNames.add(name)
    return name
  }
  const notifyIdentifier = uniqueName('__scriptvmNotifyExports')
  const registryIdentifier = isCJS ? '__m' : uniqueName('__m')
  const exportsIdentifier = isCJS ? '__exports' : uniqueName('__exports')
  const relativeImportMarker = uniqueName('__scriptvmRelativeImport')
  const dynamicImports = new Set<string>()
  const hostImports = new Map<string, { index: number; names: Set<string>; attributes?: ImportAttributes }>(
    nativeOrder.map((url, index) => [url, { index, names: new Set<string>() }]),
  )
  const transform = (source: string, id: string, entry: string, external: Set<string>, dir: string, file: string) => {
    const sourceFileName = options.sourceMap ? file : undefined
    const prepare = (ast: types.File) => rebaseDynamicImports(
      ast, file, options.outputDir ?? path.dirname(absEntry), relativeImportMarker, dynamicImports,
      inputSet, options.preserveExternals ? externals : undefined)
    return isCJS ? transformCJSModule(source, id, entry, external, dir, sourceFileName, prepare)
      : transformModule(source, id, entry, external, dir, moduleExports!.get(id)!, notifyIdentifier, registryIdentifier, exportsIdentifier, cyclic, modules, hostImports, sourceFileName, id === entryId && importMeta, prepare)
  }
  const notifyMetadata = () => isCJS ? { inputs: [...inputSet] } : {
    inputs: [...inputSet],
    notifyIdentifier,
    exportsIdentifier,
    hostImports: [...hostImports].map(([source, item]) => ({ source, names: [...item.names], attributes: item.attributes })),
    hostExports: [...moduleExports!.get(entryId)!].flatMap(([exported, binding]) => binding.host ? [{ exported, ...binding.host }] : []),
  }

  // VM property stores use Reflect.set. The bridge's module namespace proxy
  // enforces the ESM read-only contract even when a namespace escapes.
  // Host intrinsics come from the private bridge, avoiding user bindings while
  // preserving observable names of user function and class declarations.
  const hostObject = `${notifyIdentifier}.Object`
  const namespaceInit = isCJS ? '{}' : `${hostObject}.create(null)`
  const namespaceResult = isCJS ? exportsIdentifier : `${notifyIdentifier}.namespace(${exportsIdentifier})`

  // Module bodies start on their own lines so their maps compose by line.
  const out = new MappedConcat()
  const line = (text: string) => out.add(`${text}\n`)
  const body = (piece: MappedCode) => { out.addMapped(piece); out.add('\n') }
  const result = (entryExports: string[]): BundleResult => ({
    code: out.toString(), entryExports, ...notifyMetadata(),
    dynamicImports: [...dynamicImports], relativeImportMarker,
    asyncModule: asyncModules.has(entryId),
    importMeta,
    licenses: sortedIds.flatMap(id => modules.get(id)!.licenses),
    ...(options.sourceMap ? { map: out.toMap() } : {}),
  })

  if (!isCJS && cyclic) {
    const instancesIdentifier = uniqueName('__moduleInstances')
    line('"use strict";')
    line(`var ${registryIdentifier} = ${namespaceInit};`)
    line(`var ${instancesIdentifier} = ${namespaceInit};`)
    for (const id of sortedIds) {
      const mod = modules.get(id)!
      line(`${instancesIdentifier}[${JSON.stringify(id)}] = (function*() {`)
      line(`  var ${exportsIdentifier} = ${namespaceInit};`)
      body(transform(mod.source, id, entryId, externals, entryDir, mod.absPath))
      line('})();')
    }
    for (const id of sortedIds) {
      // The yield returns the namespace before any module body is evaluated.
      // Seal it only after getters have been installed by instantiation.
      line(`(function() {
        var ${exportsIdentifier} = ${instancesIdentifier}[${JSON.stringify(id)}].next().value;
        ${registryIdentifier}[${JSON.stringify(id)}] = ${namespaceResult};
      })();`)
    }
    for (const id of sortedIds) line(`${instancesIdentifier}[${JSON.stringify(id)}].next();`)
    line(`var ${exportsIdentifier} = ${registryIdentifier}[${JSON.stringify(entryId)}];`)
    return result([...moduleExports!.get(entryId)!.keys()])
  }

  // If only one module (no imports), just transform in-place
  if (sortedIds.length === 1) {
    const mod = modules.get(sortedIds[0])!
    const transformed = transform(mod.source, mod.id, entryId, externals, entryDir, mod.absPath)
    // Wrap with __exports for consistency
    if (!isCJS) line('"use strict";')
    line(`var ${exportsIdentifier} = ${namespaceInit};`)
    body(transformed)
    line(`${exportsIdentifier} = ${namespaceResult};`)
    return result(transformed.exportNames)
  }

  // Build the bundled code
  if (!isCJS) line('"use strict";')
  line(`var ${registryIdentifier} = ${namespaceInit};`)

  let entryExports: string[] = []
  const asyncPromiseVars = new Map<string, string>()
  const pendingAsyncDeps = (id: string) => modules.get(id)!.deps
    .filter(dep => asyncPromiseVars.has(dep))
    .map(dep => asyncPromiseVars.get(dep)!)

  for (const id of sortedIds) {
    const mod = modules.get(id)!
    const isEntry = id === entryId
    const transformed = transform(mod.source, id, entryId, externals, entryDir, mod.absPath)

    if (isEntry) {
      entryExports = transformed.exportNames
      const deps = pendingAsyncDeps(id)
      if (deps.length) line(`await ${notifyIdentifier}.Promise.all([${deps.join(', ')}]);`)
      // Entry module: inject __exports var, then inline code
      line(`var ${exportsIdentifier} = ${namespaceInit};`)
      body(transformed)
      line(`${exportsIdentifier} = ${namespaceResult};`)
    } else if (asyncModules.has(id)) {
      const promiseVar = uniqueName('__vmAsync')
      asyncPromiseVars.set(id, promiseVar)
      const deps = pendingAsyncDeps(id)
      line(`var ${promiseVar} = (async function() {`)
      if (deps.length) line(`  await ${notifyIdentifier}.Promise.all([${deps.join(', ')}]);`)
      line(`  var ${exportsIdentifier} = ${namespaceInit};`)
      body(transformed)
      line(`  return ${namespaceResult};`)
      // Publish the namespace only after the module finished evaluating.
      line(`})().then(function(value) { ${registryIdentifier}[${JSON.stringify(id)}] = value; return value; });`)
    } else {
      // Dependency module: wrap in IIFE, store in __m registry
      line(`${registryIdentifier}[${JSON.stringify(id)}] = (function() {`)
      line(`  var ${exportsIdentifier} = ${namespaceInit};`)
      body(transformed)
      line(`  return ${namespaceResult};`)
      line('})();')
    }
  }

  return result(entryExports)
}

export interface ModuleSourceBundle extends Omit<BundleResult, 'inputs'> {
  instanceIdentifier: string
  /** Local names are only used during compilation, not serialized in the bridge. */
  localExports: Map<string, string[]>
  /** Original specifiers re-exported with `export * from`, linked by the host. */
  hostStarExports: Array<{ source: string; attributes?: ImportAttributes }>
  /** Exports whose host binding exists before evaluation, as in native ESM. */
  functionExports: string[]
  varExports: string[]
  /** Whether the module reads `import.meta` (served by the host module). */
  importMeta: boolean
  /** Static `import.meta.hot` usages the host's HMR analysis must see. */
  hotMarkers: string[]
  /** Module evaluation suspends at top-level await. */
  asyncModule: boolean
}

/**
 * Rewrite one ES module given as text, without reading files or resolving
 * specifiers. Every dependency stays a native import with its original
 * specifier, in source order. The module body runs inside a generator so the
 * host wrapper can instantiate it (hoisted functions, export getters) before
 * evaluating it, which native/VM cycles need.
 */
export function bundleModuleSource(
  source: string, filename: string, sourceMap = false,
  target?: import('./target').ResolvedTarget,
): ModuleSourceBundle {
  const absEntry = path.resolve(filename)
  const entryDir = path.dirname(absEntry)
  const entryId = path.relative(entryDir, absEntry)
  const ast = parseBundleInput(source, 'module', filename, target)
  const asyncModule = Boolean(findTopLevelAwait(ast))
  const imports = new Map<string, ResolvedImport>()
  const attributesBySpecifier = new Map<string, ImportAttributes | undefined>()
  for (const node of ast.program.body) {
    if (types.isImportDeclaration(node) || types.isExportAllDeclaration(node)
      || types.isExportNamedDeclaration(node) && node.source) {
      // The wrapper restates the import natively, so the host loader receives
      // the attribute unchanged; only unsupported loaders are rejected here.
      const attributes = readImportAttributes(node, filename)
      const specifier = node.source!.value
      if (attributesBySpecifier.has(specifier)
        && attributesBySpecifier.get(specifier)?.type !== attributes?.type) {
        const start = node.loc?.start
        throw new CompileError(
          `Import '${specifier}' is used both with and without { type: 'json' } in '${filename}'.`,
          {
            code: 'BUNDLE_ERROR', stage: 'bundle', filename,
            line: start?.line, column: start ? start.column + 1 : undefined,
          },
        )
      }
      attributesBySpecifier.set(specifier, attributes)
      if (!imports.has(specifier)) imports.set(specifier, { external: specifier })
    }
  }
  const licenses = collectLicenses(ast)
  const modules = new Map<string, ModuleInfo>([[entryId, { id: entryId, absPath: absEntry, source, deps: [], imports, licenses }]])

  // Host-facing facts the wrapper must restate as static syntax.
  const dynamicImports: string[] = []
  const hotMarkers: string[] = []
  let importMeta = false
  const literal = (node: types.Node | undefined): string | null =>
    types.isStringLiteral(node) ? node.value
      : types.isTemplateLiteral(node) && !node.expressions.length ? node.quasis[0].value.cooked ?? null : null
  traverse(ast, {
    CallExpression(p) {
      if (types.isImport(p.node.callee)) {
        const specifier = literal(p.node.arguments[0])
        if (specifier !== null && !dynamicImports.includes(specifier)) dynamicImports.push(specifier)
      }
      // import.meta.hot.accept(deps?, callback?): Vite reads accepted
      // dependencies lexically, so restate the literal dependency list.
      const callee = p.node.callee
      if (types.isMemberExpression(callee) && types.isIdentifier(callee.property, { name: 'accept' })
        && types.isMemberExpression(callee.object) && types.isIdentifier(callee.object.property, { name: 'hot' })
        && types.isMetaProperty(callee.object.object) && callee.object.object.meta.name === 'import') {
        const first = p.node.arguments[0]
        const deps = literal(first) !== null ? JSON.stringify(literal(first))
          : types.isArrayExpression(first) && first.elements.every(item => literal(item ?? undefined) !== null)
            ? JSON.stringify(first.elements.map(item => literal(item ?? undefined))) : ''
        const marker = `import.meta.hot.accept(${deps})`
        if (!hotMarkers.includes(marker)) hotMarkers.push(marker)
      }
    },
    MetaProperty(p) {
      if (p.node.meta.name !== 'import') return
      importMeta = true
      if (p.parentPath.isMemberExpression() && types.isIdentifier(p.parentPath.node.property, { name: 'hot' })
        && !hotMarkers.includes('import.meta.hot')) hotMarkers.push('import.meta.hot')
    },
  })
  // An accept marker already mentions import.meta.hot.
  const plainHot = hotMarkers.indexOf('import.meta.hot')
  if (plainHot >= 0 && hotMarkers.length > 1) hotMarkers.splice(plainHot, 1)

  const nativeOrder = nativeDependencyOrder(modules, entryId, entryDir)
  const hostStarExports: Array<{ source: string; attributes?: ImportAttributes }> = []
  const exports = collectModuleExports(modules, [entryId], new Set(), entryDir, hostStarExports).get(entryId)!

  // Host bindings that native ESM initializes during instantiation.
  let program: NodePath<types.Program>
  traverse(ast, { Program(p) { program = p; p.stop() } })
  const functionExports: string[] = []
  const varExports: string[] = []
  const defaultFunction = ast.program.body.some(node => types.isExportDefaultDeclaration(node)
    && types.isFunctionDeclaration(node.declaration))
  for (const [name, binding] of exports) {
    if (binding.source) continue
    const kind = name === 'default' && defaultFunction ? 'hoisted' : program!.scope.getBinding(binding.local)?.kind
    if (kind === 'hoisted') functionExports.push(name)
    else if (kind === 'var') varExports.push(name)
  }

  const usedNames = new Set<string>()
  traverse(ast, { Identifier(p) { usedNames.add(p.node.name) }, noScope: true })
  const uniqueName = (preferred: string) => {
    let name = preferred
    while (usedNames.has(name)) name += '_'
    usedNames.add(name)
    return name
  }
  const notifyIdentifier = uniqueName('__scriptvmNotifyExports')
  const registryIdentifier = uniqueName('__m')
  const exportsIdentifier = uniqueName('__exports')
  const instanceIdentifier = uniqueName('__moduleInstance')
  const hostImports = new Map<string, { index: number; names: Set<string>; attributes?: ImportAttributes }>(
    nativeOrder.map((url, index) => [url, { index, names: new Set<string>() }]),
  )
  const transformed = transformModule(source, entryId, entryId, new Set(), entryDir, exports, notifyIdentifier,
    registryIdentifier, exportsIdentifier, true, modules, hostImports, sourceMap ? filename : undefined, true)
  const namespaceInit = `${notifyIdentifier}.Object.create(null)`
  // The VM returns an instance record: the live namespace after
  // instantiation, and a function that evaluates the module body once.
  const out = new MappedConcat()
  out.add([
    '"use strict";',
    `var ${instanceIdentifier} = (${asyncModule ? 'async ' : ''}function*() {`,
    `  var ${exportsIdentifier} = ${namespaceInit};`, '',
  ].join('\n'))
  out.addMapped(transformed)
  out.add([
    '', '})();',
    `var ${exportsIdentifier} = {`,
    `  namespace: ${notifyIdentifier}.namespace(${instanceIdentifier}.next().value),`,
    asyncModule
      ? [
        '  evaluate: {',
        `    next: function(value) { return ${instanceIdentifier}.next(value).value; },`,
        `    throw: function(error) { return ${instanceIdentifier}.throw(error).value; }`,
        '  }',
      ].join('\n')
      : `  evaluate: function() { return ${instanceIdentifier}.next().value; }`,
    '};',
  ].join('\n'))
  // Anonymous default declarations receive a generated local during rewriting.
  const localExports = new Map<string, string[]>()
  for (const [name, binding] of exports) {
    if (binding.source) continue
    if (!localExports.has(binding.local)) localExports.set(binding.local, [])
    localExports.get(binding.local)!.push(name)
  }
  return {
    instanceIdentifier, localExports,
    code: out.toString(),
    ...(sourceMap ? { map: out.toMap() } : {}),
    licenses,
    entryExports: [...exports.keys()],
    notifyIdentifier,
    exportsIdentifier,
    hostImports: [...hostImports].map(([url, item]) => ({ source: url, names: [...item.names], attributes: item.attributes })),
    hostExports: [...exports].flatMap(([exported, binding]) => binding.host ? [{ exported, ...binding.host }] : []),
    hostStarExports,
    functionExports,
    varExports,
    dynamicImports,
    importMeta,
    hotMarkers,
    asyncModule,
  }
}

/**
 * Check if source code contains module-only syntax: import/export declarations
 * or `import.meta`. The latter needs the host module wrapper to carry the
 * output module's identity, so it selects ESM and bundling just like a static
 * import would.
 */
export function hasModuleSyntax(source: string): boolean {
  try {
    const ast = parser.parse(source, {
      sourceType: 'module',
      plugins: ['optionalChaining', 'nullishCoalescingOperator'],
    })
    let found = false
    traverse(ast, {
      ImportDeclaration() { found = true },
      ExportDefaultDeclaration() { found = true },
      ExportNamedDeclaration() { found = true },
      ExportAllDeclaration() { found = true },
      MetaProperty(path) {
        if (path.node.meta.name === 'import') found = true
      },
      noScope: true,
    })
    return found
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

/**
 * Check if source code contains CommonJS syntax (require / module.exports / exports.xxx).
 */
export function hasCJSSyntax(source: string): boolean {
  try {
    const ast = parser.parse(source, {
      sourceType: 'script',
      plugins: ['optionalChaining', 'nullishCoalescingOperator'],
    })
    let found = false
    traverse(ast, {
      CallExpression(p) {
        // require('xxx') — static string argument, callee is bare `require` identifier
        if (
          types.isIdentifier(p.node.callee, { name: 'require' }) &&
          p.node.arguments.length === 1 &&
          types.isStringLiteral(p.node.arguments[0])
        ) {
          found = true
        }
      },
      AssignmentExpression(p) {
        const left = p.node.left
        // module.exports = xxx
        if (
          types.isMemberExpression(left) &&
          types.isIdentifier(left.object, { name: 'module' }) &&
          types.isIdentifier(left.property, { name: 'exports' })
        ) {
          found = true
          return
        }
        // module.exports.xxx = xxx
        if (
          types.isMemberExpression(left) &&
          types.isMemberExpression(left.object) &&
          types.isIdentifier(left.object.object, { name: 'module' }) &&
          types.isIdentifier(left.object.property, { name: 'exports' })
        ) {
          found = true
          return
        }
        // exports.xxx = xxx
        if (
          types.isMemberExpression(left) &&
          types.isIdentifier(left.object, { name: 'exports' })
        ) {
          found = true
        }
      },
      noScope: true,
    })
    return found
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

/**
 * Walk up the directory tree from `startDir` to find the nearest package.json
 * and return its "type" field value.
 */
export function findPackageJsonType(startDir: string): 'module' | 'commonjs' | null {
  let dir = path.resolve(startDir)
  const root = path.parse(dir).root
  while (true) {
    const candidate = path.join(dir, 'package.json')
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8'))
        if (pkg.type === 'module') return 'module'
        if (pkg.type === 'commonjs') return 'commonjs'
        return null // package.json exists but no "type" field
      } catch {
        return null
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir || dir === root) break
    dir = parent
  }
  return null
}

export type ModuleFormat = 'esm' | 'cjs' | 'iife'

/**
 * Detect the module format of a source file.
 *
 * Priority:
 *   1. File extension: .mjs → esm, .cjs → cjs
 *   2. Nearest package.json "type" field
 *   3. Source content analysis (hasModuleSyntax / hasCJSSyntax)
 *   4. Default to iife (plain script)
 */
export function detectModuleFormat(filePath: string, sourceCode: string): ModuleFormat {
  const ext = path.extname(filePath).toLowerCase()

  // 1. Extension-based detection
  if (ext === '.mjs') return 'esm'
  if (ext === '.cjs') return 'cjs'

  // 2. package.json "type" field (for .js and other extensions)
  const pkgType = findPackageJsonType(path.dirname(filePath))
  if (pkgType === 'module') return 'esm'
  if (pkgType === 'commonjs') return 'cjs'

  // 3. Content analysis
  if (hasModuleSyntax(sourceCode)) return 'esm'
  if (hasCJSSyntax(sourceCode)) return 'cjs'

  // 4. Default
  return 'iife'
}
