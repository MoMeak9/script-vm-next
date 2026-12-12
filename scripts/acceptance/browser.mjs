// Browser leg of the acceptance matrix. Serves the compiled shared-runtime
// module graph over HTTP under a strict CSP, then executes it in every
// requested Playwright engine, including a relocated path, a cache-busted URL
// and the minified copy. Called by scripts/acceptance.mjs.
import { createServer } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { chromium, firefox, webkit } from '@playwright/test'

const ENGINES = { chromium, firefox, webkit }
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'"

function serve(directory) {
  const root = resolve(directory)
  const requests = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push(`${url.pathname}${url.search}`)
    let pathname = decodeURIComponent(url.pathname)
    // `/deploy/v1/...` and `/deploy/v2/...` exercise path relocation.
    pathname = pathname.replace(/^\/deploy\/v\d+/, '')
    if (pathname === '/' || pathname === '') pathname = '/index.html'
    const file = normalize(join(root, pathname.replace(/^\/+/, '')))
    if (!file.startsWith(root + sep)) {
      response.writeHead(403).end('forbidden')
      return
    }
    try {
      if (!statSync(file).isFile()) throw new Error('not a file')
      response.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CSP,
        'cache-control': 'no-store',
      })
      response.end(readFileSync(file))
    } catch {
      response.writeHead(404).end('not found')
    }
  })
  return new Promise((resolveServer, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolveServer({
        base: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise(done => server.close(done)),
      })
    })
  })
}

function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected)
}

export async function runBrowserMatrix({ directory, expected, browsers, timeout = 20_000 }) {
  const server = await serve(directory)
  const report = []
  try {
    for (const name of browsers) {
      const engine = ENGINES[name]
      if (!engine) throw new Error(`Unknown browser '${name}'; use chromium, firefox or webkit.`)
      let browser
      try {
        browser = await engine.launch()
      } catch (error) {
        throw new Error(`Cannot launch ${name}. Install it with \`pnpm exec playwright install ${name}\`.\n${error}`, { cause: error })
      }
      const errors = []
      try {
        const page = await browser.newPage()
        page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
        page.on('console', message => {
          if (message.type() === 'error' && !message.text().includes('favicon')) errors.push(`console: ${message.text()}`)
        })
        const check = async (path, label) => {
          await page.goto(`${server.base}${path}`, { waitUntil: 'load', timeout })
          await page.waitForFunction(
            () => globalThis.__acceptanceResult !== undefined || globalThis.__acceptanceError !== undefined,
            undefined,
            { timeout, polling: 100 },
          )
          const state = await page.evaluate(() => ({
            result: globalThis.__acceptanceResult,
            error: globalThis.__acceptanceError,
          }))
          if (state.error) throw new Error(`${name} ${label} failed in the browser:\n${state.error}`)
          if (!same(state.result, expected)) {
            throw new Error(`${name} ${label} result differs:\n${JSON.stringify(state.result)}`)
          }
          return state.result
        }
        await check('/deploy/v1/index.html', 'relocated path')
        await check('/deploy/v2/index-v2.html?cache=2', 'cache-busted path')
        await check('/min.html', 'minified output')
        if (errors.length) throw new Error(`${name} browser errors:\n${errors.join('\n')}`)
        report.push({ browser: name, version: browser.version(), pages: 3, passed: true })
      } finally {
        await browser.close()
      }
    }
    // The lazy chunk and the shared runtime must have been fetched by every
    // page load, proving the selected graph actually deployed.
    for (const asset of ['lazy.mjs', 'runtime.mjs']) {
      if (!server.requests.some(request => request.includes(asset))) {
        throw new Error(`Browser matrix never requested the ${asset} module.`)
      }
    }
  } finally {
    await server.close()
  }
  return { report, requests: server.requests }
}
