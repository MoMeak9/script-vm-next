import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

// Uses the built plugin (`pnpm build`), the same artifact the package ships.
const repository = path.resolve(__dirname, '..', '..');
const pluginUrl = pathToFileURL(path.join(repository, 'dist', 'vite.mjs')).href;

const files: Record<string, string> = {
  'index.html': '<!doctype html><meta charset="utf-8"><title>hmr</title><p id="value"></p><p id="other"></p><p id="self"></p><script type="module" src="/src/main.mjs"></script>',
  'package.json': JSON.stringify({ name: 'plugin-hmr-fixture', private: true, type: 'module' }),
  'src/child.mjs': "export const value = 'child-1';\n",
  'src/sibling.mjs': "window.__siblingEvaluations = (window.__siblingEvaluations || 0) + 1;\nexport const other = 'sibling';\n",
  'src/self.mjs': [
    "export const selfValue = 'self-1';",
    "document.getElementById('self').textContent = selfValue;",
    'if (import.meta.hot) import.meta.hot.accept();', '',
  ].join('\n'),
  'src/main.mjs': [
    "import { value } from './child.mjs';",
    "import { other } from './sibling.mjs';",
    "import './self.mjs';",
    "document.getElementById('value').textContent = value;",
    "document.getElementById('other').textContent = other;",
    'if (import.meta.hot) {',
    "  import.meta.hot.accept('./child.mjs', (module) => { document.getElementById('value').textContent = module.value; });",
    '}', '',
  ].join('\n'),
};

test('Vite dev applies HMR updates to per-module protected modules', async ({ page }) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'script-vm-hmr-')));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), source);
  }
  const { createServer } = await import('vite');
  const { scriptVmNext } = await import(pluginUrl);
  const plugin = scriptVmNext({ mode: 'per-module', include: ['src/child.mjs', 'src/sibling.mjs', 'src/self.mjs'] });
  // Count how often each protected module is transformed.
  const transforms = new Map<string, number>();
  const hook = plugin.transform;
  const handler = typeof hook === 'function' ? hook : hook.handler;
  const counted = function (this: unknown, code: string, id: string, ...rest: unknown[]) {
    const name = path.basename(id.replace(/[?#].*$/, ''));
    transforms.set(name, (transforms.get(name) ?? 0) + 1);
    return handler.call(this, code, id, ...rest);
  };
  plugin.transform = typeof hook === 'function' ? counted : { ...hook, handler: counted };

  const server = await createServer({
    root, configFile: false, logLevel: 'silent', plugins: [plugin],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  try {
    await server.listen();
    await page.goto(server.resolvedUrls!.local[0]);
    await expect(page.locator('#value')).toHaveText('child-1');
    await expect(page.locator('#other')).toHaveText('sibling');
    await expect(page.locator('#self')).toHaveText('self-1');
    // Survives HMR, but not a full page reload.
    await page.evaluate(() => { (window as unknown as { __pageMarker: string }).__pageMarker = 'kept'; });
    const siblingTransforms = transforms.get('sibling.mjs');
    expect(siblingTransforms).toBe(1);

    // Change only the protected child: the plain parent accepts it.
    const childTransforms = transforms.get('child.mjs')!;
    writeFileSync(path.join(root, 'src/child.mjs'), "export const value = 'child-2';\n");
    await expect(page.locator('#value')).toHaveText('child-2');
    expect(await page.evaluate(() => (window as unknown as { __pageMarker?: string }).__pageMarker)).toBe('kept');
    expect(await page.evaluate(() => (window as unknown as { __siblingEvaluations: number }).__siblingEvaluations)).toBe(1);
    expect(transforms.get('child.mjs')).toBe(childTransforms + 1);
    expect(transforms.get('sibling.mjs')).toBe(siblingTransforms);
    // The served child is virtualized, not the source text.
    const served = await (await page.request.get(new URL('/src/child.mjs', server.resolvedUrls!.local[0]).href)).text();
    expect(served).toContain('__vm_runtime_run');

    // A protected module that accepts itself through import.meta.hot.
    writeFileSync(path.join(root, 'src/self.mjs'), readFileSync(path.join(root, 'src/self.mjs'), 'utf8').replace('self-1', 'self-2'));
    await expect(page.locator('#self')).toHaveText('self-2');
    expect(await page.evaluate(() => (window as unknown as { __pageMarker?: string }).__pageMarker)).toBe('kept');
    expect(transforms.get('sibling.mjs')).toBe(siblingTransforms);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
