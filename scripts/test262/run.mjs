import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMetadata, variants } from './metadata.mjs'
import { runJobs } from './pool.mjs'

export function loadManifest(root) {
  const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'))
  const paths = new Set()
  for (const file of manifest.files) {
    const absolute = resolve(root, file.path)
    if (!absolute.startsWith(`${resolve(root)}${sep}`) || paths.has(file.path)) throw new Error(`Invalid or duplicate fixture path: ${file.path}`)
    paths.add(file.path)
    const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex')
    if (hash !== file.sha256) throw new Error(`Fixture integrity mismatch: ${file.path}`)
  }
  for (const required of ['LICENSE', 'harness/sta.js', 'harness/assert.js']) {
    if (!paths.has(required)) throw new Error(`Unpinned harness/license: ${required}`)
  }
  return { manifest, paths }
}

export function loadCorpus(root, { entries = ['script', 'async-script'], pathFilters = [] } = {}) {
  const { manifest, paths } = loadManifest(root)
  const jobs = []
  for (const file of manifest.files) {
    const entry = file.entry ?? (file.path.startsWith('test/') ? 'script' : 'harness')
    if (!entries.includes(entry)) continue
    if (pathFilters.length && !pathFilters.some(filter => file.path.includes(filter))) continue
    const metadata = readMetadata(readFileSync(resolve(root, file.path), 'utf8'))
    for (const include of metadata.includes) {
      if (!/^[\w.-]+\.js$/.test(include) || !paths.has(`harness/${include}`)) throw new Error(`Unpinned or invalid harness include: ${include}`)
    }
    for (const variant of variants(metadata)) {
      jobs.push({ root, path: file.path, entry, edition: file.edition ?? 2015, metadata, ...variant })
    }
  }
  if (!jobs.length) throw new Error('The selected Test262 corpus is empty')
  return { manifest, jobs }
}

export function summarize(results) {
  return {
    files: new Set(results.map(result => result.path)).size,
    variants: results.length,
    passed: results.filter(result => result.status === 'pass').length,
    failed: results.filter(result => result.status === 'fail').length,
    skipped: results.filter(result => result.status === 'skip').length,
    timedOut: results.filter(result => result.timeout).length,
  }
}

function groupSummaries(results, key) {
  const groups = {}
  for (const result of results) {
    const value = result[key]
    groups[value] = groups[value] ?? []
    groups[value].push(result)
  }
  return Object.fromEntries(Object.entries(groups).sort(([a], [b]) => String(a).localeCompare(String(b))).map(([value, group]) => [value, summarize(group)]))
}

export function failureTaxonomy(results) {
  const taxonomy = { passed: 0, 'native-unsupported': 0, 'spec-divergence': 0, 'vm-defect': 0, harness: 0, excluded: 0, timeout: 0 }
  for (const result of results) {
    if (result.status === 'pass') taxonomy.passed += 1
    else if (result.status === 'skip') {
      taxonomy[String(result.detail).startsWith('Unsupported') ? 'excluded' : 'spec-divergence'] += 1
    } else if (result.timeout) taxonomy.timeout += 1
    else if (result.workerError) taxonomy.harness += 1
    else if (result.engine === 'native') taxonomy['native-unsupported'] += 1
    else taxonomy['vm-defect'] += 1
  }
  return taxonomy
}

export function executionEnvironment() {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  return {
    compiler: manifest.version,
    node: process.versions.node,
    v8: process.versions.v8,
    unicode: process.versions.unicode ?? null,
    icu: process.versions.icu ?? null,
    platform: process.platform,
    arch: process.arch,
    engines: '>=20',
  }
}

export function runtimeModes(args = []) {
  if (!args.length || args.length === 1 && args[0] === '--runtime=both') return ['auto', 'full']
  if (args.length === 1 && /^--runtime=(auto|full)$/.test(args[0])) return [args[0].split('=')[1]]
  throw new Error('Usage: node scripts/test262/run.mjs [--runtime=auto|full|both] [--path=<substring>]')
}

function selectionPaths(args) {
  const paths = []
  for (const arg of args) {
    if (arg.startsWith('--runtime=')) continue
    const match = arg.match(/^--path=(.+)$/)
    if (!match) throw new Error(`Unknown argument: ${arg}`)
    paths.push(match[1])
  }
  return paths
}

/**
 * A shrunken or mislabeled selection must fail instead of reporting a
 * trivially green run. Focused local reruns (`--path`) are exempt because the
 * report records their filter, and release correspondence rejects filtered
 * reports separately.
 */
export function assertDenominators(manifest, jobs, pathFilters = []) {
  const expected = manifest.selection?.expected
  if (pathFilters.length || !expected) return
  for (const entry of ['script', 'async-script']) {
    const counts = expected[entry]
    if (!counts) continue
    const selected = jobs.filter(job => job.entry === entry)
    const files = new Set(selected.map(job => job.path)).size
    if (files !== counts.files || selected.length !== counts.variants) {
      throw new Error(`Stale Test262 denominator for ${entry}: the manifest records ${counts.files} files / ${counts.variants} variants, but the selection has ${files} / ${selected.length}. Regenerate or review the pinned corpus.`)
    }
  }
}

async function main() {
  const root = fileURLToPath(new URL('../../vendor/test262/', import.meta.url))
  const args = process.argv.slice(2)
  const runtimes = runtimeModes(args.filter(arg => arg.startsWith('--runtime=')))
  const pathFilters = selectionPaths(args)
  const { manifest, jobs } = loadCorpus(root, { pathFilters })
  assertDenominators(manifest, jobs, pathFilters)
  const entryPoints = [...new Set(jobs.map(job => job.entry))].sort()
  // One worker per spare CPU keeps the full selection within CI time limits.
  // Each script still has a one-second execution limit; the wall-clock deadline
  // only absorbs scheduling and garbage-collection pauses on busy CI runners.
  const results = await runJobs(runtimes.flatMap(runtime => jobs.map(job => ({ ...job, runtime }))), {
    workers: Math.max(2, availableParallelism() - 1), timeoutMs: 30000, recycleAfter: 500,
  })
  const summary = summarize(results)
  const runtimeSummaries = Object.fromEntries(runtimes.map(runtime => [runtime, summarize(results.filter(result => result.runtime === runtime))]))
  const report = {
    upstream: manifest.upstream,
    revision: manifest.revision,
    environment: executionEnvironment(),
    selection: manifest.selection ?? null,
    execution: {
      entryPoints,
      runtimes,
      filter: pathFilters,
      timeouts: { perScriptMs: 1000, perVariantMs: 30000 },
    },
    summary,
    runtimeSummaries,
    entrySummaries: groupSummaries(results, 'entry'),
    editionSummaries: groupSummaries(results, 'edition'),
    taxonomy: failureTaxonomy(results),
    results: results.map(({ root: _root, ...result }) => result),
  }
  const reportPath = fileURLToPath(new URL('../../artifacts/test262/report.json', import.meta.url))
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  for (const result of results.filter(result => result.status !== 'pass')) {
    console.log(`${result.status.toUpperCase()} ${result.path} [${result.entry}/${result.mode}/${result.runtime}] ${result.engine ?? ''}: ${result.detail}`)
  }
  for (const [runtime, counts] of Object.entries(runtimeSummaries)) {
    console.log(`Test262 ${manifest.revision} [${runtime}]: ${counts.files} files, ${counts.variants} variants; ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped, ${counts.timedOut} timed out.`)
  }
  for (const [edition, counts] of Object.entries(report.editionSummaries)) {
    console.log(`  ES${edition}: ${counts.files} files, ${counts.variants} variants; ${counts.passed} passed, ${counts.failed} failed.`)
  }
  console.log(`Report: ${reportPath}`)
  // The committed selection has no allowed failures or skips.
  if (summary.failed || summary.skipped) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
