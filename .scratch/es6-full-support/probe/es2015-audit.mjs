// ES2015 test262 coverage audit probe (planning evidence, non-gating). Usage: node es2015-audit.mjs <test262-checkout> <repo> <out.json>
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { cpus } from 'node:os'
const [root, repo, out] = process.argv.slice(2)
const { readMetadata, variants } = await import(join(repo, 'scripts/test262/metadata.mjs'))
const { runJobs } = await import(join(repo, 'scripts/test262/pool.mjs'))
const ES2015 = new Set(`destructuring-binding class generators default-parameters Symbol.iterator computed-property-names arrow-function Symbol destructuring-assignment rest-parameters let Symbol.toPrimitive new.target TypedArray Symbol.unscopables Proxy Symbol.toStringTag Reflect super const Set Map for-of WeakSet WeakMap Symbol.hasInstance Reflect.construct template Promise Uint8ClampedArray Uint8Array Uint32Array Uint16Array Int8Array Int32Array Int16Array Float64Array Float32Array DataView ArrayBuffer u180e __proto__ Symbol.match Symbol.replace Symbol.search Symbol.split Symbol.species Symbol.isConcatSpreadable`.split(' '))
const SKIP_DIRS = ['test/language/module-code', 'test/language/import', 'test/language/export']
const files = []
const walk = d => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : n.endsWith('.js') && !n.includes('_FIXTURE') && files.push(p) } }
walk(join(root, 'test/language'))
const jobs = [], excluded = {}
const ex = r => { excluded[r] = (excluded[r] ?? 0) + 1 }
for (const abs of files) {
  const path = relative(root, abs)
  if (SKIP_DIRS.some(d => path.startsWith(d))) { ex('module-dir'); continue }
  const src = readFileSync(abs, 'utf8')
  let md
  try { md = readMetadata(src) } catch { ex('metadata'); continue }
  if (md.flags?.includes('module') || md.flags?.includes('async') || md.flags?.includes('CanBlockIsTrue') || md.flags?.includes('CanBlockIsFalse')) { ex('flags'); continue }
  const bad = (md.features ?? []).filter(f => !ES2015.has(f))
  if (bad.length) { ex('post-es2015'); continue }
  if (src.includes('$262')) { ex('host-$262'); continue }
  for (const v of variants(md)) jobs.push({ root, path, metadata: md, runtime: 'auto', ...v })
}
console.error(`files=${files.length} jobs=${jobs.length}`, excluded)
const t0 = Date.now()
const results = await runJobs(jobs, { workers: Math.max(2, cpus().length - 1), timeoutMs: 10000 })
console.error(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
writeFileSync(out, JSON.stringify({ excluded, results: results.map(({ root, metadata, ...r }) => ({ ...r, features: metadata.features })) }))
const c = s => results.filter(r => r.status === s).length
console.error(`pass=${c('pass')} fail=${c('fail')} skip=${c('skip')} nativeFail=${results.filter(r => r.engine === 'native').length}`)
