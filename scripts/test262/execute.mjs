import vm from 'node:vm'

function errorText(error) {
  return `${error?.name ?? 'Error'}: ${error?.message ?? error}`
}

export function executeVariant({ source, filename, metadata, mode, harness, compile, runtime = 'auto', timeoutMs = 1000 }) {
  const input = mode === 'strict' ? `"use strict";\n${source}` : source
  const negative = metadata.negative
  const parseNegative = negative && ['parse', 'early'].includes(negative.phase)
  // The oracle checks that vendored fixtures/harness and the host are usable.
  // Its result does not substitute for running the emitted VM program.
  for (const engine of ['native', 'vm']) {
    let code = input
    let caught
    try {
      code = engine === 'vm' ? compile(input, { filename, runtime }).code : new vm.Script(input, { filename })
    } catch (error) { caught = error }
    if (parseNegative) {
      const correct = engine === 'native'
        ? caught instanceof SyntaxError && negative.type === 'SyntaxError'
        : caught?.code === 'SYNTAX_ERROR' && caught?.stage === 'parse' && caught?.cause?.name === negative.type
      if (!correct) return { status: 'fail', engine, detail: caught ? `Wrong parse failure: ${errorText(caught)}` : 'Expected parse failure; compilation succeeded' }
      continue
    }
    if (caught) return { status: 'fail', engine, detail: `Unexpected compile failure: ${errorText(caught)}` }
    if (engine === 'vm') {
      try { code = new vm.Script(code, { filename: `${filename}.compiled.js` }) } catch (error) {
        return { status: 'fail', engine, detail: `Invalid emitted JavaScript: ${errorText(error)}` }
      }
    }
    const context = vm.createContext({})
    try {
      for (const file of harness) new vm.Script(file.source, { filename: file.filename }).runInContext(context, { timeout: timeoutMs })
    } catch (error) {
      return { status: 'fail', engine, detail: `Harness failed: ${errorText(error)}` }
    }
    let expected
    if (negative?.phase === 'runtime') {
      try { expected = vm.runInContext(negative.type, context, { timeout: timeoutMs }) } catch (error) {
        return { status: 'fail', engine, detail: `Invalid runtime-negative constructor: ${errorText(error)}` }
      }
      if (typeof expected !== 'function') return { status: 'fail', engine, detail: 'Runtime-negative constructor is not a function' }
    }
    caught = undefined
    try {
      code.runInContext(context, { timeout: timeoutMs })
    } catch (error) { caught = error }
    if (caught?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { status: 'fail', engine, timeout: true, detail: 'Execution timed out' }
    if (negative?.phase === 'runtime') {
      if (!(caught instanceof expected) || caught.constructor !== expected) {
        return { status: 'fail', engine, detail: `Expected runtime ${negative.type}; ${caught ? errorText(caught) : 'execution succeeded'}` }
      }
    } else if (caught) return { status: 'fail', engine, detail: `Unexpected runtime failure: ${errorText(caught)}` }
  }
  return { status: 'pass' }
}

const ASYNC_COMPLETE = 'Test262:AsyncTestComplete'
const ASYNC_FAILURE = 'Test262:AsyncTestFailure:'

/** Run one engine's script under the Test262 async protocol: `print` and
 * `$DONE` signal completion, unhandled rejections fail the test, and a missed
 * completion is a timeout rather than a pass. */
async function runAsyncEngine(script, harness, timeoutMs) {
  let settle
  const completion = new Promise(resolve => { settle = resolve })
  let completions = 0
  let rejection
  let rejectSignal
  const rejected = new Promise(resolve => { rejectSignal = resolve })
  const onRejection = reason => {
    if (rejection === undefined) {
      rejection = reason
      rejectSignal()
    }
  }
  // Test262 judges asynchronous completion explicitly, so a stray rejection
  // cannot be allowed to crash the worker or affect the next variant.
  process.on('unhandledRejection', onRejection)
  const print = message => {
    const text = String(message)
    if (text !== ASYNC_COMPLETE && !text.startsWith(ASYNC_FAILURE)) return
    completions += 1
    if (completions === 1) settle(text)
  }
  const hostDone = error => {
    if (error === undefined || error === null) return print(ASYNC_COMPLETE)
    const label = typeof error === 'object' && 'name' in error
      ? `${error.name}: ${error.message}`
      : String(error)
    print(`${ASYNC_FAILURE}${label}`)
  }
  const context = vm.createContext({ print, $DONE: hostDone })
  try {
    for (const file of harness) new vm.Script(file.source, { filename: file.filename }).runInContext(context, { timeout: timeoutMs })
  } catch (error) {
    process.off('unhandledRejection', onRejection)
    return { status: 'fail', detail: `Harness failed: ${errorText(error)}` }
  }
  let caught
  try {
    script.runInContext(context, { timeout: timeoutMs })
  } catch (error) { caught = error }
  if (caught?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
    process.off('unhandledRejection', onRejection)
    return { status: 'fail', timeout: true, detail: 'Execution timed out' }
  }
  if (caught) {
    process.off('unhandledRejection', onRejection)
    return { status: 'fail', detail: `Unexpected runtime failure: ${errorText(caught)}` }
  }
  let timer
  const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs) })
  const outcome = await Promise.race([completion, rejected.then(() => 'rejected'), timedOut])
  clearTimeout(timer)
  // Drain microtasks and already-queued unhandled-rejection notifications
  // before judging, so a late rejection cannot be charged to the next test.
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  process.off('unhandledRejection', onRejection)
  if (completions > 1) return { status: 'fail', detail: 'Async test completed more than once' }
  if (rejection !== undefined) return { status: 'fail', detail: `Unhandled rejection: ${errorText(rejection)}` }
  if (outcome === 'timeout') return { status: 'fail', timeout: true, detail: `Async test did not complete within ${timeoutMs}ms` }
  if (outcome === ASYNC_COMPLETE) return { status: 'pass' }
  return { status: 'fail', detail: `Async test failed: ${outcome.slice(ASYNC_FAILURE.length)}` }
}

export async function executeAsyncVariant({ source, filename, metadata, mode, harness, compile, runtime = 'auto', timeoutMs = 1000 }) {
  // Parse/early negatives fail before evaluation, and Test262 runtime negatives
  // are synchronous throws; the synchronous judge already covers both.
  if (metadata.negative) return executeVariant({ source, filename, metadata, mode, harness, compile, runtime, timeoutMs })
  const input = mode === 'strict' ? `"use strict";\n${source}` : source
  for (const engine of ['native', 'vm']) {
    let script
    try {
      const code = engine === 'vm' ? compile(input, { filename, runtime }).code : input
      script = new vm.Script(code, { filename: engine === 'vm' ? `${filename}.compiled.js` : filename })
    } catch (error) {
      const kind = engine === 'vm' && error?.stage === 'parse' ? 'compile' : 'syntax'
      return { status: 'fail', engine, detail: `Unexpected ${kind} failure: ${errorText(error)}` }
    }
    const outcome = await runAsyncEngine(script, harness, timeoutMs)
    if (outcome.status !== 'pass') return { ...outcome, engine }
  }
  return { status: 'pass' }
}
