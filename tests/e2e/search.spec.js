import { test, expect } from '@playwright/test';

test.describe('Search', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(
      () => document.getElementById('app')?.children.length > 0,
      { timeout: 10000 },
    );
    await expect(page.locator('input[type="search"]').first()).toBeEnabled({
      timeout: 15000,
    });
  });

  test('should expand popover on focus and show results for a service number', async ({
    page,
  }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await expect(page.locator('#search-popover.expand')).toBeVisible({
      timeout: 5000,
    });
    expect(
      await page.locator('#search-popover .popover-list li').count(),
    ).toBeLessThanOrEqual(50);
    await search.fill('133');
    await expect(
      page.locator('#search-popover .popover-list li a').first(),
    ).toBeVisible({ timeout: 5000 });
  });

  test('should keep the expanded mobile search sheet within 80% of the viewport', async ({
    page,
  }, testInfo) => {
    test.skip(!testInfo.project.name.startsWith('Mobile'));

    await page.locator('input[type="search"]').first().click();
    const searchPopover = page.locator('#search-popover');
    await expect(searchPopover).toHaveClass(/expand/);

    await expect
      .poll(async () =>
        searchPopover.evaluate((el) => {
          const pane = el.parentElement;
          return pane.getBoundingClientRect().height / window.innerHeight;
        }),
      )
      .toBeLessThanOrEqual(0.801);
  });

  test('should find service numbers when hyphens are omitted', async ({ page }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('mf5');

    await expect(
      page
        .locator('#search-popover b.service-tag')
        .filter({ hasText: /^MF-5$/ }),
    ).toBeVisible({ timeout: 5000 });
  });

  test('should remove inactive search results after selecting a route', async ({
    page,
    isMobile,
  }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('293-ZA');

    const route = page
      .locator('#search-popover a')
      .filter({ has: page.locator('b.service-tag', { hasText: /^293-ZA$/ }) })
      .first();
    await expect(route).toBeVisible({ timeout: 5000 });
    await route.click();

    await expect(page.locator('#service-popover.expand')).toBeVisible({
      timeout: 5000,
    });
    if (isMobile) {
      // On mobile, the search sheet slides off-screen and its results unmount.
      await expect(
        page.locator('#search-popover .popover-list'),
      ).toHaveCount(0);
    } else {
      // On desktop, the search sidebar stays pinned and visible, so its
      // results must remain mounted rather than disappearing.
      await expect(
        page.locator('#search-popover .popover-list'),
      ).toBeVisible();
    }
  });

  test('should find stops by name', async ({ page }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('majestic');
    await expect(
      page.locator('#search-popover .popover-list li .stop-name').first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(
      page.locator('#search-popover .popover-list li .stop-tag'),
    ).toHaveCount(0);
  });

  test('should not find stops by ID when stop IDs are disabled', async ({
    page,
  }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('00heTtot');
    await expect(page.locator('#search-popover .nada')).toBeVisible({
      timeout: 5000,
    });
  });

  test('should show no-results for gibberish', async ({ page }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('zzzzxyznonexistent99999');
    await expect(page.locator('#search-popover .nada')).toBeVisible({
      timeout: 5000,
    });
  });

  test('should navigate to stop page on result click', async ({ page }) => {
    const search = page.locator('input[type="search"]').first();
    await search.click();
    await search.fill('majestic');
    const firstResult = page
      .locator('#search-popover .popover-list li a')
      .filter({ has: page.locator('.stop-name') })
      .first();
    await expect(firstResult).toBeVisible({ timeout: 5000 });
    await firstResult.click();
    await expect(page).toHaveURL(/stops/, { timeout: 5000 });
  });
});
