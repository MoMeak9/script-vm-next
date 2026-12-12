// Executes one compiled (or native) acceptance entry in a fresh process and
// prints timing and memory facts. Modes:
//   default  import the module and await its default export
//   global   import a script and await its globalThis.__acceptanceResult
//   hot      import the module and time repeated synchronous compute() calls
import { pathToFileURL } from 'node:url'

const [file, mode = 'default', repeatsArgument = '200'] = process.argv.slice(2)
if (!file) throw new Error('Usage: node execute.mjs <file> [default|global|hot] [repeats]')

const started = process.hrtime.bigint()
const module = await import(pathToFileURL(file).href)
const importMs = Number(process.hrtime.bigint() - started) / 1e6

let result
let hot
if (mode === 'global') {
  result = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('acceptance global result timed out')), 10_000)
    const check = () => {
      if (globalThis.__acceptanceResult !== undefined) {
        clearTimeout(deadline)
        resolve(globalThis.__acceptanceResult)
      } else {
        setTimeout(check, 1)
      }
    }
    check()
  })
} else if (mode === 'hot') {
  const repeats = Number(repeatsArgument)
  const records = [
    { name: 'alpha', amount: 2 },
    { name: 'beta', amount: 5 },
    { name: 'gamma', amount: 7 },
  ]
  const startedHot = process.hrtime.bigint()
  for (let index = 0; index < repeats; index += 1) result = module.compute(records)
  const totalMs = Number(process.hrtime.bigint() - startedHot) / 1e6
  hot = { repeats, totalMs: Number(totalMs.toFixed(3)), perCallMs: Number((totalMs / repeats).toFixed(6)), result }
  result = undefined
} else {
  const exported = module.default ?? module.run
  if (typeof exported !== 'function') throw new Error(`${file} has no callable default export`)
  result = await exported()
}

const memory = process.memoryUsage()
console.log(JSON.stringify({
  file,
  importMs: Number(importMs.toFixed(3)),
  result,
  hot,
  rss: memory.rss,
  heapUsed: memory.heapUsed,
  maxRss: process.resourceUsage().maxRSS * 1024,
}))
