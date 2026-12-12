import { parentPort } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { executeAsyncVariant, executeVariant } from './execute.mjs'
const require = createRequire(import.meta.url)
const { compileSource } = require('../../dist/cjs/core.js')
// A synchronous test may leave a rejected promise behind (for example
// `await new Promise()` in an un-awaited async function). Test262 judges it
// by its synchronous result, so the rejection must not crash this worker and
// be charged to whichever variant happens to run next.
process.on('unhandledRejection', () => {})
parentPort.on('message', async job => {
  try {
    const harness = job.mode === 'raw' ? [] : ['sta.js', 'assert.js', ...job.metadata.includes].map(name => ({
      filename: `harness/${name}`, source: readFileSync(join(job.root, 'harness', name), 'utf8'),
    }))
    const options = {
      ...job, source: readFileSync(join(job.root, job.path), 'utf8'), filename: job.path, harness, compile: compileSource,
    }
    const result = job.async ? await executeAsyncVariant(options) : executeVariant(options)
    parentPort.postMessage(result)
  } catch (error) {
    parentPort.postMessage({ status: 'fail', detail: `Runner error: ${error.stack ?? error}` })
  }
})
