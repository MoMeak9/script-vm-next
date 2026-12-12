// Runs inside the acceptance consumer, which installed the packed tarball and
// the pinned host bundlers. Builds the representative application with every
// host in entry mode and per-module mode, executes each output, and checks
// that every business module produced bytecode. Prints one JSON report.
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.cwd()
const app = join(root, 'app')
const entry = join(app, 'src', 'main.mjs')
const expected = JSON.parse(readFileSync(join(app, 'expected.json'), 'utf8'))
const BUSINESS_FUNCTIONS = ['createCounter', 'summarize', 'raceRequests', 'cycleValue', 'describeCycle', 'readVisits', 'label', 'compute', 'run']
const HOSTS = ['vite', 'rollup', 'webpack', 'rspack', 'esbuild']
const MODES = ['native', 'entry', 'module']

const hosts = {
  async vite(plugin, outDir) {
    const { build } = await import('vite')
    await build({
      root, configFile: false, logLevel: 'silent', plugins: plugin ? [plugin] : [],
      build: {
        outDir, emptyOutDir: true, minify: false,
        lib: { entry, formats: ['es'], fileName: () => 'main.mjs' },
      },
    })
  },
  async rollup(plugin, outDir) {
    const { rollup } = await import('rollup')
    const bundle = await rollup({ input: entry, plugins: plugin ? [plugin] : [], logLevel: 'silent' })
    await bundle.write({ dir: outDir, format: 'es', entryFileNames: 'main.mjs', chunkFileNames: '[name].mjs' })
    await bundle.close()
  },
  async webpack(plugin, outDir) {
    const { default: webpack } = await import('webpack')
    await compileWith(webpack, webpackLikeConfig(plugin, outDir))
  },
  async rspack(plugin, outDir) {
    const { rspack } = await import('@rspack/core')
    await compileWith(rspack, webpackLikeConfig(plugin, outDir))
  },
  async esbuild(plugin, outDir) {
    const { build } = await import('esbuild')
    await build({
      absWorkingDir: root, entryPoints: [entry], bundle: true, format: 'esm', platform: 'node',
      splitting: true, outdir: outDir, entryNames: 'main', chunkNames: '[name]',
      outExtension: { '.js': '.mjs' }, logLevel: 'silent', plugins: plugin ? [plugin] : [],
    })
  },
}

function webpackLikeConfig(plugin, outDir) {
  return {
    mode: 'production', context: root, entry, target: 'node20', devtool: false,
    optimization: { minimize: false },
    experiments: { outputModule: true },
    output: {
      path: outDir, filename: 'main.mjs', chunkFilename: '[name].mjs',
      module: true, chunkFormat: 'module', library: { type: 'module' },
    },
    plugins: plugin ? [plugin] : [],
    infrastructureLogging: { level: 'error' },
  }
}

function compileWith(factory, config) {
  return new Promise((resolve, reject) => factory(config, (error, stats) => {
    if (error) return reject(error)
    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })))
    resolve()
  }))
}

async function pluginFor(host, mode) {
  const module = await import(`@momeak/script-vm-next/${host}`)
  return module.scriptVmNext(mode === 'module'
    ? { mode: 'per-module', include: ['app/src/**/*.mjs'] }
    : { entries: ['app/src/main.mjs'] })
}

function listFiles(directory, files = []) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) listFiles(path, files)
    else if (/\.(?:mjs|js)$/.test(name)) files.push(path)
  }
  return files
}

function bytecodeCount(code) {
  return code.match(/["']?bytecode["']?\s*:\s*\[/g)?.length ?? 0
}

async function execute(file) {
  const module = await import(pathToFileURL(file).href)
  return (module.default ?? module.run)()
}

// `build <host> <mode>` performs one build in a fresh process so timings do
// not reuse another host's compiler cache.
if (process.argv[2] === 'build') {
  const [, , , host, mode] = process.argv
  const outDir = join(root, 'out', 'hosts', host, mode)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const plugin = mode === 'native' ? null : await pluginFor(host, mode)
  const started = performance.now()
  await hosts[host](plugin, outDir)
  console.log(JSON.stringify({ milliseconds: Number((performance.now() - started).toFixed(3)) }))
  process.exit(0)
}

function buildInFreshProcess(host, mode) {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'build', host, mode], {
    cwd: root, encoding: 'utf8', timeout: 180_000,
  })
  if (result.status !== 0) throw new Error(`${host} ${mode} build failed:\n${result.stdout}\n${result.stderr}`)
  return JSON.parse(result.stdout.trim().split('\n').pop()).milliseconds
}

const report = []
for (const host of HOSTS) {
  const outputs = {}
  for (const mode of MODES) {
    const milliseconds = buildInFreshProcess(host, mode)
    const files = listFiles(join(root, 'out', 'hosts', host, mode))
    const mainFile = files.find(file => basename(file) === 'main.mjs') ?? files[0]
    const allCode = files.map(file => readFileSync(file, 'utf8')).join('\n')
    const bytes = files.reduce((sum, file) => sum + statSync(file).size, 0)
    const result = await execute(mainFile)
    if (JSON.stringify(result) !== JSON.stringify(expected)) {
      throw new Error(`${host} ${mode} result differs from the native fixture:\n${JSON.stringify(result)}`)
    }
    if (mode === 'native') {
      if (allCode.includes('__scriptvmRun')) throw new Error(`${host} native build contains the VM`)
    } else {
      if (!allCode.includes('__scriptvmRun')) throw new Error(`${host} ${mode} output contains no VM`)
      for (const name of BUSINESS_FUNCTIONS) {
        if (!allCode.includes(name)) throw new Error(`${host} ${mode} output lost ${name}`)
      }
      if (bytecodeCount(allCode) < 1) throw new Error(`${host} ${mode} output has no bytecode`)
      if (mode === 'module' && bytecodeCount(allCode) < 7) {
        throw new Error(`${host} per-module output virtualizes only ${bytecodeCount(allCode)}/7 modules`)
      }
    }
    outputs[mode] = {
      milliseconds,
      bytes,
      bytecode: bytecodeCount(allCode),
      files: files.map(file => file.slice(root.length + 1)),
      result,
    }
  }
  report.push({ host, ...outputs })
}

console.log(JSON.stringify(report))
