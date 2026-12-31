import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

// Run against the built docs site, where Next.js enables link prefetching.
test("More adapters opens the selected adapter without reloading the document", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      baseURL: process.env.DOCS_BASE_URL ?? "http://localhost:3000",
    });
    // Enter via the directory so the related cards render in a hydrated app.
    await page.goto("/adapters");
    const slack = "/adapters/official/slack";
    await page.locator(`#adapters-results a[href="${slack}"]`).click();
    await page.waitForURL(slack);
    const card = page
      .locator(
        'section[aria-labelledby="more-adapters"] a[href^="/adapters/official/"]'
      )
      .first();
    const href = await card.getAttribute("href");
    assert.ok(href);
    const name = await card.locator('[data-slot="card-title"]').innerText();
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);

    await card.click();
    await page.waitForURL(href);
    await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
  } finally {
    await browser.close();
  }
});
