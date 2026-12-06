import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readMetadata, variants } from './test262/metadata.mjs'
import { executeVariant } from './test262/execute.mjs'
import { runJobs } from './test262/pool.mjs'
import { loadCorpus, runtimeModes, summarize } from './test262/run.mjs'
import { buildAuditReport, classifyDependency, collectAuditJobs, parseAuditArgs, selectAuditCase } from './test262/audit.mjs'

const metadata = (body = '') => readMetadata(`/*---\n${body}\n---*/\n`)
const compile = source => {
  try { new vm.Script(source) } catch (cause) {
    throw Object.assign(new Error(cause.message), { code: 'SYNTAX_ERROR', stage: 'parse', cause })
  }
  return { code: source }
}
const run = overrides => executeVariant({
  source: 'if (2 + 2 !== 4) throw new Error("assertion failed")', filename: 'fixture.js',
  metadata: metadata(), mode: 'sloppy', harness: [], compile, ...overrides,
})

test('reads execution YAML without interpreting descriptive block text as metadata', () => {
  const result = metadata(`description: >\n  flags: [async]\nflags: [onlyStrict, generated] # comment\nincludes:\n  - compareArray.js\nfeatures:\n  - 'arrow-function'\nnegative:\n  phase: runtime\n  type: TypeError`)
  assert.deepEqual(result, { flags: ['onlyStrict', 'generated'], includes: ['compareArray.js'], features: ['arrow-function'], negative: { phase: 'runtime', type: 'TypeError' } })
})

test('rejects missing, duplicated, conflicting, and malformed execution metadata', () => {
  for (const body of ['flags: [onlyStrict, noStrict]', 'flags: [raw, onlyStrict]', 'flags: [raw]\nincludes: [assert.js]', 'flags: []\nflags: []', 'includes: *alias', 'negative:\n  phase: runtime', 'negative:\n  phase: invalid\n  type: TypeError']) {
    assert.throws(() => metadata(body))
  }
  assert.throws(() => readMetadata('var x = 1;'), /frontmatter/)
})

test('schedules strict and sloppy variants, respecting onlyStrict/noStrict/raw', () => {
  assert.deepEqual(variants(metadata()), [{ mode: 'sloppy' }, { mode: 'strict' }])
  assert.deepEqual(variants(metadata('flags: [onlyStrict]')), [{ mode: 'strict' }])
  assert.deepEqual(variants(metadata('flags: [noStrict]')), [{ mode: 'sloppy' }])
  assert.deepEqual(variants(metadata('flags: [raw]')), [{ mode: 'raw' }])
  for (const flag of ['async', 'module', 'future-unknown-flag', 'CanBlockIsTrue']) assert.match(variants(metadata(`flags: [${flag}]`))[0].skip, /Unsupported/)
  assert.match(variants(metadata('negative:\n  phase: resolution\n  type: SyntaxError'))[0].skip, /resolution/)
})

test('runs both native assertions and the emitted program', () => {
  assert.equal(run().status, 'pass')
  const result = run({ compile: () => ({ code: 'throw new Error("VM mismatch")' }) })
  assert.equal(result.status, 'fail')
  assert.equal(result.engine, 'vm')
  assert.match(result.detail, /VM mismatch/)
  assert.equal(run({ source: 'throw new Error("bad oracle")' }).engine, 'native')
})

test('strict transformation applies to the actual compiled input', () => {
  let seen
  assert.equal(run({ mode: 'strict', compile: source => { seen = source; return compile(source) } }).status, 'pass')
  assert.match(seen, /^"use strict";/)
})

test('passes each selected runtime explicitly to the compiler', () => {
  for (const runtime of ['auto', 'full']) {
    let options
    assert.equal(run({ runtime, compile: (source, received) => { options = received; return compile(source) } }).status, 'pass')
    assert.deepEqual(options, { filename: 'fixture.js', runtime })
  }
})

test('runs both runtime modes by default and rejects misspelled or duplicate selections', () => {
  assert.deepEqual(runtimeModes(), ['auto', 'full'])
  assert.deepEqual(runtimeModes(['--runtime=both']), ['auto', 'full'])
  assert.deepEqual(runtimeModes(['--runtime=auto']), ['auto'])
  assert.deepEqual(runtimeModes(['--runtime=full']), ['full'])
  for (const args of [['--runtime=atuo'], ['full'], ['--runtime=auto', '--runtime=full']]) assert.throws(() => runtimeModes(args), /Usage/)
})

test('parse negatives require parse-phase SyntaxError, not arbitrary compiler rejection', () => {
  const fixture = { source: 'let = ;', metadata: metadata('negative:\n  phase: parse\n  type: SyntaxError') }
  assert.equal(run(fixture).status, 'pass')
  for (const fail of [() => { throw Object.assign(new Error('unsupported'), { stage: 'lower', code: 'COMPILATION_ERROR' }) }, () => ({ code: '' })]) {
    const result = run({ ...fixture, compile: fail })
    assert.equal(result.status, 'fail')
    assert.equal(result.engine, 'vm')
  }
})

test('runtime negatives require the exact exception constructor from the test realm', () => {
  const fixture = { source: 'throw new TypeError("expected")', metadata: metadata('negative:\n  phase: runtime\n  type: TypeError') }
  assert.equal(run(fixture).status, 'pass')
  for (const code of ['', 'throw new RangeError()', 'throw { name: "TypeError" }', 'throw new (class extends TypeError {})()', 'TypeError = Error; throw new Error()']) {
    const result = run({ ...fixture, compile: () => ({ code }) })
    assert.equal(result.status, 'fail')
    assert.equal(result.engine, 'vm')
  }
  assert.match(run({ ...fixture, compile: () => { throw new SyntaxError('bad compile') } }).detail, /compile failure/)
})

test('invalid emitted JavaScript cannot satisfy runtime-negative SyntaxError expectations', () => {
  const result = run({ source: 'throw new SyntaxError()', metadata: metadata('negative:\n  phase: runtime\n  type: SyntaxError'), compile: () => ({ code: 'let = ;' }) })
  assert.equal(result.status, 'fail')
  assert.equal(result.engine, 'vm')
  assert.match(result.detail, /Invalid emitted JavaScript/)
})

test('harness failures cannot satisfy runtime-negative expectations', () => {
  const result = run({ source: '', metadata: metadata('negative:\n  phase: runtime\n  type: TypeError'), harness: [{ filename: 'broken.js', source: 'throw new TypeError()' }] })
  assert.match(result.detail, /Harness failed/)
})

test('uses fresh realms so global mutations do not leak between variants', () => {
  assert.equal(run({ source: 'Array.prototype.leaked = 1' }).status, 'pass')
  assert.equal(run({ source: 'if (Array.prototype.leaked) throw new Error("leaked")' }).status, 'pass')
})

test('an execution timeout fails even if a runtime Error is expected', () => {
  const result = run({ source: 'while (true) {}', timeoutMs: 10, metadata: metadata('negative:\n  phase: runtime\n  type: Error') })
  assert.equal(result.status, 'fail')
  assert.equal(result.timeout, true)
})

test('worker timeout and unexpected exit fail explicitly and do not prevent later cases', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'script-vm-test262-worker-'))
  const filename = join(directory, 'worker.mjs')
  writeFileSync(filename, `import { parentPort } from 'node:worker_threads'; parentPort.on('message', job => { if (job.hang) while (true) {} if (job.exit) process.exit(12); parentPort.postMessage({ status: 'pass' }); });`)
  try {
    const results = await runJobs([{ hang: true }, { exit: true }, {}, {}], { workers: 1, timeoutMs: 500, workerFile: pathToFileURL(filename) })
    assert.deepEqual(results.map(result => result.status), ['fail', 'fail', 'pass', 'pass'])
    assert.equal(results[0].timeout, true)
    assert.equal(results[1].workerError, true)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('integrity verification fails closed for tampering, unpinned includes, and path traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-integrity-'))
  const writeManifest = entries => writeFileSync(join(root, 'manifest.json'), JSON.stringify({ files: entries }))
  const files = ['LICENSE', 'harness/sta.js', 'harness/assert.js', 'test/fixture.js'].map(path => {
    const absolute = join(root, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, path.startsWith('test/') ? '/*---\nflags: [noStrict]\n---*/\n' : '')
    return { path, sha256: createHash('sha256').update(readFileSync(absolute)).digest('hex') }
  })
  try {
    writeManifest(files)
    assert.equal(loadCorpus(root).jobs.length, 1)
    writeFileSync(join(root, 'test/fixture.js'), 'tampered')
    assert.throws(() => loadCorpus(root), /integrity/)
    writeManifest([{ path: '../outside.js', sha256: '' }])
    assert.throws(() => loadCorpus(root), /Invalid/)
    writeManifest(files.filter(file => !file.path.startsWith('test/')))
    assert.throws(() => loadCorpus(root), /empty/)
    const contents = '/*---\nincludes: [untracked.js]\n---*/\n'
    writeFileSync(join(root, 'test/fixture.js'), contents)
    files.at(-1).sha256 = createHash('sha256').update(contents).digest('hex')
    writeManifest(files)
    assert.throws(() => loadCorpus(root), /Unpinned/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('reports failures, skips, and timeouts honestly as separate counts', () => {
  assert.deepEqual(summarize([{ path: 'one', status: 'pass' }, { path: 'one', status: 'fail', timeout: true }, { path: 'two', status: 'skip' }]), { files: 2, variants: 3, passed: 1, failed: 1, skipped: 1, timedOut: 1 })
})

test('audit selects only ES2015 script cases and names every exclusion', () => {
  const select = (path, body, source = '') => selectAuditCase(path, source, metadata(body))
  assert.deepEqual(select('test/language/statements/let/a.js', 'features: [let, Symbol.iterator]'), {})
  assert.deepEqual(select('test/language/expressions/a.js', ''), {})
  assert.deepEqual(select('test/language/a.js', 'features: [let, async-functions]'), { exclude: 'post-es2015' })
  assert.deepEqual(select('test/language/a.js', 'features: [tail-call-optimization]'), { exclude: 'out-of-scope' })
  assert.deepEqual(select('test/language/a.js', 'flags: [async]'), { exclude: 'flag:async' })
  assert.deepEqual(select('test/language/module-code/a.js', ''), { exclude: 'module' })
  assert.deepEqual(select('test/language/a.js', 'flags: [module]'), { exclude: 'module' })
  assert.deepEqual(select('test/language/a.js', '', '$262.createRealm()'), { exclude: 'host-$262' })
})

test('audit classifies with/eval/Function dependence from the body, not the frontmatter', () => {
  assert.equal(classifyDependency('/*---\ndescription: with (x) eval(y)\n---*/\nvar a = 1;'), 'core')
  assert.equal(classifyDependency('with (obj) { x; }'), 'with')
  assert.equal(classifyDependency('var r = eval("1");'), 'eval')
  assert.equal(classifyDependency('obj.eval("1"); new Function("return 1")'), 'Function')
  assert.equal(classifyDependency('var evaluate = 1; obj.Function(1);'), 'core')
})

test('audit separates native-oracle failures from VM failures by dependency', () => {
  const dependencies = new Map([['a.js', 'core'], ['b.js', 'with'], ['c.js', 'core']])
  const report = buildAuditReport({
    root: '/t', dirs: ['test/language'], revision: 'r', excluded: {}, dependencies, runtimes: ['auto'],
    results: [
      { path: 'a.js', runtime: 'auto', status: 'pass' },
      { path: 'b.js', runtime: 'auto', status: 'fail', engine: 'vm' },
      { path: 'c.js', runtime: 'auto', status: 'fail', engine: 'native' },
    ],
  })
  assert.deepEqual(report.classification, { vm: { core: 0, eval: 0, with: 1, Function: 0 }, 'native-oracle': 1 })
  assert.deepEqual(report.results.map(result => result.failure), [null, 'vm', 'native-oracle'])
  assert.equal(report.runtimeSummaries.auto.failed, 2)
})

test('audit arguments fail closed and collect jobs from a checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-audit-'))
  const write = (path, contents) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents) }
  try {
    assert.throws(() => parseAuditArgs([]), /Usage/)
    assert.throws(() => parseAuditArgs([`--root=${root}`]), /Not a Test262 checkout/)
    write('harness/assert.js', '')
    write('test/language/a.js', '/*---\nfeatures: [let]\n---*/\nlet a;')
    write('test/language/b.js', '/*---\nfeatures: [BigInt]\n---*/\n1n;')
    write('test/language/c_FIXTURE.js', 'export var x;')
    assert.throws(() => parseAuditArgs([`--root=${root}`, '--runtime=all']), /Usage/)
    assert.throws(() => parseAuditArgs([`--root=${root}`, `--root=${root}`]), /Duplicate/)
    assert.throws(() => parseAuditArgs([`--root=${root}`, '--dir=../outside']), /not found/)
    assert.throws(() => parseAuditArgs([`--root=${root}`, '--workers=0']), /positive/)
    assert.throws(() => parseAuditArgs([`--root=${root}`, '--verbose']), /Unknown/)
    const options = parseAuditArgs([`--root=${root}`, '--runtime=auto'])
    assert.deepEqual([options.dirs, options.runtimes], [['test/language'], ['auto']])
    const { jobs, excluded, dependencies } = collectAuditJobs(root, options.dirs, options.runtimes)
    assert.deepEqual(jobs.map(job => [job.path, job.mode, job.runtime]), [['test/language/a.js', 'sloppy', 'auto'], ['test/language/a.js', 'strict', 'auto']])
    assert.deepEqual(excluded, { 'post-es2015': 1 })
    assert.equal(dependencies.get('test/language/a.js'), 'core')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an unhandled rejection left by one variant does not fail the next', async () => {
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-rejection-'))
  const vendor = new URL('../vendor/test262/', import.meta.url)
  try {
    mkdirSync(join(root, 'harness'))
    for (const name of ['sta.js', 'assert.js']) writeFileSync(join(root, 'harness', name), readFileSync(new URL(`harness/${name}`, vendor)))
    writeFileSync(join(root, 'leak.js'), '/*---\nflags: [noStrict]\n---*/\nasync function f() { await new Promise(); }\nf();\n')
    writeFileSync(join(root, 'next.js'), '/*---\nflags: [noStrict]\n---*/\nvar x = 1;\n')
    const job = path => ({ root, path, metadata: metadata('flags: [noStrict]'), mode: 'sloppy', runtime: 'auto' })
    const results = await runJobs([job('leak.js'), job('next.js'), job('next.js')], { workers: 1 })
    assert.deepEqual(results.map(result => result.status), ['pass', 'pass', 'pass'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('module audit selects ES2015 module cases and judges compile-time negatives', async () => {
  const { judge, selectModuleCase } = await import('./test262/module-audit.mjs')
  const select = body => selectModuleCase('test/language/module-code/a.js', '', metadata(body))
  assert.deepEqual(select('flags: [module]'), {})
  assert.deepEqual(select(''), { exclude: 'not-module' })
  assert.deepEqual(select('flags: [module, async]'), { exclude: 'flag:async' })
  assert.deepEqual(select('flags: [module]\nfeatures: [top-level-await]'), { exclude: 'post-es2015' })
  const parseNegative = metadata('flags: [module]\nnegative:\n  phase: parse\n  type: SyntaxError')
  const syntaxError = Object.assign(new Error('bad'), { code: 'SYNTAX_ERROR', stage: 'parse', cause: new SyntaxError('bad') })
  assert.equal(judge(parseNegative, undefined, syntaxError, 'vm').status, 'pass')
  assert.equal(judge(parseNegative, { ok: false, name: 'SyntaxError' }, undefined, 'vm').status, 'fail')
  assert.equal(judge(parseNegative, { ok: false, name: 'SyntaxError' }).status, 'pass')
  assert.equal(judge(parseNegative, undefined, Object.assign(new Error('x'), { code: 'COMPILATION_ERROR', stage: 'lower' })).status, 'fail')
  assert.equal(judge(parseNegative, { ok: true }).status, 'fail')
  const resolution = metadata('flags: [module]\nnegative:\n  phase: resolution\n  type: SyntaxError')
  assert.equal(judge(resolution, undefined, Object.assign(new Error('missing'), { code: 'BUNDLE_ERROR', stage: 'bundle' }), 'vm').status, 'pass')
  const runtime = metadata('flags: [module]\nnegative:\n  phase: runtime\n  type: TypeError')
  assert.equal(judge(runtime, { ok: false, name: 'TypeError' }).status, 'pass')
  assert.equal(judge(runtime, { ok: true }).status, 'fail')
  assert.equal(judge(metadata('flags: [module]'), { ok: false, harness: true, name: 'Error', message: 'x' }).status, 'fail')
})

test('module audit stages cases as ES modules so import-free files keep module semantics', async () => {
  const { stageModuleTree, auditModuleCase } = await import('./test262/module-audit.mjs')
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-stage-'))
  const vendor = new URL('../vendor/test262/', import.meta.url)
  try {
    mkdirSync(join(root, 'harness'))
    for (const name of ['sta.js', 'assert.js']) writeFileSync(join(root, 'harness', name), readFileSync(new URL(`harness/${name}`, vendor)))
    mkdirSync(join(root, 'test/language/module-code'), { recursive: true })
    // `return` at the top level is a SyntaxError only when parsed as a module.
    writeFileSync(join(root, 'test/language/module-code/return.js'), 'return;\n')
    const caseRoot = stageModuleTree(root, root)
    const syntaxError = Object.assign(new Error('bad'), { code: 'SYNTAX_ERROR', stage: 'parse', cause: new SyntaxError('bad') })
    const result = await auditModuleCase({ root, caseRoot, path: 'test/language/module-code/return.js', workDir: root,
      metadata: metadata('flags: [module]\nnegative:\n  phase: parse\n  type: SyntaxError'), transform: () => { throw syntaxError } })
    assert.equal(result.status, 'pass')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('module audit runs native and compiled modules in separate processes', async () => {
  const { auditModuleCase } = await import('./test262/module-audit.mjs')
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-modules-'))
  const vendor = new URL('../vendor/test262/', import.meta.url)
  try {
    mkdirSync(join(root, 'harness'))
    for (const name of ['sta.js', 'assert.js']) writeFileSync(join(root, 'harness', name), readFileSync(new URL(`harness/${name}`, vendor)))
    writeFileSync(join(root, 'dep_FIXTURE.js'), 'export const value = 2;\n')
    writeFileSync(join(root, 'pass.js'), "import { value } from './dep_FIXTURE.js';\nassert.sameValue(value, 2);\n")
    writeFileSync(join(root, 'oracle.js'), 'assert.sameValue(1, 2);\n')
    const copy = file => readFileSync(file, 'utf8')
    const options = { root, transform: copy, workDir: root }
    const moduleCase = path => auditModuleCase({ ...options, path, metadata: metadata('flags: [module]') })
    // The fake transform copies the module, so the relative import resolves only natively.
    assert.equal((await moduleCase('oracle.js')).failure, 'native-oracle')
    const compiled = await auditModuleCase({ ...options, path: 'pass.js', metadata: metadata('flags: [module]'), transform: file => copy(file).replace("from './dep_FIXTURE.js'", `from ${JSON.stringify(join(root, 'dep_FIXTURE.js'))}`) })
    assert.equal(compiled.status, 'pass')
    const rejected = await auditModuleCase({ ...options, path: 'pass.js', metadata: metadata('flags: [module]\nnegative:\n  phase: parse\n  type: SyntaxError'),
      transform: () => { throw Object.assign(new Error('bad'), { code: 'SYNTAX_ERROR', stage: 'parse', cause: new SyntaxError('bad') }) } })
    assert.equal(rejected.failure, 'native-oracle')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('workers are recycled after a bounded number of variants without losing results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'script-vm-test262-recycle-'))
  try {
    const workerFile = join(root, 'thread-worker.mjs')
    writeFileSync(workerFile, "import { parentPort, threadId } from 'node:worker_threads'\nparentPort.on('message', () => parentPort.postMessage({ status: 'pass', detail: String(threadId) }))\n")
    const jobs = Array.from({ length: 3 }, () => ({ path: 'case.js' }))
    const recycled = await runJobs(jobs, { workers: 1, recycleAfter: 1, workerFile: pathToFileURL(workerFile) })
    assert.deepEqual(recycled.map(result => result.status), ['pass', 'pass', 'pass'])
    assert.equal(new Set(recycled.map(result => result.detail)).size, 3)
    const reused = await runJobs(jobs, { workers: 1, workerFile: pathToFileURL(workerFile) })
    assert.equal(new Set(reused.map(result => result.detail)).size, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
