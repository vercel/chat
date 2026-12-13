import { createSource } from "@vercel/geistdocs/source";
import { docs } from "@/.source/server";
import { config } from "./config";
import { vercelConnectTableMarkdown } from "./vercel-connect";

export const geistdocsSource = createSource({
  docs,
  config,
  id: "docs",
  label: "Docs",
  // The route group keeps guide URLs flat. Give only its index a distinct URL.
  slugs: ({ path, slugs }) =>
    path === "observability/(integrations)/index.mdx"
      ? [...slugs, "integrations"]
      : slugs,
  markdown: {
    components: { VercelConnectTable: vercelConnectTableMarkdown },
  },
});

// See https://fumadocs.dev/docs/headless/source-api for more info
export const source = geistdocsSource.source;
export const getPageImage = geistdocsSource.getPageImage;
export const getLLMText = geistdocsSource.getPageMarkdown;
