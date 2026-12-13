import { expect, test } from '@playwright/test';
import { compileSource } from '../../src/core';

test('document.all remains a receiver and a non-nullish value (#68)', async ({ page }) => {
  const source = `
    const all = document.all;
    let calls = 0;
    const fallback = () => ++calls;
    const box = { value: all };
    box.value ??= fallback();
    all.__vmMethod ??= function () { return this === all; };
    globalThis.result = [
      (all ?? fallback()) === all, box.value === all, all?.length === all.length,
      all.__vmMethod?.(), delete all?.__vmMethod, '__vmMethod' in all, calls
    ];
  `;
  for (const mode of ['native', 'auto', 'full'] as const) {
    await page.goto('about:blank');
    const content = mode === 'native' ? source : compileSource(source, { runtime: mode }).code;
    await page.addScriptTag({ content });
    expect(await page.evaluate(() => globalThis.result), mode).toEqual([true, true, true, true, true, false, 0]);
  }
});
