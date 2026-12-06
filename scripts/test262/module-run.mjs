// Child process for the module audit: load the Test262 harness into the global
// scope as ordinary scripts, then import one module and report the outcome.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const [root, includes, file] = process.argv.slice(2)
let outcome
try {
  for (const name of ['sta.js', 'assert.js', ...JSON.parse(includes)]) {
    vm.runInThisContext(readFileSync(join(root, 'harness', name), 'utf8'), { filename: `harness/${name}` })
  }
} catch (error) {
  outcome = { harness: true, name: error?.constructor?.name ?? 'Error', message: String(error?.message ?? error) }
}
if (!outcome) {
  try {
    await import(pathToFileURL(file).href)
    outcome = { ok: true }
  } catch (error) {
    outcome = { ok: false, name: error?.constructor?.name ?? typeof error, message: String(error?.message ?? error) }
  }
}
process.stdout.write(JSON.stringify(outcome))
