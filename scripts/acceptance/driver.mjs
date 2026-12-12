// Runs inside the isolated acceptance consumer. Compiles the fixture through
// every public API entry point, records metrics and fixed behavioral checks,
// and prints one JSON report on the last stdout line. The parent script
// executes the written outputs and owns the browser/bundler matrices.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import * as babelEntry from '@babel/core'
import { buildSync, transform as esbuildTransform } from 'esbuild'
import { TraceMap, generatedPositionFor, originalPositionFor } from '@jridgewell/trace-mapping'
import { compile, compileModule, compileSource, createSharedRuntime } from '@momeak/script-vm-next'
import * as babelPluginEntry from '@momeak/script-vm-next/babel'

const app = process.env.ACCEPTANCE_APP
const out = process.env.ACCEPTANCE_OUT
if (!app || !out) throw new Error('ACCEPTANCE_APP and ACCEPTANCE_OUT are required')

const babel = babelEntry.default ?? babelEntry
const babelPlugin = babelPluginEntry.default ?? babelPluginEntry
const MODULE_NAMES = ['main', 'counter', 'events', 'race', 'cycle-a', 'cycle-b', 'lazy']
const BUSINESS_SNIPPETS = [
  'records.forEach((record,index)=>{',
  'Counter.instances+=1',
  'constweights=[1,2,3]',
  'newPromise(resolve=>setTimeout(resolve,milliseconds))',
]
const INTERPRETER_MARKER = 'var OPCODES = '

function mkdir(file) {
  mkdirSync(dirname(file), { recursive: true })
}

function write(file, contents) {
  mkdir(file)
  writeFileSync(file, contents)
  return file
}

function sizes(text) {
  const buffer = Buffer.from(text)
  return {
    bytes: buffer.length,
    gzip: gzipSync(buffer, { level: 9 }).length,
    brotli: brotliCompressSync(buffer).length,
  }
}

/** Run `fn` `times` times, returning every duration and the last value. */
function measure(fn, times = 3) {
  const durations = []
  let value
  for (let index = 0; index < times; index += 1) {
    const started = performance.now()
    value = fn()
    durations.push(Number((performance.now() - started).toFixed(3)))
  }
  return {
    durations,
    median: [...durations].sort((a, b) => a - b)[Math.floor(durations.length / 2)],
    value,
  }
}

function interpreterCopies(code) {
  return code.split(INTERPRETER_MARKER).length - 1
}

function listFiles(directory, files = []) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) listFiles(path, files)
    else files.push(path)
  }
  return files
}

function directorySizes(directory) {
  const files = listFiles(directory)
  const text = files.map(file => readFileSync(file, 'utf8')).join('\n')
  return { files: files.length, ...sizes(text) }
}

function assert(condition, message) {
  if (!condition) throw new Error(`acceptance check failed: ${message}`)
}

function normalized(code) {
  return code.replace(/\s+/g, '')
}

/** No output may carry a verbatim business function body. */
function assertNoSourcePassthrough(code, label) {
  const compact = normalized(code)
  for (const snippet of BUSINESS_SNIPPETS) {
    assert(!compact.includes(normalized(snippet)), `${label} embeds original business source (${snippet})`)
  }
}

function functionNames(output) {
  return output.artifact.functions.map(entry => entry.name).filter(Boolean)
}

/** Map one known original position into the emitted program and back. */
function readMapBack(file, sourceNeedle, line, column) {
  const map = JSON.parse(readFileSync(`${file}.map`, 'utf8'))
  const source = map.sources.find(item => item === sourceNeedle || item.endsWith(`/${sourceNeedle}`))
  assert(source, `${file}: map lists ${sourceNeedle}`)
  const trace = new TraceMap(map)
  const generated = generatedPositionFor(trace, { source, line, column })
  assert(generated, `${sourceNeedle}:${line}:${column} is mapped`)
  const original = originalPositionFor(trace, { line: generated.line, column: generated.column })
  return {
    source,
    line: original.line,
    column: original.column,
    generated: { line: generated.line, column: generated.column },
    sources: map.sources,
    hasContent: (map.sourcesContent ?? []).some(Boolean),
  }
}

const sources = Object.fromEntries(MODULE_NAMES.map(name => [
  name, readFileSync(join(app, 'src', `${name}.mjs`), 'utf8'),
]))

// --- source API -----------------------------------------------------------
const sourceCase = readFileSync(join(app, 'standalone', 'source-case.js'), 'utf8')
const source = measure(() => compileSource(sourceCase, { filename: 'source-case.js', runtime: 'auto' }), 3)
const sourceFile = write(join(out, 'source', 'source-case.mjs'), source.value.code)
assert(source.value.artifact.bytecode.length > 0, 'source API emits bytecode')
assert(source.value.environment.target.edition === 2022, 'source API defaults to es2022')
assertNoSourcePassthrough(source.value.code, 'source API')
assert(source.value.artifact.functions.some(entry => entry.name === 'raceRequests'), 'source API keeps raceRequests')

// Compile-time diagnostics point at the original filename, line and column.
let diagnostic
try {
  compileSource('const value = 1;\nconst = 2;\n', { filename: 'broken-case.js' })
  throw new Error('acceptance check failed: invalid source compiled')
} catch (error) {
  if (error.message.startsWith('acceptance check failed')) throw error
  diagnostic = {
    code: error.code, stage: error.stage, filename: error.filename,
    line: error.line, column: error.column, message: error.message,
  }
}
assert(diagnostic.code === 'SYNTAX_ERROR', 'diagnostic code is SYNTAX_ERROR')
assert(diagnostic.stage === 'parse', 'diagnostic stage is parse')
assert(diagnostic.filename === 'broken-case.js', 'diagnostic names the original file')
assert(diagnostic.line === 2, 'diagnostic line is the original line')
assert(typeof diagnostic.column === 'number' && diagnostic.column > 0, 'diagnostic has a column')

// --- file API -------------------------------------------------------------
const entry = join(app, 'src', 'main.mjs')
const filePath = join(out, 'file', 'main.mjs')
mkdir(filePath)
const file = measure(() => compile(entry, filePath, { format: 'esm', runtime: 'auto', sourcemap: true }), 3)
const fileOutput = file.value
assert(fileOutput.artifact.bytecode.length > 0, 'file API bundle emits bytecode')
assert((fileOutput.watchFiles ?? []).length >= MODULE_NAMES.length - 1, 'file API reports the inlined graph')
assert(fileOutput.environment.module.dynamicImports.some(item => item.endsWith('lazy.mjs')), 'file API keeps the lazy import')
assertNoSourcePassthrough(readFileSync(filePath, 'utf8'), 'file API')
for (const name of ['createCounter', 'summarize', 'raceRequests', 'cycleValue', 'compute', 'run']) {
  assert(functionNames(fileOutput).includes(name), `file API compiles ${name} to bytecode`)
}
const mapRoundTrip = readMapBack(
  filePath,
  'main.mjs',
  sources.main.split('\n').findIndex(line => line.includes('const counter = createCounter')) + 1,
  2,
)

// Default selection is auto assembly; full assembly remains available.
const fullPath = join(out, 'file', 'main.full.mjs')
mkdir(fullPath)
const full = compile(entry, fullPath, { format: 'esm', runtime: 'full' })
assert(interpreterCopies(fileOutput.code) === 1, 'file API embeds one auto interpreter')
assert(interpreterCopies(full.code) >= 1, 'full runtime is embedded')
assert(Buffer.byteLength(full.code) > Buffer.byteLength(fileOutput.code), 'auto assembly is smaller than full')

// Metadata options: stripped output keeps behavior data but not local names;
// the AI notice is opt-in; a deployment target constrains emitted syntax.
const strippedPath = join(out, 'file', 'main.stripped.mjs')
mkdir(strippedPath)
const stripped = compile(entry, strippedPath, { format: 'esm', runtime: 'auto', stripMetadata: true })
const strippedText = readFileSync(strippedPath, 'utf8')
assert(!strippedText.includes('"slotNames":["__m"'), 'stripMetadata removes internal module slot names')
assert(!strippedText.includes('"slotNames":["start"'), 'stripMetadata removes initialized local names')
assert(Buffer.byteLength(strippedText) < Buffer.byteLength(fileOutput.code), 'stripMetadata reduces output size')
assert(!strippedText.includes(app), 'stripMetadata removes absolute source paths')
assert(stripped.artifact.bytecode.length > 0, 'stripMetadata keeps the bytecode artifact')
const noticePath = join(out, 'file', 'main.notice.mjs')
mkdir(noticePath)
compile(entry, noticePath, { format: 'esm', runtime: 'auto', aiNotice: { publisher: 'Acceptance Publisher' } })
const noticeText = readFileSync(noticePath, 'utf8')
assert(noticeText.includes('Acceptance Publisher'), 'aiNotice renders the publisher')
assert(!readFileSync(filePath, 'utf8').includes('Acceptance Publisher'), 'aiNotice is opt-in')

const targetReports = {}
for (const target of [2020, 2022, 2025]) {
  const targetPath = join(out, 'file', `main.es${target}.mjs`)
  mkdir(targetPath)
  const output = compile(entry, targetPath, { format: 'esm', runtime: 'auto', target })
  targetReports[`es${target}`] = {
    requested: target,
    accepted: output.environment.target.edition,
    syntax: output.environment.syntax.edition,
    features: output.environment.syntax.features,
    bytes: Buffer.byteLength(output.code),
  }
  assert(output.environment.syntax.edition <= target, `target es${target} keeps generated syntax within the baseline`)
}
assert(targetReports.es2020.syntax <= 2020, 'the ES2020 target produces ES2020 syntax')
// The representative app keeps async functions and a native dynamic import,
// so ES2020 is its minimum accepted target; a lower target must fail closed.
let lowTargetRejected = false
try {
  compile(entry, join(out, 'file', 'main.es2015.mjs'), { format: 'esm', runtime: 'auto', target: 2015 })
} catch (error) {
  lowTargetRejected = error.code === 'UNSUPPORTED_FEATURE' && error.stage === 'pack'
}
assert(lowTargetRejected, 'a target below the program minimum is rejected explicitly')

// Minification must preserve behavior; the parent executes the output.
const minified = await esbuildTransform(fileOutput.code, { loader: 'js', format: 'esm', minify: true, target: 'es2022' })
const minPath = write(join(out, 'min', 'main.min.mjs'), minified.code)
assert(minPath && minified.code.length > 0, 'minified output was written')

// Native build baseline for size and build-time comparisons.
const nativeDirectory = join(out, 'native')
const nativeBuild = measure(() => buildSync({
  entryPoints: [entry], bundle: true, format: 'esm', splitting: true,
  outdir: nativeDirectory, entryNames: 'app', chunkNames: 'chunk',
  outExtension: { '.js': '.mjs' }, logLevel: 'silent',
}), 3)
const nativeSizes = directorySizes(nativeDirectory)
assert(nativeBuild.value, 'native baseline build succeeded')

// --- module API and shared runtime ---------------------------------------
const requirements = MODULE_NAMES.map(name => compileModule(sources[name], { filename: `${name}.mjs`, runtime: 'auto' }).artifact.runtimeRequirements)
const runtime = createSharedRuntime({ runtime: 'auto', requirements })
const runtimePath = write(join(out, 'module', 'runtime.mjs'), runtime.code)
assert(interpreterCopies(runtime.code) === 1, 'shared runtime contains exactly one interpreter')
const modules = {}
const moduleCompile = measure(() => {
  const written = {}
  for (const name of MODULE_NAMES) {
    const output = compileModule(sources[name], {
      filename: `${name}.mjs`, sharedRuntime: 'import', runtimeImport: './runtime.mjs',
    })
    written[name] = {
      output,
      file: write(join(out, 'module', `${name}.mjs`), output.code),
    }
  }
  return written
}, 3)
for (const name of MODULE_NAMES) {
  const { output, file: moduleFile } = moduleCompile.value[name]
  assert(interpreterCopies(output.code) === 0, `${name} imports the shared interpreter`)
  assert(output.code.includes('./runtime.mjs'), `${name} imports the shared runtime module`)
  assert(output.artifact.bytecode.length > 0, `${name} has its own bytecode`)
  assertNoSourcePassthrough(readFileSync(moduleFile, 'utf8'), `module API ${name}`)
  modules[name] = {
    bytes: Buffer.byteLength(output.code),
    bytecode: output.artifact.bytecode.length,
    functions: functionNames(output),
    importsSharedRuntime: output.code.includes('./runtime.mjs'),
  }
}
assert(modules.lazy.bytecode > 0, 'the lazy chunk is compiled to bytecode')
assert(modules.lazy.functions.includes('label'), 'the lazy chunk keeps its business function')

// Browser matrix assets: the shared-runtime module graph, a minified copy and
// CSP-safe pages (no inline script). The parent serves this directory.
const browserDirectory = join(out, 'module')
const minDirectory = join(browserDirectory, 'min')
mkdirSync(minDirectory, { recursive: true })
for (const name of [...MODULE_NAMES, 'runtime']) {
  const code = readFileSync(join(browserDirectory, `${name}.mjs`), 'utf8')
  const minifiedModule = await esbuildTransform(code, { loader: 'js', format: 'esm', minify: true, target: 'es2022' })
  write(join(minDirectory, `${name}.mjs`), minifiedModule.code)
}
const page = script => `<!doctype html>\n<meta charset="utf-8">\n<title>script-vm acceptance</title>\n<script type="module" src="${script}"></script>\n`
const runner = (importSpecifier) => [
  `import run from '${importSpecifier}'`,
  'try {',
  '  globalThis.__acceptanceResult = await run()',
  '} catch (error) {',
  '  globalThis.__acceptanceError = String((error && error.stack) || error)',
  '}',
  '',
].join('\n')
write(join(browserDirectory, 'run.mjs'), runner('./main.mjs'))
write(join(browserDirectory, 'run-v2.mjs'), runner('./main.mjs?cache=2'))
write(join(browserDirectory, 'run-min.mjs'), runner('./min/main.mjs'))
write(join(browserDirectory, 'index.html'), page('./run.mjs'))
write(join(browserDirectory, 'index-v2.html'), page('./run-v2.mjs'))
write(join(browserDirectory, 'min.html'), page('./run-min.mjs'))

// --- Babel plugin ---------------------------------------------------------
const babelCase = readFileSync(join(app, 'standalone', 'module-case.mjs'), 'utf8')
const babelBuild = measure(() => babel.transformSync(babelCase, {
  filename: 'module-case.mjs', sourceType: 'module', configFile: false, babelrc: false,
  sourceMaps: true, plugins: [babelPlugin],
}), 3)
const babelPath = write(join(out, 'babel', 'module-case.mjs'), babelBuild.value.code)
assert(babelBuild.value.code.includes('__scriptvmRun'), 'Babel output contains the VM')
assert(babelBuild.value.map, 'Babel output carries a source map')
assertNoSourcePassthrough(babelBuild.value.code, 'Babel plugin')
assert(babelBuild.value.code.includes('as run'), 'Babel keeps the business export')

// --- direct-compile protection scope -------------------------------------
// Issue #68's explicit `syntax: 'vm-only'` option is still a proposal and is
// not part of this release's public API. Record that decision and prove the
// default path never executes original source text.
let directOnlyProbe
try {
  compileSource('globalThis.__directOnlyProbe = 1;', { syntax: 'vm-only' })
  directOnlyProbe = 'accepted (unknown option ignored)'
} catch (error) {
  directOnlyProbe = `rejected: ${error.code ?? error.message}`
}
const packageManifest = JSON.parse(readFileSync(join(process.cwd(), 'node_modules', '@momeak', 'script-vm-next', 'package.json'), 'utf8'))

const report = {
  app,
  versions: {
    package: packageManifest.version,
    node: process.version,
    v8: process.versions.v8,
  },
  source: {
    durations: source.durations,
    median: source.median,
    file: sourceFile,
    bytes: Buffer.byteLength(source.value.code),
    bytecode: source.value.artifact.bytecode.length,
    functions: functionNames(source.value),
    environment: source.value.environment,
    diagnostic,
  },
  file: {
    durations: file.durations,
    median: file.median,
    file: filePath,
    ...sizes(fileOutput.code),
    bytecode: fileOutput.artifact.bytecode.length,
    functions: functionNames(fileOutput),
    environment: fileOutput.environment,
    watchFiles: fileOutput.watchFiles,
    sourceMap: mapRoundTrip,
    full: { file: fullPath, ...sizes(full.code) },
    stripped: { file: strippedPath, ...sizes(readFileSync(strippedPath, 'utf8')) },
    notice: { file: noticePath, header: noticeText.split('\n').slice(0, 4) },
    minified: { file: minPath, ...sizes(minified.code) },
    targets: targetReports,
    lowTargetRejected,
  },
  module: {
    durations: moduleCompile.durations,
    median: moduleCompile.median,
    runtime: { file: runtimePath, ...sizes(runtime.code), interpreters: interpreterCopies(runtime.code) },
    modules,
    totalBytes: Object.values(modules).reduce((sum, item) => sum + item.bytes, 0) + Buffer.byteLength(runtime.code),
    lazy: { file: join(out, 'module', 'lazy.mjs'), bytecode: modules.lazy.bytecode },
  },
  babel: {
    durations: babelBuild.durations,
    median: babelBuild.median,
    file: babelPath,
    ...sizes(babelBuild.value.code),
    mapped: Boolean(babelBuild.value.map),
  },
  native: {
    durations: nativeBuild.durations,
    median: nativeBuild.median,
    directory: nativeDirectory,
    ...nativeSizes,
  },
  checks: {
    sourcePassthrough: false,
    defaultRuntime: 'auto',
    fullRuntimeAvailable: true,
    interpreterCopies: { file: interpreterCopies(fileOutput.code), sharedRuntime: interpreterCopies(runtime.code) },
    directOnly: {
      status: 'not-implemented',
      probe: directOnlyProbe,
      issue: 68,
      note: 'The proposed explicit direct-only syntax mode is not part of this release; unknown options are currently ignored.',
    },
  },
  gaps: [
    'Issue #68 explicit direct-only mode (`syntax: vm-only`) is proposed but not implemented; the default auto path still virtualizes every business function.',
  ],
}

console.log(JSON.stringify(report))
