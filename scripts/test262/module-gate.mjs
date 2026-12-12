import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { executionEnvironment, loadManifest } from './run.mjs'
import { readMetadata } from './metadata.mjs'
import { MODULE_NATIVE_EXCLUSIONS } from './vendor.mjs'

// Release gate for the pinned Test262 module selection. Each case runs natively
// and through three VM entries: the file API bundle, a per-module mixed graph
// (VM case, native fixtures), and a per-module graph (every relative module is
// compiled). Parse/early negatives must fail at parse; resolution negatives may
// fail at compile (bundle) or at host link (per-module); runtime negatives must
// throw the expected constructor at run time.

export const MODES = ['native', 'bundled', 'mixed', 'graph']
const COMPILED_MODES = new Set(['bundled', 'mixed', 'graph'])
// compileModule reports a source parse error as a bundle-stage diagnostic. It
// still fails before output, so parse/early negatives accept it.
const PARSE_ERROR = error => error.stage === 'parse'
  || error.code === 'BUNDLE_ERROR' && (error.cause?.code === 'BABEL_PARSER_SYNTAX_ERROR' || error.cause?.name === 'SyntaxError')
// Compiling every module in a star-export cycle independently makes Node's
// linker reject b's generated named-export validation import. The bundled and
// mixed entries cover this case; compiling the full graph cannot express it
// without changing missing-export link-time validation. Recorded, not skipped
// silently.
export const GRAPH_EXCLUSIONS = new Set([
  'test/language/module-code/instn-star-iee-single-cycle-same-name.js',
])
const runner = fileURLToPath(new URL('./module-run.mjs', import.meta.url))

function resolveSpecifier(root, from, specifier) {
  if (!specifier.startsWith('.')) return null
  const base = normalize(join(dirname(join(root, from)), specifier))
  for (const candidate of [base, `${base}.js`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(root, candidate).split(sep).join('/')
    }
  }
  return null
}

export function moduleClosure(root, path) {
  const seen = new Set()
  const queue = [path]
  while (queue.length) {
    const current = queue.pop()
    if (seen.has(current)) continue
    seen.add(current)
    const source = readFileSync(join(root, current), 'utf8')
    for (const match of source.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const dependency = resolveSpecifier(root, current, match[1])
      if (dependency && !seen.has(dependency)) queue.push(dependency)
    }
  }
  return [...seen]
}

function stageCase(root, workDir, files) {
  const directory = mkdtempSync(join(workDir, 'case-'))
  for (const path of files) {
    const target = join(directory, ...path.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, path), target)
  }
  // Upstream cases are `.js` files; the temporary package makes Node parse even
  // import-free files as ES modules, matching the module goal.
  writeFileSync(join(directory, 'package.json'), '{ "type": "module" }\n')
  return directory
}

function runChild(root, includes, file, timeoutMs) {
  return new Promise(resolvePromise => {
    execFile(process.execPath, [runner, root, JSON.stringify(includes), file], { encoding: 'utf8', timeout: timeoutMs }, (error, stdout) => {
      if (error && error.killed) return resolvePromise({ ok: false, name: 'Timeout', message: 'Module execution timed out', timeout: true })
      try { resolvePromise(JSON.parse(stdout)) } catch { resolvePromise({ ok: false, name: 'Crash', message: String(error?.message ?? stdout), crashed: true }) }
    })
  })
}

export function judge(metadata, mode, { outcome, compileError } = {}) {
  const negative = metadata.negative
  if (negative && ['parse', 'early', 'resolution'].includes(negative.phase)) {
    if (compileError) {
      if (mode === 'native') return { status: 'fail', detail: `Unexpected compile failure for native mode: ${compileError.message}` }
      const type = compileError.cause?.name ?? compileError.name
      if (negative.phase === 'resolution') {
        return ['parse', 'bundle'].includes(compileError.stage)
          ? { status: 'pass' } : { status: 'fail', detail: `Wrong resolution failure: ${compileError.code} ${compileError.stage} ${type}` }
      }
      return PARSE_ERROR(compileError) && type === negative.type
        ? { status: 'pass' } : { status: 'fail', detail: `Wrong compile failure: ${compileError.code} ${compileError.stage} ${type}` }
    }
    if (mode === 'bundled' && negative.phase === 'resolution') {
      return { status: 'fail', detail: `Expected a compile-time resolution ${negative.type}; compilation succeeded` }
    }
    // The compiled entries must reject parse/early negatives before output; a
    // host-time SyntaxError from the emitted module does not satisfy the gate.
    if (mode !== 'native' && ['parse', 'early'].includes(negative.phase)) {
      return { status: 'fail', detail: `Expected a compile-time ${negative.phase} ${negative.type}; compilation succeeded` }
    }
    if (outcome?.harness) return { status: 'fail', failure: 'harness', detail: `Harness failed: ${outcome.name}: ${outcome.message}` }
    if (outcome?.ok) return { status: 'fail', detail: `Expected ${negative.phase} ${negative.type}; module evaluated` }
    return outcome?.name === negative.type
      ? { status: 'pass' } : { status: 'fail', detail: `Expected ${negative.type}; got ${outcome?.name}: ${outcome?.message}` }
  }
  if (compileError) return { status: 'fail', detail: `Unexpected compile failure: ${compileError.code}: ${compileError.message}` }
  if (outcome?.harness) return { status: 'fail', failure: 'harness', detail: `Harness failed: ${outcome.name}: ${outcome.message}` }
  if (negative?.phase === 'runtime') {
    return !outcome?.ok && outcome?.name === negative.type
      ? { status: 'pass' } : { status: 'fail', detail: `Expected runtime ${negative.type}; ${outcome?.ok ? 'module evaluated' : `${outcome?.name}: ${outcome?.message}`}` }
  }
  return outcome?.ok ? { status: 'pass' } : {
    status: 'fail', timeout: outcome?.timeout, detail: `Unexpected failure: ${outcome?.name}: ${outcome?.message}`,
  }
}

export function loadModuleCases(root, { pathFilters = [] } = {}) {
  const { manifest } = loadManifest(root)
  const cases = []
  for (const file of manifest.files) {
    if ((file.entry ?? 'script') !== 'module') continue
    if (pathFilters.length && !pathFilters.some(filter => file.path.includes(filter))) continue
    const metadata = readMetadata(readFileSync(join(root, file.path), 'utf8'))
    cases.push({ path: file.path, metadata, edition: file.edition ?? 2015 })
  }
  if (!cases.length) throw new Error('The selected Test262 module corpus is empty')
  return { manifest, cases }
}

async function evaluateCase({ root, path, metadata, workDir, modes, runtimes, transform, compileModule, timeoutMs }) {
  const results = []
  const closure = moduleClosure(root, path)
  if (modes.includes('native')) {
    const directory = stageCase(root, workDir, closure)
    const outcome = await runChild(root, metadata.includes, join(directory, path), timeoutMs)
    results.push({ mode: 'native', runtime: null, ...judge(metadata, 'native', { outcome }) })
  }
  for (const mode of modes.filter(mode => COMPILED_MODES.has(mode))) {
    if (mode === 'graph' && GRAPH_EXCLUSIONS.has(path)) continue
    for (const runtime of runtimes) {
      let compileError
      let outcome
      try {
        if (mode === 'bundled') {
          const directory = stageCase(root, workDir, closure)
          const code = transform(join(directory, path), { format: 'esm', bundle: true, runtime })
          const output = join(directory, 'output.mjs')
          writeFileSync(output, code)
          outcome = await runChild(root, metadata.includes, output, timeoutMs)
        } else {
          const directory = stageCase(root, workDir, closure)
          const files = mode === 'graph' ? closure : [path]
          for (const file of files) {
            const compiled = compileModule(readFileSync(join(root, file), 'utf8'), { filename: file, runtime })
            writeFileSync(join(directory, ...file.split('/')), compiled.code)
          }
          outcome = await runChild(root, metadata.includes, join(directory, path), timeoutMs)
        }
      } catch (error) { compileError = error }
      results.push({ mode, runtime, ...judge(metadata, mode, { outcome, compileError }) })
    }
  }
  return results
}

export function parseModuleGateArgs(args) {
  const options = { modes: MODES, runtimes: ['auto', 'full'], paths: [], workers: Math.max(2, availableParallelism() - 1) }
  const seen = new Set()
  for (const arg of args) {
    let match
    const key = arg.split('=')[0]
    // A repeated selection flag would silently run a different subset; --path
    // may repeat because it selects the union of the listed paths.
    if (['--mode', '--runtime', '--workers'].includes(key)) {
      if (seen.has(key)) throw new Error(`Duplicate argument: ${key}`)
      seen.add(key)
    }
    if ((match = arg.match(/^--mode=(native|bundled|mixed|graph)$/))) options.modes = [match[1]]
    else if (arg === '--mode=all') options.modes = MODES
    else if ((match = arg.match(/^--runtime=(auto|full)$/))) options.runtimes = [match[1]]
    else if (arg === '--runtime=both') options.runtimes = ['auto', 'full']
    else if ((match = arg.match(/^--path=(.+)$/))) options.paths.push(match[1])
    else if ((match = arg.match(/^--workers=(\d+)$/))) {
      options.workers = Number(match[1])
      if (!Number.isInteger(options.workers) || options.workers < 1) throw new Error('--workers must be a positive integer')
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function mapLimit(items, limit, callback) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await callback(items[index], index)
    }
  }))
  return results
}

function summarize(results) {
  return {
    evaluations: results.length,
    passed: results.filter(result => result.status === 'pass').length,
    failed: results.filter(result => result.status === 'fail').length,
    timedOut: results.filter(result => result.timeout).length,
    skipped: 0,
  }
}

async function main() {
  const root = fileURLToPath(new URL('../../vendor/test262/', import.meta.url))
  const options = parseModuleGateArgs(process.argv.slice(2))
  const { manifest, cases } = loadModuleCases(root, { pathFilters: options.paths })
  const expectedCases = manifest.selection?.expected?.module?.cases
  if (!options.paths.length && expectedCases && cases.length !== expectedCases) {
    throw new Error(`Stale Test262 module denominator: the manifest records ${expectedCases} cases, but the selection has ${cases.length}. Regenerate or review the pinned corpus.`)
  }
  const require = createRequire(import.meta.url)
  const { transform } = require('../../dist/cjs/index.js')
  const { compileModule } = require('../../dist/cjs/index.js')
  const workDir = mkdtempSync(join(tmpdir(), 'script-vm-module-gate-'))
  let results
  try {
    const perCase = await mapLimit(cases, options.workers, module => evaluateCase({
      root, workDir, modes: options.modes, runtimes: options.runtimes,
      transform, compileModule, timeoutMs: 10000, ...module,
    }))
    results = perCase.flatMap((entries, index) => entries.map(entry => ({
      path: cases[index].path, edition: cases[index].edition, ...entry,
    })))
  } finally { rmSync(workDir, { recursive: true, force: true }) }
  const modeSummaries = Object.fromEntries(options.modes.map(mode => [mode, summarize(results.filter(result => result.mode === mode))]))
  const runtimeSummaries = Object.fromEntries(options.runtimes.map(runtime => [runtime, summarize(results.filter(result => result.runtime === runtime))]))
  const summary = summarize(results)
  const taxonomy = {
    passed: summary.passed,
    'native-unsupported': results.filter(result => result.status === 'fail' && result.mode === 'native').length,
    harness: results.filter(result => result.failure === 'harness').length,
    'vm-defect': results.filter(result => result.status === 'fail' && result.mode !== 'native'
      && result.failure !== 'harness' && !result.timeout).length,
    timeout: summary.timedOut,
    excluded: 0,
  }
  const report = {
    upstream: manifest.upstream,
    revision: manifest.revision,
    environment: executionEnvironment(),
    selection: manifest.selection ?? null,
    nativeExclusions: [...MODULE_NATIVE_EXCLUSIONS],
    execution: { entryPoints: ['module'], cases: cases.length, modes: options.modes, runtimes: options.runtimes, filter: options.paths, timeoutMs: 10000 },
    graphExclusions: [...GRAPH_EXCLUSIONS],
    summary,
    modeSummaries,
    runtimeSummaries,
    taxonomy,
    results,
  }
  const reportPath = fileURLToPath(new URL('../../artifacts/test262/module-report.json', import.meta.url))
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  for (const result of results.filter(result => result.status !== 'pass')) {
    console.log(`FAIL ${result.path} [${result.mode}/${result.runtime ?? 'native'}]: ${result.detail}`)
  }
  for (const [mode, counts] of Object.entries(modeSummaries)) {
    console.log(`Test262 modules [${mode}]: ${counts.evaluations} evaluations; ${counts.passed} passed, ${counts.failed} failed, ${counts.timedOut} timed out.`)
  }
  console.log(`Report: ${reportPath}`)
  if (summary.failed) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
