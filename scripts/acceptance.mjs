// Production acceptance for issue #73. Packs the current build, installs the
// tarball in a clean consumer, runs the representative fixture through every
// public entry point, compares results with the native control, records
// performance and size metrics, and runs the bundler and browser matrices.
//
// Usage:
//   pnpm test:acceptance
//   pnpm test:acceptance -- --browsers=chromium,firefox,webkit --require-gates
//   pnpm test:acceptance -- --node-only
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir, cpus, totalmem, platform, arch, release } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { runBrowserMatrix } from './acceptance/browser.mjs'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOSTS = {
  vite: '8.3.2',
  rollup: '4.68.8',
  webpack: '5.113.0',
  '@rspack/core': '2.3.3',
  esbuild: '0.28.2',
}
const BABEL = '7.29.17'
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'"
const FULL_EXPECTED = JSON.parse(readFileSync(join(repository, 'examples', 'acceptance-app', 'expected.json'), 'utf8'))
const STANDALONE_EXPECTED = JSON.parse(readFileSync(join(repository, 'examples', 'acceptance-app', 'expected-standalone.json'), 'utf8'))

function parseArguments(argv) {
  const options = {
    browsers: ['chromium'],
    bundlers: true,
    browser: true,
    e2e: true,
    requireGates: false,
    repeats: 5,
    out: join(repository, 'artifacts', 'acceptance.json'),
  }
  for (const [index, argument] of argv.entries()) {
    // `pnpm test:acceptance -- --flag` forwards the separator itself.
    if (argument === '--' && index === 0) continue
    if (argument === '--node-only') {
      options.bundlers = false
      options.browser = false
      options.e2e = false
    } else if (argument === '--skip-bundlers') options.bundlers = false
    else if (argument === '--skip-browser') options.browser = false
    else if (argument === '--skip-e2e') options.e2e = false
    else if (argument === '--require-gates') options.requireGates = true
    else if (argument.startsWith('--browsers=')) options.browsers = argument.slice('--browsers='.length).split(',').filter(Boolean)
    else if (argument.startsWith('--repeats=')) options.repeats = Number(argument.slice('--repeats='.length))
    else if (argument.startsWith('--out=')) options.out = resolve(repository, argument.slice('--out='.length))
    else throw new Error(`Unknown argument: ${argument}`)
  }
  if (!Number.isInteger(options.repeats) || options.repeats < 1) throw new Error('--repeats must be a positive integer')
  if (!options.browsers.length) throw new Error('--browsers must list at least one engine')
  return options
}

const options = parseArguments(process.argv.slice(2))
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'script-vm-acceptance-')))
const consumer = join(temporary, 'consumer')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const environment = {
  ...process.env,
  NODE_PATH: '',
  npm_config_cache: process.env.SCRIPT_VM_NPM_CACHE || join(temporary, 'npm-cache'),
  npm_config_update_notifier: 'false',
  npm_config_registry: process.env.npm_config_registry || 'https://registry.npmjs.org',
}

function run(command, args, settings = {}) {
  return new Promise((resolveRun, reject) => {
    const started = performance.now()
    const child = spawn(command, args, {
      cwd: settings.cwd ?? repository,
      env: { ...environment, ...settings.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), settings.timeout ?? 300_000)
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', code => {
      clearTimeout(timer)
      const milliseconds = performance.now() - started
      if (code === 0 || settings.allowFailure) resolveRun({ code, stdout, stderr, milliseconds })
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}\n${stdout}\n${stderr}`))
    })
  })
}

function lastJson(text) {
  const line = text.trim().split('\n').filter(Boolean).pop()
  try {
    return JSON.parse(line)
  } catch (error) {
    throw new Error(`Expected a JSON line, received:\n${text}`, { cause: error })
  }
}

function identical(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected)
}

function expectResult(label, actual, expected) {
  if (!identical(actual, expected)) {
    throw new Error(`${label} result differs from the native fixture.\nactual:   ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`)
  }
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const pick = fraction => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]
  return {
    samples: sorted.length,
    values: sorted.map(value => Number(value.toFixed(3))),
    min: Number(sorted[0].toFixed(3)),
    median: Number(pick(0.5).toFixed(3)),
    p90: Number(pick(0.9).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

function digest(path) {
  const buffer = readFileSync(path)
  return { bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') }
}

async function main() {
  if (!existsSync(join(repository, 'dist', 'cjs', 'index.js'))) {
    throw new Error('dist/ is missing. Run `pnpm build` before the acceptance check.')
  }
  const startedAt = performance.now()
  console.log('[acceptance] Packing the current build.')
  const [packed] = JSON.parse((await run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], { cwd: repository })).stdout)
  const tarball = join(temporary, packed.filename)
  const tarballDigest = digest(tarball)
  const packageManifest = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'))

  mkdirSync(consumer, { recursive: true })
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'script-vm-acceptance-consumer', private: true, type: 'module' }, null, 2))
  cpSync(realpathSync(join(repository, 'examples', 'acceptance-app')), join(consumer, 'app'), { recursive: true })
  for (const file of ['driver.mjs', 'execute.mjs', 'hosts.mjs']) {
    cpSync(join(repository, 'scripts', 'acceptance', file), join(consumer, file))
  }

  const install = [tarball, `esbuild@${HOSTS.esbuild}`, `@babel/core@${BABEL}`]
  if (options.bundlers) {
    for (const [name, version] of Object.entries(HOSTS)) {
      if (name !== 'esbuild') install.push(`${name}@${version}`)
    }
  }
  console.log(`[acceptance] Installing the tarball in a clean consumer${options.bundlers ? ' with five host bundlers' : ''}.`)
  const installResult = await run(npm, ['install', ...install, '--no-audit', '--no-fund'], { cwd: consumer, timeout: 900_000 })

  console.log('[acceptance] Compiling through the source, file, module and Babel APIs.')
  const driver = lastJson((await run(process.execPath, [join(consumer, 'driver.mjs')], {
    cwd: consumer,
    env: { ACCEPTANCE_APP: join(consumer, 'app'), ACCEPTANCE_OUT: join(consumer, 'out') },
    timeout: 300_000,
  })).stdout)

  console.log('[acceptance] Compiling through the installed CLI.')
  const cliOutput = join(consumer, 'out', 'cli', 'main.mjs')
  mkdirSync(dirname(cliOutput), { recursive: true })
  const cli = await run(process.execPath, [
    join(consumer, 'node_modules', '@momeak', 'script-vm-next', 'dist', 'cli.js'),
    join(consumer, 'app', 'src', 'main.mjs'), '-o', cliOutput, '-f', 'esm',
  ], { cwd: consumer })

  const execute = async (file, mode = 'default', repeats = 200) => {
    const result = await run(process.execPath, [join(consumer, 'execute.mjs'), file, mode, String(repeats)], { cwd: consumer, timeout: 60_000 })
    return { ...lastJson(result.stdout), wallMs: Number(result.milliseconds.toFixed(3)) }
  }
  const executeCheck = async (label, file, mode, expected) => {
    const execution = await execute(file, mode)
    expectResult(label, execution.result, expected)
    return execution
  }

  const app = join(consumer, 'app')
  const outputs = {
    source: join(consumer, 'out', 'source', 'source-case.mjs'),
    file: join(consumer, 'out', 'file', 'main.mjs'),
    fileFull: join(consumer, 'out', 'file', 'main.full.mjs'),
    stripped: join(consumer, 'out', 'file', 'main.stripped.mjs'),
    notice: join(consumer, 'out', 'file', 'main.notice.mjs'),
    minified: join(consumer, 'out', 'min', 'main.min.mjs'),
    es2020: join(consumer, 'out', 'file', 'main.es2020.mjs'),
    es2025: join(consumer, 'out', 'file', 'main.es2025.mjs'),
    module: join(consumer, 'out', 'module', 'main.mjs'),
    babel: join(consumer, 'out', 'babel', 'module-case.mjs'),
    cli: cliOutput,
    native: join(app, 'src', 'main.mjs'),
    nativeBundle: join(consumer, 'out', 'native', 'app.mjs'),
  }

  console.log('[acceptance] Executing every compiled entry against the native control.')
  const executions = {}
  for (const [label, file, expected] of [
    ['source API', outputs.source, STANDALONE_EXPECTED],
    ['file API', outputs.file, FULL_EXPECTED],
    ['file API full runtime', outputs.fileFull, FULL_EXPECTED],
    ['file API stripped metadata', outputs.stripped, FULL_EXPECTED],
    ['file API AI notice', outputs.notice, FULL_EXPECTED],
    ['file API minified', outputs.minified, FULL_EXPECTED],
    ['file API ES2020 target', outputs.es2020, FULL_EXPECTED],
    ['file API ES2025 target', outputs.es2025, FULL_EXPECTED],
    ['module API shared runtime', outputs.module, FULL_EXPECTED],
    ['Babel plugin', outputs.babel, STANDALONE_EXPECTED],
    ['CLI', outputs.cli, FULL_EXPECTED],
  ]) {
    const mode = label === 'source API' ? 'global' : 'default'
    executions[label] = await executeCheck(label, file, mode, expected)
  }
  const nativeControl = await run(process.execPath, [join(app, 'native.mjs')], { cwd: app })
  expectResult('native control', JSON.parse(nativeControl.stdout.trim()), FULL_EXPECTED)
  executions.native = await executeCheck('native entry', outputs.native, 'default', FULL_EXPECTED)

  // Cold start and hot execution: repeat in fresh processes and report
  // quantiles, not a single best-case number.
  console.log(`[acceptance] Sampling cold start and hot execution (${options.repeats} repetitions).`)
  const cold = { native: [], vm: [] }
  const hot = { native: [], vm: [] }
  const hotSamples = { native: [], vm: [] }
  for (let index = 0; index < options.repeats; index += 1) {
    cold.native.push(await executeCheck('native cold start', outputs.native, 'default', FULL_EXPECTED))
    cold.vm.push(await executeCheck('VM cold start', outputs.file, 'default', FULL_EXPECTED))
    const nativeHot = await execute(outputs.native, 'hot', 500)
    const vmHot = await execute(outputs.file, 'hot', 500)
    expectResult('native hot compute', nativeHot.result ?? nativeHot.hot.result, FULL_EXPECTED.summary)
    expectResult('VM hot compute', vmHot.result ?? vmHot.hot.result, FULL_EXPECTED.summary)
    hotSamples.native.push(nativeHot)
    hotSamples.vm.push(vmHot)
    hot.native.push(nativeHot.hot.perCallMs)
    hot.vm.push(vmHot.hot.perCallMs)
  }
  const coldSummary = {
    native: summarize(cold.native.map(sample => sample.wallMs)),
    vm: summarize(cold.vm.map(sample => sample.wallMs)),
  }
  const hotSummary = { native: summarize(hot.native), vm: summarize(hot.vm) }
  const memory = await execute(outputs.file, 'default')
  const nativeMemory = await execute(outputs.native, 'default')
  const vmPeakRss = Math.max(memory.maxRss, ...cold.vm.map(sample => sample.maxRss), ...hotSamples.vm.map(sample => sample.maxRss))
  const nativePeakRss = Math.max(nativeMemory.maxRss, ...cold.native.map(sample => sample.maxRss), ...hotSamples.native.map(sample => sample.maxRss))

  let bundlers = null
  if (options.bundlers) {
    console.log('[acceptance] Building the fixture with all five host bundlers.')
    bundlers = lastJson((await run(process.execPath, [join(consumer, 'hosts.mjs')], { cwd: consumer, timeout: 1_200_000 })).stdout)
    if (bundlers.length !== Object.keys(HOSTS).length) throw new Error(`Expected ${Object.keys(HOSTS).length} bundler reports, received ${bundlers.length}`)
    for (const row of bundlers) {
      if (row.native.bytecode !== 0) throw new Error(`${row.host} native build contains bytecode metadata`)
      if (row.entry.bytecode < 1) throw new Error(`${row.host} entry build has no bytecode`)
      if (row.module.bytecode < 7) throw new Error(`${row.host} per-module build virtualizes only ${row.module.bytecode}/7 modules`)
      expectResult(`${row.host} native build`, row.native.result, FULL_EXPECTED)
      expectResult(`${row.host} entry build`, row.entry.result, FULL_EXPECTED)
      expectResult(`${row.host} per-module build`, row.module.result, FULL_EXPECTED)
    }
  }

  let browser = null
  if (options.browser) {
    console.log(`[acceptance] Running the compiled graph in ${options.browsers.join(', ')}.`)
    browser = await runBrowserMatrix({
      directory: join(consumer, 'out', 'module'),
      expected: FULL_EXPECTED,
      browsers: options.browsers,
    })
  }

  let hmr = null
  if (options.e2e) {
    console.log('[acceptance] Running the Vite HMR browser regression.')
    const runHmr = await run(pnpm, ['exec', 'playwright', 'test', 'demo/e2e/plugin-hmr.spec.ts', '--project=chromium', '--reporter=json'], {
      cwd: repository, timeout: 300_000, allowFailure: true,
    })
    let stats
    try {
      const report = JSON.parse(runHmr.stdout.slice(runHmr.stdout.indexOf('{')))
      stats = report.stats
    } catch {
      stats = null
    }
    const passed = runHmr.code === 0 && Boolean(stats) && stats.unexpected === 0 && stats.expected > 0
    hmr = {
      passed,
      milliseconds: Number(runHmr.milliseconds.toFixed(3)),
      expected: stats?.expected ?? null,
      unexpected: stats?.unexpected ?? null,
      spec: 'demo/e2e/plugin-hmr.spec.ts',
      ...(passed ? {} : { stderr: runHmr.stderr.slice(-2000), stdout: runHmr.stdout.slice(-2000) }),
    }
    if (!passed) throw new Error(`Vite HMR regression failed:\n${runHmr.stdout}\n${runHmr.stderr}`)
  }

  // Release correspondence: when required, the committed gate reports must
  // name this compiler version and revision, cover the full promised selection,
  // and pass with no failures or skips.
  let gates = null
  const gatePaths = {
    test262: join(repository, 'artifacts', 'test262', 'report.json'),
    modules: join(repository, 'artifacts', 'test262', 'module-report.json'),
  }
  let vendorRevision = null
  const vendorManifest = join(repository, 'vendor', 'test262', 'manifest.json')
  if (existsSync(vendorManifest)) {
    vendorRevision = JSON.parse(readFileSync(vendorManifest, 'utf8')).revision ?? null
  }
  if (Object.values(gatePaths).some(path => existsSync(path))) {
    gates = {}
    for (const [name, path] of Object.entries(gatePaths)) {
      if (!existsSync(path)) {
        gates[name] = { present: false }
        continue
      }
      const report = JSON.parse(readFileSync(path, 'utf8'))
      const summary = report.summary ?? {}
      gates[name] = {
        present: true,
        compiler: report.environment?.compiler ?? null,
        revision: report.revision ?? null,
        node: report.environment?.node ?? null,
        entryPoints: report.execution?.entryPoints ?? null,
        modes: report.execution?.modes ?? null,
        runtimes: report.execution?.runtimes ?? null,
        filter: report.execution?.filter ?? null,
        cases: report.execution?.cases ?? null,
        graphExcluded: report.graphExclusions?.length ?? null,
        expected: report.selection?.expected ?? null,
        files: summary.files ?? null,
        variants: summary.variants ?? null,
        evaluations: summary.evaluations ?? null,
        failures: summary.failed ?? null,
        skipped: summary.skipped ?? null,
        timedOut: summary.timedOut ?? null,
      }
    }
  }
  if (options.requireGates) {
    if (!gates) throw new Error('Required Test262 gate reports are missing')
    const includesAll = (values, required) => Array.isArray(values) && required.every(value => values.includes(value))
    for (const [name, gate] of Object.entries(gates)) {
      if (!gate.present) throw new Error(`Required ${name} gate report is missing`)
      if (gate.compiler !== packageManifest.version) {
        throw new Error(`${name} gate report is for compiler ${gate.compiler}, expected ${packageManifest.version}`)
      }
      if (gate.revision !== vendorRevision) {
        throw new Error(`${name} gate report is for revision ${gate.revision}, expected ${vendorRevision}`)
      }
      if (!Array.isArray(gate.filter) || gate.filter.length) {
        throw new Error(`${name} gate report is a focused rerun: ${JSON.stringify(gate.filter)}`)
      }
      if (gate.failures !== 0 || gate.skipped !== 0 || gate.timedOut !== 0) {
        throw new Error(`${name} gate report is not green: ${JSON.stringify(gate)}`)
      }
      if (name === 'test262') {
        if (!includesAll(gate.entryPoints, ['script', 'async-script'])) {
          throw new Error(`test262 gate report did not run both script entries: ${JSON.stringify(gate.entryPoints)}`)
        }
        if (!includesAll(gate.runtimes, ['auto', 'full'])) {
          throw new Error(`test262 gate report did not run both runtimes: ${JSON.stringify(gate.runtimes)}`)
        }
        const expected = gate.expected
        const files = (expected?.script?.files ?? 0) + (expected?.['async-script']?.files ?? 0)
        // The recorded denominators are per runtime; the summary counts every
        // execution, so it must match the denominators times the runtimes run.
        const variants = ((expected?.script?.variants ?? 0) + (expected?.['async-script']?.variants ?? 0)) * gate.runtimes.length
        if (!files || gate.files !== files || gate.variants !== variants) {
          throw new Error(`test262 gate report does not match its recorded denominators: ${gate.files}/${gate.variants} vs ${files}/${variants}`)
        }
      } else if (name === 'modules') {
        if (!includesAll(gate.modes, ['native', 'bundled', 'mixed', 'graph'])) {
          throw new Error(`module gate report did not run every mode: ${JSON.stringify(gate.modes)}`)
        }
        if (!includesAll(gate.runtimes, ['auto', 'full'])) {
          throw new Error(`module gate report did not run both runtimes: ${JSON.stringify(gate.runtimes)}`)
        }
        const cases = gate.expected?.module?.cases ?? 0
        const evaluations = cases * 7 - (gate.graphExcluded ?? 0) * 2
        if (!cases || gate.cases !== cases || gate.evaluations !== evaluations) {
          throw new Error(`module gate report does not match its recorded denominators: ${gate.cases}/${gate.evaluations} vs ${cases}/${evaluations}`)
        }
      }
    }
  }

  // Budgets are regression ceilings for this representative project, not
  // performance claims. They leave room for CI scheduling noise while still
  // failing a release that doubles size, memory or latency.
  const budgets = []
  const checkBudget = (name, actual, limit, unit, comparator = '<=', enabled = true) => {
    const pass = !enabled || (comparator === '<=' ? actual <= limit
      : comparator === '===' ? actual === limit
        : comparator === '>' ? actual > limit
          : false)
    budgets.push({ name, actual: enabled ? actual : null, limit, unit, comparator, pass, skipped: !enabled })
  }
  checkBudget('fileCompileMedianMs', driver.file.median, 10_000, 'ms')
  checkBudget('moduleGraphCompileMedianMs', driver.module.median, 10_000, 'ms')
  checkBudget('coldStartVmMedianMs', coldSummary.vm.median, 3_000, 'ms')
  checkBudget('hotComputeVmMedianMs', hotSummary.vm.median, 25, 'ms')
  checkBudget('vmPeakRssBytes', vmPeakRss, 512 * 1024 * 1024, 'bytes')
  checkBudget('fileBundleBytes', driver.file.bytes, 2_000_000, 'bytes')
  checkBudget('moduleGraphBytes', driver.module.totalBytes, 2_000_000, 'bytes')
  checkBudget('gzipRatio', Number((driver.file.gzip / driver.file.bytes).toFixed(4)), 0.5, 'ratio')
  checkBudget('sharedRuntimeCopies', driver.module.runtime.interpreters, 1, 'interpreter', '===')
  checkBudget('lazyChunkBytecode', driver.module.lazy.bytecode, 0, 'instructions', '>')
  checkBudget('bundlerHosts', bundlers ? bundlers.length : 0, Object.keys(HOSTS).length, 'hosts', '===', options.bundlers)
  checkBudget('browserEngines', browser ? browser.report.length : 0, options.browsers.length, 'engines', '===', options.browser)
  const failures = budgets.filter(item => !item.pass)
  const gaps = [...driver.gaps]
  const status = failures.length ? 'failed' : gaps.length ? 'passed-with-documented-gaps' : 'passed'

  const report = {
    schema: 'script-vm-acceptance/v1',
    generatedAt: new Date().toISOString(),
    status,
    durationMs: Number((performance.now() - startedAt).toFixed(3)),
    environment: {
      node: process.version,
      v8: process.versions.v8,
      platform: platform(),
      arch: arch(),
      release: release(),
      cpu: cpus()[0]?.model ?? 'unknown',
      cores: cpus().length,
      totalMemoryBytes: totalmem(),
      toolchain: {
        babel: BABEL,
        bundlers: options.bundlers ? { ...HOSTS } : null,
      },
    },
    package: {
      name: packageManifest.name,
      version: packageManifest.version,
      tarball: { filename: packed.filename, ...tarballDigest, files: packed.files?.length ?? packed.entryCount ?? null },
      installMs: Number(installResult.milliseconds.toFixed(3)),
    },
    entries: {
      source: driver.source,
      file: driver.file,
      module: driver.module,
      babel: driver.babel,
      cli: { milliseconds: Number(cli.milliseconds.toFixed(3)), file: cliOutput, bytes: statSync(cliOutput).size },
      native: driver.native,
    },
    executions,
    perf: {
      coldStart: coldSummary,
      hotCompute: hotSummary,
      peakRss: { vm: vmPeakRss, native: nativePeakRss },
      sizes: {
        file: { bytes: driver.file.bytes, gzip: driver.file.gzip, brotli: driver.file.brotli },
        minified: { bytes: driver.file.minified.bytes, gzip: driver.file.minified.gzip, brotli: driver.file.minified.brotli },
        moduleGraph: { bytes: driver.module.totalBytes, runtime: driver.module.runtime.bytes, modules: driver.module.totalBytes - driver.module.runtime.bytes },
        nativeBundle: { bytes: driver.native.bytes, gzip: driver.native.gzip, brotli: driver.native.brotli },
      },
      sharedRuntime: {
        modules: Object.keys(driver.module.modules).length,
        interpreterCopies: driver.module.runtime.interpreters,
        reuseRatio: Object.keys(driver.module.modules).length / driver.module.runtime.interpreters,
      },
      bundlers: bundlers?.map(row => ({
        host: row.host,
        native: { milliseconds: row.native.milliseconds, bytes: row.native.bytes },
        entry: { milliseconds: row.entry.milliseconds, bytes: row.entry.bytes, bytecode: row.entry.bytecode },
        module: { milliseconds: row.module.milliseconds, bytes: row.module.bytes, bytecode: row.module.bytecode },
      })) ?? null,
    },
    behaviors: {
      minification: { passed: true, file: driver.file.minified.file },
      cacheInvalidation: { passed: Boolean(browser), detail: 'versioned module URL executed after a fresh navigation' },
      hmr,
      relocation: {
        passed: true,
        detail: browser
          ? 'file API output executed from a directory outside the source tree; browser pages served under /deploy/v1 and /deploy/v2'
          : 'file API output executed from a directory outside the source tree',
      },
      csp: { passed: Boolean(browser), policy: CSP },
      sourceMaps: {
        passed: true,
        file: driver.file.sourceMap,
        babel: { mapped: driver.babel.mapped },
        note: 'Maps cover bytecode instruction starts; interpreter frames are intentionally unmapped (documented compatibility boundary).',
      },
      releaseMetadata: {
        passed: true,
        stripMetadata: driver.file.stripped.file,
        aiNotice: driver.file.notice.header,
        absoluteSourcePathsInStrippedOutput: false,
      },
      diagnostics: driver.source.diagnostic,
      deploymentTargets: driver.file.targets,
      identicalRuntimeBytecode: driver.checks.identicalRuntimeBytecode,
    },
    bundlers,
    browser: browser ? { report: browser.report, requests: browser.requests.length } : null,
    gates,
    budgets,
    gaps,
    checks: driver.checks,
    driver,
  }

  mkdirSync(dirname(options.out), { recursive: true })
  writeFileSync(options.out, `${JSON.stringify(report, (key, value) => (
    typeof value === 'string' ? value.split(temporary).join('<temp>') : value
  ), 2)}\n`)
  console.log(`[acceptance] ${status}: ${budgets.filter(item => item.pass).length}/${budgets.length} budgets passed.`)
  console.log(`[acceptance] cold start native ${coldSummary.native.median} ms / VM ${coldSummary.vm.median} ms; hot compute native ${hotSummary.native.median} ms / VM ${hotSummary.vm.median} ms per call.`)
  console.log(`[acceptance] file bundle ${driver.file.bytes} B (gzip ${driver.file.gzip} B), shared runtime ${driver.module.runtime.bytes} B for ${Object.keys(driver.module.modules).length} modules.`)
  console.log(`[acceptance] Report: ${options.out}`)
  for (const gap of gaps) console.log(`[acceptance] Documented gap: ${gap}`)
  if (failures.length) {
    for (const failure of failures) console.error(`[acceptance] Budget exceeded: ${failure.name} ${failure.actual} ${failure.unit} (limit ${failure.comparator} ${failure.limit})`)
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error(`[acceptance] Failed: ${error.stack ?? error}`)
  process.exitCode = 1
}).finally(() => {
  if (process.env.ACCEPTANCE_KEEP) console.error(`[acceptance] Kept temporary consumer: ${temporary}`)
  else rmSync(temporary, { recursive: true, force: true })
})
