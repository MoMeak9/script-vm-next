import traverseModule from '@babel/traverse'
import type { NodePath } from '@babel/traverse'
import * as t from '@babel/types'
import { CompileError } from './diagnostics'
import { jsString } from './escape'
import { analyzeRuntimeRequirements } from './runtime-requirements'
import type {
  EcmaTarget, EnvironmentReport, ModuleFormat, ProgramArtifact, RuntimeRequirements,
} from './types'

// Babel publishes CommonJS. Native ESM and browser bundlers may expose its
// callable default one level below the module's default export.
const traverse: typeof traverseModule = typeof traverseModule === 'function'
  ? traverseModule
  : (traverseModule as unknown as { default: typeof traverseModule }).default

export const MIN_TARGET_EDITION = 2015
export const MAX_TARGET_EDITION = 2025
/** Node 20+ accepts this edition; it is the documented deployment baseline. */
export const DEFAULT_TARGET_EDITION = 2022

export interface ResolvedTarget {
  edition: number
  label: string
}

function invalidTarget(value: unknown, filename?: string): never {
  throw new CompileError(
    `target must be an ECMAScript edition such as 'es2015' or 2022 (between ${MIN_TARGET_EDITION} and ${MAX_TARGET_EDITION}), not ${JSON.stringify(value)}.`,
    { code: 'INVALID_OPTION', stage: 'input', filename },
  )
}

/** Resolve and validate the public `target` option. */
export function resolveTarget(value: EcmaTarget | undefined, filename?: string): ResolvedTarget {
  if (value === undefined || value === 'auto') return { edition: DEFAULT_TARGET_EDITION, label: 'es2022' }
  let edition: number | undefined
  if (typeof value === 'number') {
    edition = value
  } else if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'esnext' || normalized === 'latest') edition = MAX_TARGET_EDITION
    else if (normalized === 'es6') edition = 2015
    else if (/^es\d{4}$/.test(normalized)) edition = Number(normalized.slice(2))
    else if (/^\d{4}$/.test(normalized)) edition = Number(normalized)
    else invalidTarget(value, filename)
  } else {
    invalidTarget(value, filename)
  }
  if (!Number.isInteger(edition) || edition < MIN_TARGET_EDITION || edition > MAX_TARGET_EDITION) {
    invalidTarget(value, filename)
  }
  return { edition: edition!, label: `es${edition}` }
}

const IDENTIFIER_NAME = /^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u

/** Whether a module export name can be written without a string literal. */
export function isIdentifierName(name: string): boolean {
  return IDENTIFIER_NAME.test(name)
}

/** Emit an export specifier name at the lowest syntax that is valid. */
export function exportNameSyntax(name: string): string {
  // Arbitrary module namespace names arrived in ES2022. A plain IdentifierName
  // is valid in every edition and also cheaper for downstream minifiers.
  return isIdentifierName(name) ? name : jsString(name)
}

/** One generated-syntax dependency and the edition that can express it. */
export interface SyntaxRequirement {
  edition: number
  feature: string
}

/**
 * Features the generated JavaScript cannot avoid. Business code is bytecode;
 * these are the interpreter and module wrapper constructs the deployment host
 * must still parse.
 */
export function syntaxRequirements(
  artifact: ProgramArtifact,
  requirements: RuntimeRequirements = analyzeRuntimeRequirements(artifact),
  runtimeMode: 'auto' | 'full' = 'auto',
): SyntaxRequirement[] {
  const found: SyntaxRequirement[] = [{ edition: 2015, feature: 'the ES2015 interpreter' }]
  // A shared interpreter is imported, not embedded: its own syntax is checked
  // when createSharedRuntime() assembles it.
  if (!artifact.sharedRuntime) {
    // A full runtime keeps every capability, including async generators.
    const runtime = runtimeSyntaxRequirements(runtimeMode === 'full' ? null : requirements)
    found.push(...runtime.filter(item => item.edition > 2015))
  }
  const kinds = new Set(requirements.functionKinds)
  if (requirements.binaryOperators.includes('**')) {
    found.push({ edition: 2016, feature: 'the exponentiation operator' })
  }
  if (kinds.has('async-generator')) found.push({ edition: 2018, feature: 'async generator functions' })
  else if (kinds.has('async')) found.push({ edition: 2017, feature: 'async functions' })
  if (artifact.hostModule?.dynamicImports.length || requirements.needsDynamicImport) {
    found.push({ edition: 2020, feature: 'dynamic import()' })
  }
  if (requirements.intrinsics.includes('@script-vm/intrinsic/ImportWithOptions')) {
    found.push({ edition: 2025, feature: 'dynamic import options' })
  }
  if (artifact.hostModule?.importMeta) found.push({ edition: 2020, feature: 'import.meta' })
  const hostExports = artifact.hostExports ?? []
  if (hostExports.some(item => item.namespace)) {
    found.push({ edition: 2020, feature: 'namespace re-exports (export * as)' })
  }
  const entryAsync = Boolean(artifact.functions[artifact.entryFunctionId]?.async)
  if (artifact.moduleInstance?.awaitable || entryAsync) {
    found.push({ edition: 2022, feature: 'top-level await' })
  }
  const hostImports = artifact.hostImports ?? []
  // JSON import attributes and import() options were standardized in ES2025.
  const withAttributes = [...hostImports, ...hostExports, ...(artifact.hostStarExports ?? [])]
    .some(item => item.attributes && Object.keys(item.attributes).length > 0)
  if (withAttributes) found.push({ edition: 2025, feature: 'static import attributes' })
  if (artifact.format === 'esm') {
    const names = [
      ...artifact.exportNames,
      ...hostImports.flatMap(item => item.names),
      // A namespace re-export spells `imported` as `*`, which is not a name.
      ...hostExports.flatMap(item => item.namespace ? [item.exported] : [item.imported, item.exported]),
    ]
    if (names.some(name => !isIdentifierName(name))) {
      found.push({ edition: 2022, feature: 'arbitrary module export names' })
    }
  }
  const unique = new Map(found.map(item => [`${item.edition}:${item.feature}`, item]))
  return [...unique.values()]
}

/**
 * Reject a target that cannot parse the generated program. The message names
 * every construct above the requested edition so the fix is visible.
 */
export function assertTargetSyntax(
  artifact: ProgramArtifact,
  target: ResolvedTarget,
  filename?: string,
  requirements?: RuntimeRequirements,
  runtimeMode: 'auto' | 'full' = 'auto',
): SyntaxRequirement[] {
  const resolved = requirements ?? analyzeRuntimeRequirements(artifact)
  const found = syntaxRequirements(artifact, resolved, runtimeMode)
  const needed = Math.max(...found.map(item => item.edition))
  if (needed > target.edition) {
    const blocked = found.filter(item => item.edition > target.edition)
      .map(item => `${item.feature} (ES${item.edition})`)
    throw new CompileError(
      `Target ${target.label} cannot express ${blocked.join(', ')} required by the generated program. Raise target to ES${needed} or later.`,
      { code: 'UNSUPPORTED_FEATURE', stage: 'pack', filename },
    )
  }
  return found
}

/** Syntax a shared interpreter needs; a `full` runtime keeps every capability. */
export function runtimeSyntaxRequirements(requirements: RuntimeRequirements | null): SyntaxRequirement[] {
  if (!requirements) {
    return [
      { edition: 2015, feature: 'the ES2015 interpreter' },
      { edition: 2016, feature: 'the exponentiation operator' },
      { edition: 2017, feature: 'async functions' },
      { edition: 2018, feature: 'async generator functions' },
    ]
  }
  const found: SyntaxRequirement[] = [{ edition: 2015, feature: 'the ES2015 interpreter' }]
  if (requirements.binaryOperators.includes('**')) {
    found.push({ edition: 2016, feature: 'the exponentiation operator' })
  }
  if (requirements.functionKinds.includes('async-generator')) {
    found.push({ edition: 2018, feature: 'async generator functions' })
  } else if (requirements.functionKinds.includes('async')) {
    found.push({ edition: 2017, feature: 'async functions' })
  }
  return found
}

/** Reject a shared interpreter whose own syntax exceeds the target. */
export function assertRuntimeTarget(
  requirements: RuntimeRequirements | null,
  target: ResolvedTarget,
  filename?: string,
): void {
  const found = runtimeSyntaxRequirements(requirements)
  const needed = Math.max(...found.map(item => item.edition))
  if (needed <= target.edition) return
  const blocked = found.filter(item => item.edition > target.edition)
    .map(item => `${item.feature} (ES${item.edition})`)
  throw new CompileError(
    `Target ${target.label} cannot express ${blocked.join(', ')} in the shared interpreter. Raise target to ES${needed} or later, or assemble a smaller runtime.`,
    { code: 'UNSUPPORTED_FEATURE', stage: 'pack', filename },
  )
}

function baselineBuiltins(): string[] {  // These are read unconditionally when the interpreter starts.
  return ['Array', 'Function', 'Object', 'Proxy', 'Reflect', 'String', 'Symbol', 'WeakMap', 'WeakSet', 'TypeError', 'ReferenceError', 'SyntaxError']
}

/** Separate syntax, host built-ins and module loader facts for deployment. */
export function describeEnvironment(
  artifact: ProgramArtifact,
  requirements: RuntimeRequirements,
  target: ResolvedTarget,
  runtimeMode: 'auto' | 'full' = 'auto',
): EnvironmentReport {
  const found = syntaxRequirements(artifact, requirements, runtimeMode)
  const edition = Math.max(...found.map(item => item.edition))
  const builtins = new Set(baselineBuiltins())
  const kinds = new Set(requirements.functionKinds)
  const entryAsync = Boolean(artifact.functions[artifact.entryFunctionId]?.async)
  const topLevelAwait = Boolean(artifact.moduleInstance?.awaitable || entryAsync)
  if (kinds.has('async') || kinds.has('async-generator') || topLevelAwait || artifact.notifyIdentifier) {
    builtins.add('Promise')
  }
  if (requirements.intrinsics.includes('@script-vm/intrinsic/BigInt')) builtins.add('BigInt')
  if (kinds.has('async-generator')
    || requirements.intrinsics.some(name => name.startsWith('@script-vm/intrinsic/AsyncIterator'))) {
    builtins.add('Symbol.asyncIterator')
  }
  const attributes = new Set<string>()
  const specifiers = new Set<string>()
  for (const item of [
    ...(artifact.hostImports ?? []),
    ...(artifact.hostExports ?? []),
    ...(artifact.hostStarExports ?? []),
  ]) {
    specifiers.add(item.source)
    if (item.attributes) {
      attributes.add(Object.entries(item.attributes).sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => `${key}=${value}`).join(','))
    }
  }
  return {
    target: { edition: target.edition, label: target.label },
    syntax: {
      edition,
      label: `es${edition}`,
      features: found.filter(item => item.edition === edition).map(item => item.feature),
    },
    builtins: [...builtins].sort(),
    module: {
      format: artifact.format as ModuleFormat,
      externalSpecifiers: [...specifiers],
      dynamicImports: [...(artifact.hostModule?.dynamicImports ?? [])],
      importMeta: Boolean(artifact.hostModule?.importMeta),
      topLevelAwait,
      importAttributes: [...attributes].sort(),
    },
  }
}

interface RegExpRequirement {
  edition: number
  feature: string
}

function flagsRequirement(flags: string): RegExpRequirement[] {
  const found: RegExpRequirement[] = []
  if (flags.includes('v')) found.push({ edition: 2024, feature: 'the RegExp v flag' })
  if (flags.includes('d')) found.push({ edition: 2022, feature: 'the RegExp d flag' })
  if (flags.includes('s')) found.push({ edition: 2018, feature: 'the RegExp s flag' })
  return found
}

/**
 * Pattern features that depend on the host's RegExp engine. Scanning skips
 * escapes and character classes so an escaped `\(?<=` is not misread.
 */
function patternRequirements(pattern: string, flags: string): RegExpRequirement[] {
  const found: RegExpRequirement[] = []
  const unicode = flags.includes('u') || flags.includes('v')
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '\\') {
      if (unicode && (pattern[index + 1] === 'p' || pattern[index + 1] === 'P')
        && pattern[index + 2] === '{') {
        found.push({ edition: 2018, feature: 'Unicode property escapes' })
      }
      index += 1
      continue
    }
    if (char === '[') {
      // A conservative class scan: escaped brackets and an initial ] are
      // literal. Nested classes only occur with the v flag, already reported.
      // Property escapes are valid inside a class and carry the same edition.
      index += 1
      if (pattern[index] === '^') index += 1
      if (pattern[index] === ']') index += 1
      while (index < pattern.length && pattern[index] !== ']') {
        if (pattern[index] === '\\') {
          if (unicode && (pattern[index + 1] === 'p' || pattern[index + 1] === 'P')
            && pattern[index + 2] === '{') {
            found.push({ edition: 2018, feature: 'Unicode property escapes' })
          }
          index += 1
        }
        index += 1
      }
      continue
    }
    if (char !== '(' || pattern[index + 1] !== '?') continue
    if (pattern[index + 2] === '<') {
      const next = pattern[index + 3]
      if (next === '=' || next === '!') found.push({ edition: 2018, feature: 'RegExp lookbehind assertions' })
      // A group name may be written with unicode escapes, so any `(?<` that is
      // not lookbehind opens a named capture group.
      else if (next !== undefined) found.push({ edition: 2018, feature: 'RegExp named capture groups' })
      continue
    }
    if (/[ims-]/.test(pattern[index + 2] ?? '')) {
      found.push({ edition: 2025, feature: 'RegExp pattern modifiers' })
    }
  }
  return found
}

/**
 * Report regular expression features the target host cannot be assumed to
 * support. The literal is executed by the host's RegExp, not by bytecode, so
 * an edition mismatch is a deployment failure rather than a VM difference.
 */
export function assertRegExpTarget(file: t.File, target: ResolvedTarget, filename?: string): void {
  traverse(file, {
    RegExpLiteral(path: NodePath<t.RegExpLiteral>) {
      const { pattern, flags, loc } = path.node
      const found = [...flagsRequirement(flags), ...patternRequirements(pattern, flags)]
      const blocked = found.filter(item => item.edition > target.edition)
      if (!blocked.length) return
      const start = loc?.start
      throw new CompileError(
        `Regular expression /${pattern}/${flags} uses ${blocked.map(item => `${item.feature} (ES${item.edition})`).join(', ')}, which target ${target.label} cannot be assumed to support. Raise target to ES${Math.max(...blocked.map(item => item.edition))} or rewrite the pattern.`,
        {
          code: 'UNSUPPORTED_FEATURE', stage: 'validate', filename,
          line: start?.line, column: start ? start.column + 1 : undefined,
        },
      )
    },
  })
}
