import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(path.join(repository, 'package.json'), 'utf8'))
const temporary = await mkdtemp(path.join(tmpdir(), 'script-vm-package-'))
const consumer = path.join(temporary, 'consumer')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const commandEnvironment = {
  ...process.env,
  // Consumer imports must resolve through its installation, never a global path.
  NODE_PATH: '',
  npm_config_cache: path.join(temporary, 'npm-cache'),
  npm_config_update_notifier: 'false',
}

function run(command, args, { cwd = consumer, timeout = 180_000, expectedCode = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: commandEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`Cannot start ${command}: ${error.message}`, { cause: error }))
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut || code !== expectedCode) {
        reject(new Error([
          `${command} ${args.join(' ')} ${timedOut ? 'timed out' : `exited with ${code}${signal ? ` (${signal})` : ''}`}`,
          `Working directory: ${cwd}`,
          stdout.trim(),
          stderr.trim(),
        ].filter(Boolean).join('\n')))
      } else {
        resolve({ stdout, stderr })
      }
    })
  })
}

try {
  await mkdir(consumer)
  console.log('[package] Packing the built release with lifecycle scripts disabled.')
  const packed = await run(npm, [
    'pack', '--ignore-scripts', '--json', '--pack-destination', temporary,
  ], { cwd: repository })
  const [tarball] = JSON.parse(packed.stdout)
  assert.equal(tarball.name, manifest.name)
  assert.equal(tarball.version, manifest.version)
  assert.ok(tarball.files.some(({ path: name }) => name === 'package.json'))
  assert.equal(manifest.license, 'Apache-2.0')
  for (const name of ['LICENSE', 'NOTICE']) {
    assert.ok(tarball.files.some(({ path: file }) => file === name), `${name} must ship`)
  }
  assert.ok(tarball.files.some(({ path: name }) => name === manifest.bin['script-vm-next']))
  for (const { path: name } of tarball.files) {
    assert.doesNotMatch(name, /(?:^|\/)(?:__tests__|tests?|fixtures|demo|\.github|node_modules)(?:\/|$)/,
      `Development files must not ship: ${name}`)
    assert.doesNotMatch(name, /\.(?:test|spec)\.[cm]?[jt]sx?(?:\.map)?$/,
      `Test files must not ship: ${name}`)
  }
  const tarballPath = path.join(temporary, tarball.filename)
  await writeFile(path.join(consumer, 'package.json'), JSON.stringify({
    name: 'script-vm-package-consumer', private: true, version: '1.0.0',
  }, null, 2))
  console.log('[package] Installing the actual tarball in an isolated production consumer.')
  await run(npm, [
    'install', tarballPath, '@babel/core@7.29.17', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org',
  ])
  const installedPackage = path.join(consumer, 'node_modules', manifest.name)
  const installedManifest = JSON.parse(await readFile(path.join(installedPackage, 'package.json'), 'utf8'))
  assert.equal(installedManifest.license, 'Apache-2.0')
  for (const name of ['LICENSE', 'NOTICE']) {
    assert.equal(await readFile(path.join(installedPackage, name), 'utf8'),
      await readFile(path.join(repository, name), 'utf8'), `${name} must remain intact`)
  }

  const source = [
    'globalThis.__packageResult = 6 * 7;',
    'const [first, ...rest] = new Set([1, 2, 3]);',
    'var outer = 1; function parameter(read = () => outer) { var outer = 9; return read(); }',
    'class Base { static value() { return 7; } } class Derived extends Base {}',
    'function tag(strings) { return strings; } function template() { return tag`shared`; }',
    'const strings = template();',
    'globalThis.__compatibilityChecks = [first, rest, parameter(), Derived.value(),',
    '  strings === template(), Object.isFrozen(strings), Object.isFrozen(strings.raw)];',
  ].join('\n')
  await writeFile(path.join(consumer, 'input.js'), source)
  const smokeAssertions = `
    const source = ${JSON.stringify(source)};
    for (const [name, api] of [['root', root], ['core', core]]) for (const runtime of ['auto', 'full']) {
      assert.equal(typeof api.compileSource, 'function', name + ' compileSource');
      assert.equal(typeof api.CompileError, 'function', name + ' CompileError');
      const output = api.compileSource(source, { format: 'iife', filename: 'consumer.js', runtime });
      assert.equal(typeof output.code, 'string');
      assert.ok(Array.isArray(output.artifact.bytecode));
      assert.ok(output.artifact.bytecode.length > 0);
      assert.equal(output.artifact.runtimeRequirements.version, 1);
      const context = {};
      runInNewContext(output.code, context, { timeout: 3000 });
      assert.equal(context.__packageResult, 42, name + ' compiled execution');
      assert.deepEqual(JSON.parse(JSON.stringify(context.__compatibilityChecks)),
        [1, [2, 3], 1, 7, true, true, true], name + ' automatic ES2015 compatibility');
      assert.throws(() => api.compileSource('const = ;', { filename: 'broken.js' }),
        (error) => error instanceof api.CompileError && error.code === 'SYNTAX_ERROR');
    }
    assert.equal(root.VERSION, ${JSON.stringify(manifest.version)});
    assert.equal(root.resolveFormat('input.js', source, 'iife'), 'iife');
    for (const code of [
      root.compile('input.js', null, { format: 'iife' }).code,
      root.transform('input.js', { format: 'iife' }),
    ]) {
      const context = {};
      runInNewContext(code, context, { timeout: 3000 });
      assert.equal(context.__packageResult, 42, 'file API execution');
      assert.deepEqual(JSON.parse(JSON.stringify(context.__compatibilityChecks)),
        [1, [2, 3], 1, 7, true, true, true], 'file API automatic ES2015 compatibility');
    }
  `
  await writeFile(path.join(consumer, 'consumer.cjs'), `
    const assert = require('node:assert/strict');
    const { runInNewContext } = require('node:vm');
    const root = require('@momeak/script-vm-next');
    const core = require('@momeak/script-vm-next/core');
    ${smokeAssertions}
  `)
  await writeFile(path.join(consumer, 'consumer.mjs'), `
    import assert from 'node:assert/strict';
    import { runInNewContext } from 'node:vm';
    import { compile, transform, resolveFormat, compileSource, CompileError, VERSION } from '@momeak/script-vm-next';
    import { compileSource as coreCompileSource, CompileError as CoreCompileError } from '@momeak/script-vm-next/core';
    const root = { compile, transform, resolveFormat, compileSource, CompileError, VERSION };
    const core = { compileSource: coreCompileSource, CompileError: CoreCompileError };
    ${smokeAssertions}
  `)
  console.log('[package] Testing CommonJS and named ESM imports, both core entries, and file APIs.')
  await run(process.execPath, ['consumer.cjs'])
  await run(process.execPath, ['consumer.mjs'])

  console.log('[package] Loading the Vite plugin entry through ESM import and CommonJS require.')
  const pluginAssertions = `
    assert.equal(typeof scriptVmNext, 'function');
    assert.equal(defaultPlugin, scriptVmNext);
    const plugin = scriptVmNext({ entries: ['input.js'] });
    assert.equal(plugin.name, 'script-vm-next');
    assert.equal(plugin.enforce, 'pre');
    assert.equal(typeof plugin.load, 'function');
    assert.throws(() => scriptVmNext({ entries: [] }), /at least one entry/);
  `
  await writeFile(path.join(consumer, 'vite-plugin.mjs'), `
    import assert from 'node:assert/strict';
    import defaultPlugin, { scriptVmNext } from '@momeak/script-vm-next/vite';
    ${pluginAssertions}
  `)
  await writeFile(path.join(consumer, 'vite-plugin.cjs'), `
    const assert = require('node:assert/strict');
    const { scriptVmNext, default: defaultPlugin } = require('@momeak/script-vm-next/vite');
    ${pluginAssertions}
  `)
  await writeFile(path.join(consumer, 'compile-module.mjs'), `
    import assert from 'node:assert/strict';
    import { writeFileSync } from 'node:fs';
    import { compileModule, createSharedRuntime } from '@momeak/script-vm-next';
    writeFileSync('module-dep.mjs', 'export let n = 1; export function inc() { n++; }');
    writeFileSync('module-output.mjs', compileModule(
      "export * from './module-dep.mjs'; export const own = 'own';", { filename: 'virtual/missing.mjs' }).code);
    const module = await import('./module-output.mjs');
    assert.equal(module.own, 'own');
    module.inc();
    assert.equal(module.n, 2);
    const shared = compileModule('export const sum = [1, 2].reduce((a, b) => a + b);',
      { filename: 'shared.mjs', sharedRuntime: 'import', runtimeImport: './shared-runtime.mjs' });
    writeFileSync('shared-runtime.mjs', createSharedRuntime({ runtime: 'auto', requirements: [shared.artifact.runtimeRequirements] }).code);
    writeFileSync('shared.mjs', shared.code);
    assert.equal((await import('./shared.mjs')).sum, 3);
  `)
  await run(process.execPath, ['compile-module.mjs'])
  await run(process.execPath, ['vite-plugin.mjs'])
  await run(process.execPath, ['vite-plugin.cjs'])
  await writeFile(path.join(consumer, 'host-plugins.mjs'), `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const host of ['vite', 'rollup', 'webpack', 'esbuild', 'rspack']) {
      const esm = await import('@momeak/script-vm-next/' + host);
      const cjs = require('@momeak/script-vm-next/' + host);
      for (const api of [esm, cjs]) {
        assert.equal(typeof api.scriptVmNext, 'function', host);
        assert.equal(api.default, api.scriptVmNext, host);
        const plugin = api.scriptVmNext({ include: ['src/**/*.js'] });
        assert.ok(plugin && typeof plugin === 'object', host);
      }
    }
  `)
  await run(process.execPath, ['host-plugins.mjs'])
  await writeFile(path.join(consumer, 'babel-plugin.mjs'), `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { transformSync } from '@babel/core';
    const require = createRequire(import.meta.url);
    for (const api of [await import('@momeak/script-vm-next/babel'), require('@momeak/script-vm-next/babel')]) {
      assert.equal(typeof api.default, 'function', 'babel default export');
      const output = transformSync('export default 6 * 7;', {
        filename: 'mod.mjs', sourceType: 'module', configFile: false, babelrc: false, sourceMaps: true, plugins: [api.default],
      });
      assert.ok(output.code.includes('__scriptvmRun'), 'babel plugin virtualizes');
      assert.deepEqual(output.map.sources, ['mod.mjs']);
      const bytecodeLine = output.code.split('\\n').findIndex(line => line.includes('"bytecode":'));
      assert.ok(bytecodeLine >= 0);
      assert.equal(output.map.mappings.split(';').findIndex(Boolean), bytecodeLine, 'Babel maps the bytecode line');
    }
  `)
  await run(process.execPath, ['babel-plugin.mjs'])

  console.log('[package] Linking an ESM-only dependency from the installed production compiler.')
  const dependency = path.join(consumer, 'node_modules', 'scriptvm-fixture-state')
  await mkdir(dependency, { recursive: true })
  await writeFile(path.join(dependency, 'package.json'), JSON.stringify({
    name: 'scriptvm-fixture-state', type: 'module',
    exports: { '.': { import: './state.js', require: './wrong.cjs' } },
  }))
  await writeFile(path.join(dependency, 'state.js'),
    'export let count = 1; export function increment() { count++; } export default 8;')
  await writeFile(path.join(dependency, 'wrong.cjs'), 'throw new Error("must select import condition");')
  await writeFile(path.join(consumer, 'static-entry.mjs'),
    "export * from 'scriptvm-fixture-state'; export { default } from 'scriptvm-fixture-state';")
  await writeFile(path.join(consumer, 'static-consumer.mjs'), `
    import assert from 'node:assert/strict';
    import { writeFileSync, rmSync } from 'node:fs';
    import { transform } from '@momeak/script-vm-next';
    const code = transform('static-entry.mjs', { format: 'esm' });
    writeFileSync('static-output.mjs', code);
    rmSync('node_modules/scriptvm-fixture-state', { recursive: true });
    const result = await import('./static-output.mjs');
    assert.equal(result.count, 1);
    assert.equal(result.default, 8);
    result.increment();
    assert.equal(result.count, 2);
  `)
  await run(process.execPath, ['static-consumer.mjs'])

  const typedAssertions = `
    const runtime: root.RuntimeMode = 'auto';
    const fullRuntime: core.RuntimeMode = 'full';
    const aiNotice: core.AiNoticeOptions = { publisher: 'Example' };
    const options: CompileOptions = { format: 'iife', runtime, stripMetadata: true, aiNotice };
    const sourceOptions: CompileSourceOptions = { format: 'iife', filename: 'consumer.js', runtime: fullRuntime, aiNotice: true };
    const fileResult: CompiledOutput = root.compile('input.js', null, options);
    const sourceResult: CompiledOutput = core.compileSource('1 + 2', sourceOptions);
    const code: string = root.transform('input.js', options);
    const sourceCode: string = sourceResult.code;
    const bytecode: number[] = sourceResult.artifact.bytecode;
    const requirements: core.RuntimeRequirements | undefined = sourceResult.artifact.runtimeRequirements;
    const version: string = root.VERSION;
    const diagnostic: Error = new core.CompileError('message', { code: 'SYNTAX_ERROR', stage: 'parse' });
    // @ts-expect-error Output formats are checked, not any.
    root.compile('input.js', null, { format: 'invalid' });
    // @ts-expect-error Source input is a string.
    core.compileSource(42);
    // @ts-expect-error Runtime selection is checked, not any.
    core.compileSource('1', { runtime: 'unknown' });
    // @ts-expect-error Compiled output is typed, not any.
    const invalidCode: number = sourceResult.code;
  `
  await writeFile(path.join(consumer, 'consumer.mts'), `
    import * as root from '@momeak/script-vm-next';
    import * as core from '@momeak/script-vm-next/core';
    import type { CompileOptions, CompiledOutput } from '@momeak/script-vm-next';
    import type { CompileSourceOptions } from '@momeak/script-vm-next/core';
    ${typedAssertions}
  `)
  await writeFile(path.join(consumer, 'consumer.cts'), `
    import root = require('@momeak/script-vm-next');
    import core = require('@momeak/script-vm-next/core');
    import type { CompileOptions, CompiledOutput } from '@momeak/script-vm-next';
    import type { CompileSourceOptions } from '@momeak/script-vm-next/core';
    ${typedAssertions}
  `)
  await writeFile(path.join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
      strict: true, skipLibCheck: false, noEmit: true, types: [], lib: ['ES2022'],
    },
    files: ['consumer.mts', 'consumer.cts'],
  }, null, 2))
  console.log('[package] Checking strict NodeNext ESM and CommonJS type consumers without skipLibCheck.')
  await run(process.execPath, [
    path.join(repository, 'node_modules/typescript/bin/tsc'), '--project', 'tsconfig.json',
  ])

  const cli = path.join(consumer, 'node_modules/.bin', process.platform === 'win32' ? 'script-vm-next.cmd' : 'script-vm-next')
  console.log('[package] Running the installed CLI executable and its generated program.')
  const cliVersion = await run(cli, ['--version'])
  assert.equal(cliVersion.stdout.trim(), manifest.version)
  await writeFile(path.join(consumer, 'cli-input.js'), 'console.log("package-cli-ok");')
  await run(cli, ['cli-input.js', '--output', 'cli-output.cjs', '--format', 'iife', '--strip-metadata', '--ai-notice'])
  assert.match(await readFile(path.join(consumer, 'cli-output.cjs'), 'utf8'), /^\/\*!\s+\* AI 使用声明/)
  const execution = await run(process.execPath, ['cli-output.cjs'])
  assert.equal(execution.stdout.trim(), 'package-cli-ok')

  console.log('[package] Verifying the order-pricing reference against the installed tarball.')
  for (const name of ['pricing.mjs', 'cli-entry.mjs', 'verify.mjs']) {
    await copyFile(path.join(repository, 'examples', 'order-pricing', name), path.join(consumer, name))
  }
  const integration = await run(process.execPath, ['verify.mjs'])
  console.log(integration.stdout.trim())

  const artifactDirectory = path.join(repository, 'artifacts')
  await mkdir(artifactDirectory, { recursive: true })
  const savedTarball = path.join(artifactDirectory, tarball.filename)
  await copyFile(tarballPath, savedTarball)
  console.log(`[package] Passed: ${tarball.files.length} published files, ${tarball.size} compressed bytes.`)
  console.log(`[package] Verified release tarball: ${path.relative(repository, savedTarball)}`)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
