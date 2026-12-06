import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { ES2015_FEATURES, OUT_OF_SCOPE_FEATURES } from './audit.mjs'
import { readMetadata } from './metadata.mjs'

// Non-gating Test262 audit for ES2015 module tests. Each case is imported
// natively first (the oracle), then compiled through the Node file API to a
// bundled ES module and imported in a separate Node process. Verdicts follow
// the script runner: parse and resolution negatives must fail at compile time,
// runtime negatives must throw the expected error, everything else must pass.

const MODULE_DIRS = ['test/language/module-code', 'test/language/import', 'test/language/export']
const UNSUPPORTED_FLAGS = new Set(['async', 'CanBlockIsTrue', 'CanBlockIsFalse', 'non-deterministic'])
const runner = fileURLToPath(new URL('./module-run.mjs', import.meta.url))

export function selectModuleCase(path, source, metadata) {
  if (!metadata.flags.includes('module')) return { exclude: 'not-module' }
  const flag = metadata.flags.find(name => UNSUPPORTED_FLAGS.has(name))
  if (flag) return { exclude: `flag:${flag}` }
  if (metadata.features.some(name => OUT_OF_SCOPE_FEATURES.has(name))) return { exclude: 'out-of-scope' }
  if (!metadata.features.every(name => ES2015_FEATURES.has(name))) return { exclude: 'post-es2015' }
  if (source.includes('$262')) return { exclude: 'host-$262' }
  return {}
}

function runChild(root, includes, file, timeoutMs) {
  return new Promise(resolvePromise => {
    execFile(process.execPath, [runner, root, JSON.stringify(includes), file], { encoding: 'utf8', timeout: timeoutMs }, (error, stdout) => {
      if (error && error.killed) return resolvePromise({ ok: false, timeout: true, name: 'Timeout', message: 'Module execution timed out' })
      try { resolvePromise(JSON.parse(stdout)) } catch { resolvePromise({ ok: false, crashed: true, name: 'Crash', message: String(error?.message ?? stdout) }) }
    })
  })
}

/** Compare one outcome with the case's expectation. Natively, parse and
 * resolution errors surface on import; the VM must reject such a case while
 * compiling (`compileError`), never by failing later at run time. */
export function judge(metadata, outcome, compileError, engine = 'native') {
  const negative = metadata.negative
  if (negative && ['parse', 'early', 'resolution'].includes(negative.phase)) {
    if (engine === 'vm' && !compileError) return { status: 'fail', detail: `Expected a compile-time ${negative.phase} ${negative.type}; compilation succeeded` }
    if (compileError) {
      const type = compileError.cause?.name ?? compileError.name
      const stageOk = negative.phase === 'resolution' ? ['parse', 'bundle'].includes(compileError.stage) : compileError.stage === 'parse'
      return stageOk && (negative.phase === 'resolution' || type === negative.type)
        ? { status: 'pass' } : { status: 'fail', detail: `Wrong compile failure: ${compileError.code} ${compileError.stage} ${type}` }
    }
    if (outcome.ok) return { status: 'fail', detail: `Expected ${negative.phase} ${negative.type}; module evaluated` }
    return outcome.name === negative.type ? { status: 'pass' } : { status: 'fail', detail: `Expected ${negative.type}; got ${outcome.name}: ${outcome.message}` }
  }
  if (compileError) return { status: 'fail', detail: `Unexpected compile failure: ${compileError.code}: ${compileError.message}` }
  if (outcome.harness) return { status: 'fail', detail: `Harness failed: ${outcome.name}: ${outcome.message}` }
  if (negative?.phase === 'runtime') {
    return !outcome.ok && outcome.name === negative.type ? { status: 'pass' } : { status: 'fail', detail: `Expected runtime ${negative.type}; ${outcome.ok ? 'module evaluated' : `${outcome.name}: ${outcome.message}`}` }
  }
  return outcome.ok ? { status: 'pass' } : { status: 'fail', timeout: outcome.timeout, detail: `Unexpected failure: ${outcome.name}: ${outcome.message}` }
}

export async function auditModuleCase({ root, caseRoot = root, path, metadata, transform, workDir, timeoutMs = 10000 }) {
  const file = join(caseRoot, path)
  const native = judge(metadata, await runChild(root, metadata.includes, file, timeoutMs))
  if (native.status !== 'pass') return { path, status: 'fail', engine: 'native', failure: 'native-oracle', detail: native.detail }
  let compileError
  let output
  try {
    output = join(mkdtempSync(join(workDir, 'case-')), 'output.mjs')
    writeFileSync(output, transform(file, { format: 'esm', bundle: true }))
  } catch (error) { compileError = error }
  const vmOutcome = compileError ? undefined : await runChild(root, metadata.includes, output, timeoutMs)
  const verdict = judge(metadata, vmOutcome, compileError, 'vm')
  return verdict.status === 'pass' ? { path, status: 'pass' } : { path, status: 'fail', engine: 'vm', failure: 'vm', ...verdict }
}

function walk(directory, files = []) {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, files)
    else if (name.endsWith('.js') && !name.includes('_FIXTURE')) files.push(path)
  }
  return files
}

export function collectModuleCases(root) {
  const cases = []
  const excluded = {}
  for (const dir of MODULE_DIRS) {
    if (!existsSync(join(root, dir))) continue
    for (const absolute of walk(join(root, dir))) {
      const path = relative(root, absolute).split(sep).join('/')
      const source = readFileSync(absolute, 'utf8')
      let metadata
      try { metadata = readMetadata(source) } catch { excluded.metadata = (excluded.metadata ?? 0) + 1; continue }
      const { exclude } = selectModuleCase(path, source, metadata)
      if (exclude) excluded[exclude] = (excluded[exclude] ?? 0) + 1
      else cases.push({ path, metadata })
    }
  }
  return { cases, excluded }
}

/** Upstream module tests are `.js` files outside any package scope, which
 * Node would load as CommonJS when they contain no import or export. Copy them
 * under a `"type": "module"` package so both the oracle and the bundler treat
 * every case and fixture as an ES module. */
export function stageModuleTree(root, workDir) {
  const caseRoot = join(workDir, 'cases')
  for (const dir of MODULE_DIRS) if (existsSync(join(root, dir))) cpSync(join(root, dir), join(caseRoot, dir), { recursive: true })
  writeFileSync(join(caseRoot, 'package.json'), '{ "type": "module" }\n')
  return caseRoot
}

export async function runModuleAudit({ root, cases, transform, workers = Math.max(2, availableParallelism() - 1) }) {
  const workDir = mkdtempSync(join(tmpdir(), 'script-vm-module-audit-'))
  const results = new Array(cases.length)
  let next = 0
  try {
    const caseRoot = stageModuleTree(root, workDir)
    await Promise.all(Array.from({ length: Math.min(workers, cases.length) }, async () => {
      while (next < cases.length) {
        const index = next++
        results[index] = await auditModuleCase({ root, caseRoot, ...cases[index], transform, workDir })
      }
    }))
  } finally { rmSync(workDir, { recursive: true, force: true }) }
  return results
}

export function parseModuleAuditArgs(args) {
  const options = { root: undefined, out: undefined, workers: Math.max(2, availableParallelism() - 1) }
  for (const arg of args) {
    const match = arg.match(/^--(root|out|workers)=(.+)$/)
    if (!match) throw new Error(`Unknown argument: ${arg}`)
    if (match[1] === 'root') options.root = resolve(match[2])
    else if (match[1] === 'out') options.out = resolve(match[2])
    else {
      options.workers = Number(match[2])
      if (!Number.isInteger(options.workers) || options.workers < 1) throw new Error('--workers must be a positive integer')
    }
  }
  if (!options.root) throw new Error('Usage: node scripts/test262/module-audit.mjs --root=<test262 checkout> [--out=<report.json>] [--workers=N]')
  if (!existsSync(join(options.root, 'harness', 'assert.js'))) throw new Error(`Not a Test262 checkout (missing harness/assert.js): ${options.root}`)
  return options
}

async function main() {
  const options = parseModuleAuditArgs(process.argv.slice(2))
  const { transform } = createRequire(import.meta.url)('../../dist/cjs/index.js')
  const { cases, excluded } = collectModuleCases(options.root)
  if (!cases.length) throw new Error('No Test262 module cases matched the ES2015 selection')
  const results = await runModuleAudit({ root: options.root, cases, transform, workers: options.workers })
  const count = predicate => results.filter(predicate).length
  const summary = {
    files: results.length, passed: count(result => result.status === 'pass'),
    vmFailures: count(result => result.failure === 'vm'), nativeOracleFailures: count(result => result.failure === 'native-oracle'),
  }
  const out = options.out ?? fileURLToPath(new URL('../../artifacts/test262/module-audit.json', import.meta.url))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify({ upstream: 'https://github.com/tc39/test262', root: options.root, excluded, summary, results }, null, 2)}\n`)
  console.log(`Test262 ES2015 module audit: ${summary.files} files; ${summary.passed} passed, ${summary.vmFailures} VM failures, ${summary.nativeOracleFailures} native-oracle failures.`)
  console.log(`Excluded files: ${JSON.stringify(excluded)}`)
  console.log(`Report: ${out}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message ?? error); process.exitCode = 1 })
}
