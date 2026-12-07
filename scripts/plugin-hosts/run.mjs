// Runs inside an isolated consumer that installed the packed tarball and the
// pinned host bundlers. Builds one business fixture with every host, with and
// without the plugin, and prints a JSON report on the last stdout line.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = process.cwd()
const entry = path.join(root, 'src', 'main.mjs')
const protectedEntry = 'src/protected.mjs'
const external = ['shared-state']
const pluginOptions = {
  vm: { entries: [protectedEntry], external },
  // Per-module mode: the host resolves every import, including the shared one.
  module: { mode: 'per-module', include: ['src/protected.mjs', 'src/pricing.mjs'] },
}

const hosts = {
  async vite(plugin, outDir) {
    const { build } = await import('vite')
    await build({
      root, configFile: false, logLevel: 'silent', plugins: plugin ? [plugin] : [],
      build: {
        outDir, emptyOutDir: true, minify: false,
        lib: { entry, formats: ['es'], fileName: () => 'main.mjs' },
        rolldownOptions: { external },
      },
    })
  },
  async rollup(plugin, outDir) {
    const { rollup } = await import('rollup')
    const bundle = await rollup({ input: entry, external, plugins: plugin ? [plugin] : [], logLevel: 'silent' })
    await bundle.write({ file: path.join(outDir, 'main.mjs'), format: 'es' })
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
    await build(esbuildConfig(plugin, outDir))
  },
}

function webpackLikeConfig(plugin, outDir) {
  return {
    mode: 'production', context: root, entry, target: 'node20', devtool: false,
    optimization: { minimize: false },
    experiments: { outputModule: true },
    output: { path: outDir, filename: 'main.mjs', module: true, chunkFormat: 'module', library: { type: 'module' } },
    externalsType: 'module', externals: Object.fromEntries(external.map(name => [name, name])),
    plugins: plugin ? [plugin] : [],
    infrastructureLogging: { level: 'error' },
  }
}

function esbuildConfig(plugin, outDir) {
  return {
    absWorkingDir: root, entryPoints: [entry], bundle: true, format: 'esm', platform: 'node',
    outfile: path.join(outDir, 'main.mjs'), external, logLevel: 'silent', plugins: plugin ? [plugin] : [],
  }
}

function compileWith(factory, config) {
  return new Promise((resolve, reject) => factory(config, (error, stats) => {
    if (error) return reject(error)
    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })))
    resolve()
  }))
}

function execute(file) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(new URL(`file://${file}`).href)}); console.log(JSON.stringify(m.default));`,
  ], { cwd: path.dirname(file), encoding: 'utf8', timeout: 20_000 })
  if (result.status !== 0) throw new Error(`Executing ${file} failed:\n${result.stderr}`)
  return JSON.parse(result.stdout.trim())
}

const pluginFor = async (host, mode = 'vm') => (await import(`@momeak/script-vm-next/${host}`)).scriptVmNext(pluginOptions[mode])
const expected = {
  protectedDefault: 'protected',
  result: { total: 10, hits: 3 },
  plainHits: 3,
  sources: ['protected', 'plain', 'checkout'],
}

// `run-hosts.mjs build <host> <native|vm>` performs one build in a fresh
// process, so timings include no compiler cache from another host.
if (process.argv[2] === 'build') {
  const [, , , host, mode] = process.argv
  const outDir = path.join(root, 'out', host, mode)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const plugin = mode === 'native' ? null : await pluginFor(host, mode)
  const started = performance.now()
  await hosts[host](plugin, outDir)
  console.log(JSON.stringify({ milliseconds: Math.round(performance.now() - started) }))
  process.exit(0)
}

function buildInFreshProcess(host, mode) {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'build', host, mode], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  if (result.status !== 0) throw new Error(`${host} ${mode} build failed:\n${result.stdout}\n${result.stderr}`)
  return JSON.parse(result.stdout.trim().split('\n').pop()).milliseconds
}

const report = []
for (const host of Object.keys(hosts)) {
  const outputs = {}
  for (const mode of ['native', 'vm', 'module']) {
    const milliseconds = buildInFreshProcess(host, mode)
    const file = path.join(root, 'out', host, mode, 'main.mjs')
    const code = readFileSync(file, 'utf8')
    outputs[mode] = { file, code, milliseconds, bytes: statSync(file).size, result: execute(file) }
  }
  // The shared dependency stays external and is one instance for the native
  // module and the virtualized entry; sources record both importers.
  assert.deepEqual(outputs.native.result, expected, `${host} native build`)
  assert.deepEqual(outputs.vm.result, outputs.native.result, `${host} virtualized build matches native`)
  assert.ok(outputs.vm.code.includes('__scriptvmRun'), `${host} output contains the VM`)
  assert.ok(!outputs.native.code.includes('__scriptvmRun'), `${host} native output has no VM`)
  assert.ok(!/file:\/\//.test(outputs.vm.code.replace(/"source":"file:[^"]*"/g, '')), `${host} keeps no absolute file URL import`)
  // Per-module mode: both selected modules are virtualized against one interpreter.
  assert.deepEqual(outputs.module.result, outputs.native.result, `${host} per-module build matches native`)
  assert.equal(outputs.module.code.split('var OPCODES = ').length - 1, 1, `${host} per-module output has one interpreter`)
  // Each virtualized module carries its own serialized bytecode.
  assert.equal(outputs.module.code.match(/["']?bytecode["']?\s*:\s*\[/g)?.length, 2, `${host} per-module output virtualizes both modules`)
  report.push({
    host,
    native: { bytes: outputs.native.bytes, milliseconds: outputs.native.milliseconds },
    vm: { bytes: outputs.vm.bytes, milliseconds: outputs.vm.milliseconds },
    module: { bytes: outputs.module.bytes, milliseconds: outputs.module.milliseconds },
  })
}

// Relocation: run every virtualized output from another directory whose own
// node_modules provides the shared dependency, after removing the original.
const relocated = path.join(root, '..', 'relocated')
cpSync(path.join(root, 'node_modules', 'shared-state'), path.join(relocated, 'node_modules', 'shared-state'), { recursive: true })
writeFileSync(path.join(relocated, 'package.json'), JSON.stringify({ name: 'relocated', private: true, type: 'module' }))
rmSync(path.join(root, 'node_modules', 'shared-state'), { recursive: true })
for (const { host } of report) {
  const target = path.join(relocated, host, 'main.mjs')
  mkdirSync(path.dirname(target), { recursive: true })
  cpSync(path.join(root, 'out', host, 'vm', 'main.mjs'), target)
  assert.deepEqual(execute(target), expected, `${host} output after relocation`)
}
cpSync(path.join(relocated, 'node_modules', 'shared-state'), path.join(root, 'node_modules', 'shared-state'), { recursive: true })

// esbuild watch: the inlined dependency reaches esbuild through watchFiles.
{
  const esbuild = await import('esbuild')
  const outDir = path.join(root, 'out', 'esbuild-watch')
  let notify
  const ended = () => new Promise(resolve => { notify = resolve })
  let next = ended()
  const context = await esbuild.context({
    ...esbuildConfig(await pluginFor('esbuild'), outDir),
    plugins: [await pluginFor('esbuild'), { name: 'end', setup(build) { build.onEnd(result => notify(result)) } }],
  })
  try {
    await context.watch()
    await next
    assert.equal(execute(path.join(outDir, 'main.mjs')).result.total, 10)
    next = ended()
    const pricing = path.join(root, 'src', 'pricing.mjs')
    writeFileSync(pricing, readFileSync(pricing, 'utf8').replace('item.qty * item.unit', 'item.qty * item.unit * 10'))
    const result = await Promise.race([next, new Promise((_, reject) => setTimeout(() => reject(new Error('esbuild watch did not rebuild')), 15_000))])
    assert.equal(result.errors.length, 0)
    assert.equal(execute(path.join(outDir, 'main.mjs')).result.total, 100)
  } finally {
    await context.dispose()
  }
}

console.log(JSON.stringify(report))
