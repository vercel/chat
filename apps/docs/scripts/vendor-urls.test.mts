import assert from "node:assert/strict";
import { test } from "node:test";

const baseUrl = process.env.DOCS_BASE_URL ?? "http://localhost:3000";

for (const path of [
  "/adapters/vendor-official/resend?from=docs",
  "/adapters/vendor-official/cloudflare-agents.md",
  "/adapters/vendor-official/resend/og",
  "/en/adapters/vendor-official/resend/og",
  "/adapters.mdx/vendor-official/resend",
  "/docs/contributing/vendor-official",
  "/docs/contributing/vendor-official.mdx",
  "/llms.mdx/contributing/vendor-official",
  "/og/contributing/vendor-official/image.png",
]) {
  test(`permanently redirects ${path} to the corresponding vendor URL`, async () => {
    const response = await fetch(new URL(path, baseUrl), {
      redirect: "manual",
    });
    assert.equal(response.status, 308);
    const location = response.headers.get("location");
    assert.ok(location);
    const target = new URL(location, baseUrl);
    assert.equal(
      target.href,
      new URL(path.replace("vendor-official", "vendor"), baseUrl).href
    );
    const page = await fetch(target);
    assert.equal(page.status, 200);
    // The docs proxy strips the default locale. Do not accept a directory fallback.
    assert.equal(page.url, target.href.replace("/en/", "/"));
    await page.body?.cancel();
  });
}
