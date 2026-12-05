import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMetadata, variants } from './metadata.mjs'
import { runJobs } from './pool.mjs'
import { runtimeModes, summarize } from './run.mjs'

// Non-gating coverage audit over an external Test262 checkout. It reuses the
// baseline's metadata, worker pool and verdict rules, but selects by feature
// instead of a pinned manifest and never fails on test failures.

// ES2015 and earlier feature labels. A test qualifies only when every label is listed.
export const ES2015_FEATURES = new Set([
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

// ES2015-era requirements this project has ruled out of scope or cannot host.
export const OUT_OF_SCOPE_FEATURES = new Set(['tail-call-optimization', 'cross-realm', 'caller'])
const UNSUPPORTED_FLAGS = new Set(['module', 'async', 'CanBlockIsTrue', 'CanBlockIsFalse', 'non-deterministic'])
const MODULE_DIRS = ['test/language/module-code/', 'test/language/import/', 'test/language/export/']

export function selectAuditCase(path, source, metadata) {
  if (MODULE_DIRS.some(dir => path.startsWith(dir)) || metadata.flags.includes('module')) return { exclude: 'module' }
  const flag = metadata.flags.find(name => UNSUPPORTED_FLAGS.has(name))
  if (flag) return { exclude: `flag:${flag}` }
  if (metadata.negative?.phase === 'resolution') return { exclude: 'module' }
  if (metadata.features.some(name => OUT_OF_SCOPE_FEATURES.has(name))) return { exclude: 'out-of-scope' }
  if (!metadata.features.every(name => ES2015_FEATURES.has(name))) return { exclude: 'post-es2015' }
  if (source.includes('$262')) return { exclude: 'host-$262' }
  return {}
}

// Which unsupported dynamic-scope construct, if any, a test body relies on.
export function classifyDependency(source) {
  const body = source.replace(/\/\*---[\s\S]*?---\*\//, '')
  if (/\bwith\s*\(/.test(body)) return 'with'
  if (/(^|[^.\w$])eval\s*\(/.test(body)) return 'eval'
  if (/(^|[^.\w$])Function\s*\(/.test(body)) return 'Function'
  return 'core'
}

// Failures detected by the native oracle are host/oracle disagreements, not VM defects.
export function classifyFailure(result) {
  if (result.status !== 'fail') return null
  return result.engine === 'native' ? 'native-oracle' : 'vm'
}

export function parseAuditArgs(args) {
  const options = { root: undefined, dirs: [], runtimes: ['auto', 'full'], out: undefined, workers: Math.max(2, cpus().length - 1) }
  const seen = new Set()
  for (const arg of args) {
    const match = arg.match(/^--(root|dir|runtime|out|workers)=(.+)$/)
    if (!match) throw new Error(`Unknown argument: ${arg}`)
    const [, key, value] = match
    if (key !== 'dir' && seen.has(key)) throw new Error(`Duplicate argument: --${key}`)
    seen.add(key)
    if (key === 'root') options.root = resolve(value)
    else if (key === 'dir') options.dirs.push(value.replace(/\/+$/, ''))
    else if (key === 'runtime') options.runtimes = runtimeModes([`--runtime=${value}`])
    else if (key === 'out') options.out = resolve(value)
    else if (key === 'workers') {
      options.workers = Number(value)
      if (!Number.isInteger(options.workers) || options.workers < 1) throw new Error('--workers must be a positive integer')
    }
  }
  if (!options.root) throw new Error('Usage: node scripts/test262/audit.mjs --root=<test262 checkout> [--dir=test/language] [--runtime=auto|full|both] [--out=<report.json>] [--workers=N]')
  if (!existsSync(join(options.root, 'harness', 'assert.js'))) throw new Error(`Not a Test262 checkout (missing harness/assert.js): ${options.root}`)
  if (!options.dirs.length) options.dirs = ['test/language']
  for (const dir of options.dirs) {
    const absolute = resolve(options.root, dir)
    if (!absolute.startsWith(`${options.root}${sep}`) || !existsSync(absolute)) throw new Error(`Directory not found in the checkout: ${dir}`)
  }
  return options
}

function walk(directory, files = []) {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, files)
    else if (name.endsWith('.js') && !name.includes('_FIXTURE')) files.push(path)
  }
  return files
}

export function collectAuditJobs(root, dirs, runtimes) {
  const jobs = []
  const excluded = {}
  const dependencies = new Map()
  for (const dir of dirs) {
    for (const absolute of walk(resolve(root, dir))) {
      const path = relative(root, absolute).split(sep).join('/')
      const source = readFileSync(absolute, 'utf8')
      let metadata
      try { metadata = readMetadata(source) } catch { excluded.metadata = (excluded.metadata ?? 0) + 1; continue }
      const { exclude } = selectAuditCase(path, source, metadata)
      if (exclude) { excluded[exclude] = (excluded[exclude] ?? 0) + 1; continue }
      for (const include of metadata.includes) {
        if (!/^[\w.-]+\.js$/.test(include) || !existsSync(join(root, 'harness', include))) throw new Error(`Missing harness include ${include} for ${path}`)
      }
      dependencies.set(path, classifyDependency(source))
      for (const runtime of runtimes) for (const variant of variants(metadata)) jobs.push({ root, path, metadata, runtime, ...variant })
    }
  }
  return { jobs, excluded, dependencies }
}

export function buildAuditReport({ root, dirs, revision, excluded, dependencies, results, runtimes }) {
  const classification = { vm: { core: 0, eval: 0, with: 0, Function: 0 }, 'native-oracle': 0 }
  const entries = results.map(({ root: _root, ...result }) => {
    const failure = classifyFailure(result)
    const dependency = dependencies.get(result.path) ?? 'core'
    if (failure === 'vm') classification.vm[dependency]++
    else if (failure === 'native-oracle') classification['native-oracle']++
    return { ...result, dependency, failure }
  })
  return {
    upstream: 'https://github.com/tc39/test262', revision, root, dirs, excluded,
    summary: summarize(results),
    runtimeSummaries: Object.fromEntries(runtimes.map(runtime => [runtime, summarize(results.filter(result => result.runtime === runtime))])),
    classification,
    results: entries,
  }
}

function checkoutRevision(root) {
  try { return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } catch { return null }
}

async function main() {
  const options = parseAuditArgs(process.argv.slice(2))
  const { jobs, excluded, dependencies } = collectAuditJobs(options.root, options.dirs, options.runtimes)
  if (!jobs.length) throw new Error('No Test262 cases matched the ES2015 audit selection')
  const results = await runJobs(jobs, { workers: options.workers })
  const report = buildAuditReport({ ...options, revision: checkoutRevision(options.root), excluded, dependencies, results })
  const out = options.out ?? fileURLToPath(new URL('../../artifacts/test262/audit.json', import.meta.url))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
  for (const [runtime, counts] of Object.entries(report.runtimeSummaries)) {
    console.log(`Test262 ES2015 audit ${report.revision ?? '(unknown revision)'} [${runtime}]: ${counts.files} files, ${counts.variants} variants; ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped.`)
  }
  const { vm, 'native-oracle': nativeOracle } = report.classification
  console.log(`VM failures: ${vm.core} core, ${vm.with} with, ${vm.eval} eval, ${vm.Function} Function; native-oracle failures: ${nativeOracle}.`)
  console.log(`Excluded files: ${JSON.stringify(excluded)}`)
  console.log(`Report: ${out}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message ?? error); process.exitCode = 1 })
}
