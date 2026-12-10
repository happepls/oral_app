const { test, expect } = require('@playwright/test');

test('login language choice persists on the completed Recall route @critical', async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: testInfo.project.use.viewport,
  });
  try {
    const page = await context.newPage();
    await page.route(/tawk\.to|accounts\.google\.com/, route => route.abort());
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/daily-state')) {
        return route.fulfill({ json: { success: true, data: { completed: true, switch_count: 2 } } });
      }
      return route.fulfill({ status: 401, json: {} });
    });

    await page.goto(`${baseURL}/login`);
    await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
    await page.getByRole('combobox', { name: '界面语言' }).selectOption('en');
    await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Interface language' })).toHaveValue('en');

    await page.goto(`${baseURL}/recall`);
    await expect(page.getByRole('heading', { name: "Today's recall is complete!" })).toBeVisible();
    await expect(page.getByText('You passed every sentence in this set.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Practice the next set (1 left)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back to Home' })).toBeVisible();
    await expect(page.locator('#root')).not.toContainText(/\p{Script=Han}/u);
    await page.screenshot({ path: testInfo.outputPath('recall-en.png') });
  } finally {
    await context.close();
  }
});
