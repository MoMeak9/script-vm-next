import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMetadata, variants } from './metadata.mjs'

// Regenerate vendor/test262 from a local checkout at the pinned revision. The
// selection is explicit and deterministic: the existing ES2015 script baseline,
// the asynchronous ES2016+ script subset below, and the ES2015 module cases
// that pass the native oracle. Every dependency and requested harness file is
// copied byte-for-byte and recorded with its SHA-256 digest.

const REVISION = '7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd'
const VENDOR = fileURLToPath(new URL('../../vendor/test262/', import.meta.url))
const MANIFEST = join(VENDOR, 'manifest.json')

const MODULE_DIRS = ['test/language/module-code', 'test/language/import', 'test/language/export']
// These ES2015 module cases fail their native oracle on at least one supported
// Node version, so they cannot gate the VM. Keep the exact paths in the report.
export const MODULE_NATIVE_EXCLUSIONS = new Set([
  'test/language/module-code/ambiguous-export-bindings/namespace-unambiguous-if-export-star-as-from-and-import-star-as-and-export.js',
  'test/language/module-code/ambiguous-export-bindings/namespace-unambiguous-if-export-star-as-from.js',
  'test/language/module-code/ambiguous-export-bindings/namespace-unambiguous-if-import-star-as-and-export.js',
  'test/language/module-code/instn-star-iee-multi-cycle-same-name.js',
  'test/language/module-code/namespace/internals/super-access-to-tdz-binding.js',
])
const OUT_OF_SCOPE = new Set(['tail-call-optimization', 'cross-realm', 'caller'])

// Asynchronous script selection for issues #61-#65 and #71. Later syntax and
// host APIs that need a module loader, Atomics, Intl or host hooks stay out of
// this script gate; modules have their own entry point.
const ASYNC_FEATURES = new Set([
  'async-functions', 'async-iteration', 'async-generators', 'Symbol.asyncIterator', 'Symbol.iterator',
  'object-rest', 'object-spread', 'optional-chaining', 'coalesce-expression', 'logical-assignment-operators',
  'class-fields-public', 'class-fields-private', 'class-methods-private', 'class-static-fields-private',
  'class-static-methods-private', 'class-static-fields-public', 'class-static-methods-public', 'class-static-block',
  'BigInt', 'numeric-separator-literal', 'optional-catch-binding', 'exponentiation', 'generators',
  'destructuring-binding', 'destructuring-assignment', 'class', 'arrow-function', 'const', 'let',
  'default-parameters', 'rest-parameters', 'computed-property-names', 'template', 'for-of', 'new.target', 'super',
  'Symbol', 'Symbol.toStringTag', 'Symbol.species', 'Symbol.toPrimitive', 'Proxy', 'Reflect', 'Reflect.construct',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
  'ArrayBuffer', 'DataView', 'TypedArray', 'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array',
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array',
  'globalThis', 'Symbol.prototype.description', 'json-superset',
])
const ASYNC_EXCLUDED_FEATURES = new Set([
  'dynamic-import', 'import.meta', 'top-level-await', 'import-attributes', 'source-phase-imports', 'import-defer',
  'explicit-resource-management', 'decorators', 'array-grouping', 'change-array-by-copy', 'iterator-helpers',
  'set-methods', 'promise-try', 'regexp-modifiers', 'duplicate-named-capturing-groups', 'Intl', 'Atomics',
  'SharedArrayBuffer', 'host-gc-required', 'IsHTMLDDA', 'eval', 'with', ...OUT_OF_SCOPE,
])

// Minimum edition for report denominators. Multiple labels take the maximum.
const FEATURE_EDITIONS = new Map(Object.entries({
  exponentiation: 2016,
  'async-functions': 2017,
  'async-iteration': 2018, 'async-generators': 2018, 'Symbol.asyncIterator': 2018,
  'object-rest': 2018, 'object-spread': 2018,
  'optional-catch-binding': 2019,
  'BigInt': 2020, 'optional-chaining': 2020, 'coalesce-expression': 2020, globalThis: 2020,
  'logical-assignment-operators': 2021, 'numeric-separator-literal': 2021,
  'class-fields-public': 2022, 'class-fields-private': 2022, 'class-methods-private': 2022,
  'class-static-fields-private': 2022, 'class-static-methods-private': 2022,
  'class-static-fields-public': 2022, 'class-static-methods-public': 2022, 'class-static-block': 2022,
}))

export function editionFor(features) {
  let edition = 2015
  for (const feature of features) edition = Math.max(edition, FEATURE_EDITIONS.get(feature) ?? 2015)
  return edition
}

function walk(directory, files = []) {
  if (!existsSync(directory)) return files
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, files)
    else if (name.endsWith('.js')) files.push(path)
  }
  return files
}

function sourcePath(root, path) {
  return join(root, ...path.split('/'))
}

function resolveSpecifier(root, from, specifier) {
  if (!specifier.startsWith('.')) return null
  const base = normalize(join(dirname(sourcePath(root, from)), specifier))
  for (const candidate of [base, `${base}.js`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(root, candidate).split(sep).join('/')
    }
  }
  return null
}

function dependencies(root, path) {
  const source = readFileSync(sourcePath(root, path), 'utf8')
  const found = []
  for (const match of source.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const dependency = resolveSpecifier(root, path, match[1])
    if (dependency) found.push(dependency)
  }
  for (const match of source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]/g)) {
    const dependency = resolveSpecifier(root, path, match[1])
    if (dependency) found.push(dependency)
  }
  return found
}

export function selectionFor(root, existingEntries) {
  const paths = new Map()
  for (const entry of existingEntries) {
    const fallback = entry.path.startsWith('test/') ? 'script' : 'harness'
    paths.set(entry.path, {
      entry: entry.entry ?? fallback,
      ...(entry.edition ? { edition: entry.edition } : {}),
    })
  }
  const excluded = {}

  // Asynchronous script tests with a labeled later-edition feature.
  for (const absolute of walk(join(root, 'test', 'language'))) {
    const path = relative(root, absolute).split(sep).join('/')
    let metadata
    try { metadata = readMetadata(readFileSync(absolute, 'utf8')) } catch { continue }
    if (!metadata.flags.includes('async') || metadata.flags.includes('module')) continue
    const source = readFileSync(absolute, 'utf8')
    const body = source.replace(/\/\*---[\s\S]*?---\*\//, '')
    if (/(^|[^.\w$])eval\s*\(/.test(body)) { excluded.directEval = (excluded.directEval ?? 0) + 1; continue }
    if (metadata.features.some(feature => !ASYNC_FEATURES.has(feature))) {
      excluded.asyncFeature = (excluded.asyncFeature ?? 0) + 1
      continue
    }
    if (metadata.features.some(feature => ASYNC_EXCLUDED_FEATURES.has(feature))) {
      excluded.asyncOutOfScope = (excluded.asyncOutOfScope ?? 0) + 1
      continue
    }
    if (source.includes('$262')) { excluded.hostHooks = (excluded.hostHooks ?? 0) + 1; continue }
    // The async flag itself requires ES2017 even when a case only uses
    // otherwise-ES2015 syntax.
    paths.set(path, { entry: 'async-script', edition: Math.max(2017, editionFor(metadata.features)) })
  }

  // ES2015 module cases with a passing native oracle.
  const es2015 = new Set([
    'arrow-function', 'class', 'computed-property-names', 'const', 'default-parameters',
    'destructuring-assignment', 'destructuring-binding', 'for-of', 'generators', 'let',
    'new.target', 'rest-parameters', 'super', 'template', 'u180e', '__proto__',
    'Symbol', 'Symbol.hasInstance', 'Symbol.isConcatSpreadable', 'Symbol.iterator', 'Symbol.match',
    'Symbol.replace', 'Symbol.search', 'Symbol.species', 'Symbol.split', 'Symbol.toPrimitive',
    'Symbol.toStringTag', 'Symbol.unscopables',
    'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'Reflect', 'Reflect.construct',
    'ArrayBuffer', 'DataView', 'TypedArray', 'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array',
    'Int32Array', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array',
  ])
  for (const dir of MODULE_DIRS) {
    for (const absolute of walk(join(root, dir))) {
      const path = relative(root, absolute).split(sep).join('/')
      if (path.includes('_FIXTURE')) continue
      if (MODULE_NATIVE_EXCLUSIONS.has(path)) { excluded.moduleNativeOracle = (excluded.moduleNativeOracle ?? 0) + 1; continue }
      const source = readFileSync(absolute, 'utf8')
      let metadata
      try { metadata = readMetadata(source) } catch { excluded.moduleMetadata = (excluded.moduleMetadata ?? 0) + 1; continue }
      if (!metadata.flags.includes('module')) { excluded.notModule = (excluded.notModule ?? 0) + 1; continue }
      if (metadata.flags.some(flag => ['async', 'CanBlockIsTrue', 'CanBlockIsFalse', 'non-deterministic'].includes(flag))) {
        excluded.moduleFlag = (excluded.moduleFlag ?? 0) + 1
        continue
      }
      if (metadata.negative?.phase === 'resolution' && !source.match(/(?:import|export)\s/)) {
        // Still selected: the module gate judges resolution negatives at link.
      }
      if (metadata.features.some(feature => OUT_OF_SCOPE.has(feature))) {
        excluded.moduleOutOfScope = (excluded.moduleOutOfScope ?? 0) + 1
        continue
      }
      if (!metadata.features.every(feature => es2015.has(feature))) {
        excluded.modulePostES2015 = (excluded.modulePostES2015 ?? 0) + 1
        continue
      }
      if (source.includes('$262')) { excluded.hostHooks = (excluded.hostHooks ?? 0) + 1; continue }
      paths.set(path, { entry: 'module', edition: 2015 })
    }
  }

  // Include every existing relative dependency and requested harness file.
  const queue = [...paths.keys()]
  while (queue.length) {
    const path = queue.pop()
    for (const dependency of dependencies(root, path)) {
      if (paths.has(dependency)) continue
      paths.set(dependency, { entry: 'fixture' })
      queue.push(dependency)
    }
  }
  for (const path of [...paths.keys()]) {
    if (!path.startsWith('test/') || paths.get(path).entry === 'fixture') continue
    let metadata
    try { metadata = readMetadata(readFileSync(sourcePath(root, path), 'utf8')) } catch (error) {
      throw new Error(`${path}: ${error.message}`, { cause: error })
    }
    for (const include of metadata.includes) {
      if (!/^[\w.-]+\.js$/.test(include)) throw new Error(`Invalid harness include for ${path}: ${include}`)
      const harness = `harness/${include}`
      if (!paths.has(harness)) paths.set(harness, { entry: 'harness' })
    }
  }
  for (const path of ['LICENSE', 'harness/sta.js', 'harness/assert.js']) if (!paths.has(path)) paths.set(path, { entry: 'harness' })
  return { paths, excluded }
}

/** Fail closed unless the checkout itself is at the pinned revision. File
 * comparisons alone cannot detect a different revision that happens to leave
 * every already-vendored file unchanged. */
export function checkoutRevision(root) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch (error) {
    throw new Error(`Cannot verify the git revision of ${root}; vendor from a checkout at ${REVISION}.`, { cause: error })
  }
}

function main() {
  const sourceArg = process.argv.slice(2).find(arg => arg.startsWith('--source='))
  if (!sourceArg) throw new Error('Usage: node scripts/test262/vendor.mjs --source=<pinned test262 checkout>')
  const root = resolve(sourceArg.slice('--source='.length))
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'))
  if (!existsSync(join(root, 'harness', 'sta.js'))) throw new Error(`Not a Test262 checkout: ${root}`)
  const revision = checkoutRevision(root)
  if (revision !== REVISION) throw new Error(`Test262 checkout is at ${revision}, expected ${REVISION}.`)
  // A committed manifest for another revision is a pin bump: every selected
  // file is refreshed from the verified checkout instead of being refused.
  const updating = manifest.revision !== REVISION
  const { paths, excluded } = selectionFor(root, manifest.files)
  for (const path of paths.keys()) {
    const source = sourcePath(root, path)
    if (!existsSync(source) || !statSync(source).isFile()) throw new Error(`Missing selected file: ${path}`)
    const target = join(VENDOR, ...path.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    if (!existsSync(target) || updating) copyFileSync(source, target)
    else if (!readFileSync(target).equals(readFileSync(source))) throw new Error(`Vendored file differs from source revision: ${path}`)
  }
  const files = [...paths].sort(([a], [b]) => a.localeCompare(b)).map(([path, meta]) => ({
    path,
    sha256: createHash('sha256').update(readFileSync(join(VENDOR, ...path.split('/')))).digest('hex'),
    ...(meta.entry && meta.entry !== 'script' ? { entry: meta.entry } : {}),
    ...(meta.edition && meta.edition !== 2015 ? { edition: meta.edition } : {}),
  }))
  // Recorded denominators let the runners fail when a selection shrinks without
  // an explicit, reviewed regeneration of the pin.
  const expected = {}
  for (const file of files) {
    const entry = file.entry ?? 'script'
    if (entry === 'script' || entry === 'async-script') {
      const metadata = readMetadata(readFileSync(join(VENDOR, ...file.path.split('/')), 'utf8'))
      expected[entry] ??= { files: 0, variants: 0 }
      expected[entry].files += 1
      expected[entry].variants += variants(metadata).length
    } else if (entry === 'module') {
      expected.module ??= { cases: 0 }
      expected.module.cases += 1
    }
  }
  delete manifest.pendingSemanticFixes
  manifest.revision = REVISION
  manifest.selection = {
    groups: ['language', 'async-script', 'module'],
    notes: [
      'ES2015 script baseline: every features label is ES2015 or earlier; module, async, CanBlock, non-deterministic and $262 cases are excluded, as are tail-call-optimization, cross-realm and caller. Existing exclusions are listed in docs/test262.md.',
      'async-script: Test262 async-flagged script cases whose features are in the issue-#61-#65/#71 priority set, excluding direct eval, module loaders, dynamic import/import.meta/top-level await/import attributes, Intl, Atomics, SharedArrayBuffer, decorators, explicit resource management and host hooks.',
      'module: ES2015 module-flagged cases in module-code, import and export minus the native-oracle exclusions listed in scripts/test262/vendor.mjs; every relative fixture is vendored as a fixture entry.',
      'Entries marked fixture or harness are integrity-checked dependencies, not executed as cases.',
    ],
    excluded,
    pendingSemanticFixes: [],
    expected,
  }
  manifest.files = files
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`)
  const counts = files.reduce((counts, file) => {
    const entry = file.entry ?? 'script'
    counts[entry] = (counts[entry] ?? 0) + 1
    return counts
  }, {})
  console.log(`Test262 vendor at ${REVISION}: ${files.length} files`, counts, excluded)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
