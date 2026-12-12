import { spawnSync } from 'node:child_process'
import { expect } from 'vitest'
import { compileModule, compileSource, createSharedRuntime } from '../index'

// A separate process can be killed even when a broken loop never yields to
// the event loop. The observer stays outside the compiler in both runs.
export function observeAsync(code: string, timeout = 3000) {
  const input = `
    globalThis.__events = [];
    ${code}
    const sync = structuredClone(globalThis.__events);
    const observation = Promise.resolve(globalThis.__result).then(
      value => ({ status: 'fulfilled', value }),
      reason => ({ status: 'rejected', reason: reason instanceof Error ? reason.name : reason })
    );
    await Promise.resolve();
    const microtask = structuredClone(globalThis.__events);
    const settled = await observation;
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write(JSON.stringify({ sync, microtask, settled, events: globalThis.__events }));
  `
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module'], {
    input, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr || `Async fixture exited with status ${result.status}`)
  return JSON.parse(result.stdout)
}

/** Fixtures record JSON-compatible events and a final result or rejection. */
export function expectAsyncEquivalent(source: string, shared = false) {
  const native = observeAsync(source)
  const module = shared ? compileModule(source, {
    filename: 'fixture.mjs', sharedRuntime: 'import', runtimeImport: './runtime.mjs',
  }) : null
  for (const runtime of ['auto', 'full'] as const) {
    expect(observeAsync(compileSource(source, { runtime }).code), runtime).toStrictEqual(native)
    if (module) {
      const interpreter = createSharedRuntime({ runtime, requirements: [module.artifact.runtimeRequirements!] })
      const url = 'data:text/javascript;base64,' + Buffer.from(interpreter.code).toString('base64')
      expect(observeAsync(module.code.replace('./runtime.mjs', url)), 'shared ' + runtime).toStrictEqual(native)
    }
  }
}
