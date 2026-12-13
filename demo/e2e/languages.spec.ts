import { expect, test } from '@playwright/test';

test('the English page and its FAQ are available without JavaScript', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.goto('./');
    await page.locator('#language-switch').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page).toHaveTitle(/Online JavaScript compiler/);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://momeak9.github.io/script-vm-next/en/');
    await expect(page.locator('link[hreflang]')).toHaveCount(2);
    await expect(page.locator('.doc-links a[href$="playground.md"]')).toBeVisible();
    const graph = JSON.parse(await page.locator('script[type="application/ld+json"]').innerText())['@graph'];
    const faq = graph.find((node: Record<string, unknown>) => node['@type'] === 'FAQPage');
    expect(faq.inLanguage).toEqual('en');
    const details = page.locator('#faq details');
    await expect(details).toHaveCount(faq.mainEntity.length);
    for (const [i, entry] of faq.mainEntity.entries()) {
      await expect(details.nth(i).locator('summary')).toHaveText(entry.name);
      await expect(details.nth(i).locator('p')).toHaveText(entry.acceptedAnswer.text);
    }
    await page.locator('#language-switch').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  } finally {
    await context.close();
  }
});

test('the English playground compiles and runs each localized example on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('en/');
  await expect(page.locator('#language-switch')).toBeVisible();
  await expect(page.locator('#run-button')).toBeEnabled();
  for (const [id, result] of Object.entries({
    closures: 'hello, vm: 42', classes: 'Getter → 142', async: 'Done ✓',
    iteration: '9007199254740993', 'es6-compatibility': 'Template reuse → true',
  })) {
    await page.locator('#example-select').selectOption(id);
    await page.locator('#run-button').click();
    await expect(page.locator('#run-status-text')).toHaveText('Completed');
    await expect(page.locator('#console-output')).toContainText(result);
    await expect(page.locator('.studio')).not.toContainText(/\p{Script=Han}/u);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  }
});

test('language links transfer edits once without executing them or including them in the URL', async ({ page }) => {
  await page.goto('./');
  await page.locator('#example-select').selectOption('classes');
  const source = page.locator('#source-editor .cm-content');
  await source.fill('console.log("draft-123");');
  await page.locator('#language-switch').click();
  await expect(page).toHaveURL(/\/en\/$/);
  await expect(page.locator('#example-select')).toHaveValue('classes');
  await expect(source).toContainText('draft-123');
  await expect(page.locator('#run-status-text')).toHaveText('Not run yet');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('draft-123');
  await page.locator('#reset-button').click();
  await expect(source).toContainText('Alex');
  await source.fill('const broken = ;');
  await page.locator('#compile-button').click();
  await expect(page.locator('#error-title')).toHaveText('Compilation failed');
  await expect(page.locator('#error-panel')).toBeVisible();
  await page.locator('#language-switch').click();
  await expect(page.locator('#error-title')).toHaveText('编译失败');
  await expect(page.locator('#error-panel')).toBeVisible();
});

test('blocked storage does not silently discard source on a language change', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() { throw new DOMException('Storage unavailable', 'SecurityError'); },
    });
  });
  await page.goto('en/');
  const source = page.locator('#source-editor .cm-content');
  await source.fill('console.log("keep me");');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#language-switch').click();
  await expect(page).toHaveURL(/\/en\/$/);
  await expect(source).toContainText('keep me');
  await page.locator('#reset-button').click();
  await page.locator('#language-switch').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
});
