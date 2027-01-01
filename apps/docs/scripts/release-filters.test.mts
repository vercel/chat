import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

// Run against the production docs build. Slack has both shared and adapter-only changes on this date.
test("a package filter combines shared and package-first notes under one heading", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      baseURL: process.env.DOCS_BASE_URL ?? "http://localhost:3000",
    });
    await page.goto("/changelog");
    const day = page.locator('section:has(> time[datetime="2026-12-14"])');
    await day.locator("summary").first().click();
    const headings = day.locator("h3:visible");
    const original = await headings.allInnerTexts();
    const pkg = day.getByRole("combobox");
    const search = day.getByRole("searchbox");
    await pkg.selectOption("@chat-adapter/slack");
    assert.equal(await day.locator("li:visible").count(), 4);
    assert.deepEqual(await headings.allInnerTexts(), [
      "@chat-adapter/slack\n4",
    ]);
    await search.fill("slack.code.create");
    assert.deepEqual(await headings.allInnerTexts(), [
      "@chat-adapter/slack\n1",
    ]);
    await search.fill("no-such-change-in-this-release");
    assert.equal(await headings.count(), 0);
    await search.clear();
    await pkg.selectOption("");
    assert.deepEqual(await headings.allInnerTexts(), original);

    // Same-day releases still need their version labels and separate counts.
    const multi = page.locator('section:has(> time[datetime="2026-12-08"])');
    await multi.locator("summary").first().click();
    await multi.getByRole("combobox").selectOption("chat");
    assert.deepEqual(await multi.locator("h3:visible").allInnerTexts(), [
      "v4.47.0\n1 change",
      "v4.46.0\n3 changes",
    ]);
  } finally {
    await browser.close();
  }
});
