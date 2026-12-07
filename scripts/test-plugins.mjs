// Install the packed tarball with each pinned host bundler in an isolated
// consumer, build one business fixture with and without the plugin, and save
// output sizes and build times to artifacts/plugin-hosts.json.
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Pinned host versions; bump them deliberately and rerun this check.
export const HOSTS = {
  vite: '8.3.2',
  rollup: '4.68.8',
  webpack: '5.113.0',
  '@rspack/core': '2.3.3',
  esbuild: '0.28.2',
}
const temporary = await mkdtemp(path.join(tmpdir(), 'script-vm-plugins-'))
const consumer = path.join(temporary, 'consumer')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const environment = {
  ...process.env, NODE_PATH: '',
  // SCRIPT_VM_NPM_CACHE reuses a download cache between local runs; the
  // default keeps every run isolated from the user's npm cache.
  npm_config_cache: process.env.SCRIPT_VM_NPM_CACHE || path.join(temporary, 'npm-cache'), npm_config_update_notifier: 'false',
}

function run(command, args, cwd = consumer, timeout = 300_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}\n${stdout}\n${stderr}`))
    })
  })
}

const files = {
  'package.json': JSON.stringify({ name: 'script-vm-plugin-consumer', private: true, type: 'module' }, null, 2),
  'src/pricing.mjs': 'export function price(items) {\n  return items.reduce((total, item) => total + item.qty * item.unit, 0);\n}\n',
  'src/protected.mjs': [
    // Host externals evaluate before the VM, so they come first (see the static linking limits).
    "import { hit, state } from 'shared-state';",
    "import { price } from './pricing.mjs';",
    "hit('protected');",
    "export function checkout(items) { hit('checkout'); return { total: price(items), hits: state.hits }; }",
    "export default 'protected';", '',
  ].join('\n'),
  'src/plain.mjs': "import { hit, state } from 'shared-state';\nhit('plain');\nexport const plainHits = () => state.hits;\n",
  'src/main.mjs': [
    "import protectedDefault, { checkout } from './protected.mjs';",
    "import { plainHits } from './plain.mjs';",
    "import { state } from 'shared-state';",
    'const result = checkout([{ qty: 2, unit: 3 }, { qty: 1, unit: 4 }]);',
    'export default { protectedDefault, result, plainHits: plainHits(), sources: state.sources.slice() };', '',
  ].join('\n'),
}
const sharedState = {
  'package.json': JSON.stringify({ name: 'shared-state', version: '1.0.0', type: 'module', exports: './index.js' }),
  'index.js': 'export const state = { hits: 0, sources: [] };\nexport function hit(source) { state.hits++; state.sources.push(source); }\n',
}

try {
  console.log('[plugins] Packing the built package.')
  const [tarball] = JSON.parse(await run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], repository))
  for (const [name, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(consumer, name)), { recursive: true })
    await writeFile(path.join(consumer, name), source)
  }
  console.log(`[plugins] Installing the tarball with ${Object.entries(HOSTS).map(([name, version]) => `${name}@${version}`).join(', ')}.`)
  await run(npm, [
    'install', path.join(temporary, tarball.filename), ...Object.entries(HOSTS).map(([name, version]) => `${name}@${version}`),
    '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org',
  ], consumer, 900_000)
  // A local package stands in for an external dependency shared by native and virtualized code.
  for (const [name, source] of Object.entries(sharedState)) {
    await mkdir(path.join(consumer, 'node_modules', 'shared-state'), { recursive: true })
    await writeFile(path.join(consumer, 'node_modules', 'shared-state', name), source)
  }
  await copyFile(path.join(repository, 'scripts', 'plugin-hosts', 'run.mjs'), path.join(consumer, 'run-hosts.mjs'))
  console.log('[plugins] Building and executing the fixture with every host.')
  const output = await run(process.execPath, ['run-hosts.mjs'])
  const report = JSON.parse(output.trim().split('\n').pop())
  const result = { node: process.version, hosts: HOSTS, tarball: tarball.filename, report }
  await mkdir(path.join(repository, 'artifacts'), { recursive: true })
  await writeFile(path.join(repository, 'artifacts', 'plugin-hosts.json'), `${JSON.stringify(result, null, 2)}\n`)
  for (const row of report) {
    const cell = item => `${String(item.bytes).padStart(7)} B ${String(item.milliseconds).padStart(5)} ms`
    console.log(`[plugins] ${row.host.padEnd(8)} native ${cell(row.native)} | entry ${cell(row.vm)} | per-module ${cell(row.module)}`)
  }
  console.log('[plugins] Passed: entry and per-module builds, exports, side effects, shared singleton, relocation and esbuild watch for every host.')
} finally {
  await rm(temporary, { recursive: true, force: true })
}
