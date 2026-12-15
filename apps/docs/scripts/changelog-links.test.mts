import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type Browser, chromium } from "playwright";

// Geistdocs runs remarkSteps before remarkHeading. The step number in the
// Markdown source isn't part of the rendered heading ID.
const steps = [
  { story: "gmail", adapter: "gmail", heading: "Select the intake label" },
  { story: "twitch", adapter: "twitch", heading: "Subscribe to chat events" },
  {
    story: "x-adapter",
    adapter: "x",
    heading: "Register a webhook and subscriptions",
  },
];

describe("Changelog links to numbered adapter setup steps", () => {
  let browser: Browser;
  before(async () => {
    browser = await chromium.launch();
  });
  after(() => browser.close());

  for (const { story, adapter, heading } of steps) {
    test(`${story} navigates to ${heading}`, async () => {
      const page = await browser.newPage({
        baseURL: process.env.DOCS_BASE_URL ?? "http://localhost:3000",
      });
      const path = `/adapters/official/${adapter}`;
      await page.goto(`/changelog/${story}`);
      await page.locator(`article a[href^="${path}#"]`).click();
      await page.waitForURL(
        (url) => url.pathname === path && url.hash.length > 0
      );

      const target = page.getByRole("heading", { name: heading, exact: true });
      const id = await target.getAttribute("id");
      assert.ok(id);
      assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), id);
      await page.waitForFunction((headingId) => {
        const rect = document
          .getElementById(headingId)
          ?.getBoundingClientRect();
        return rect && rect.top >= 0 && rect.bottom <= window.innerHeight;
      }, id);
    });
  }
});
