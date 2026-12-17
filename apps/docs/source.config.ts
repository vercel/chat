import {
  defineGeistdocsSourceConfig,
  geistdocsFrontmatterSchema,
  geistdocsMetaSchema,
} from "@vercel/geistdocs/source-config";
import {
  defineCollections,
  defineDocs,
  frontmatterSchema,
} from "fumadocs-mdx/config";
import { z } from "zod";

// You can customise Zod schemas for frontmatter and `meta.json` here
// see https://fumadocs.dev/docs/mdx/collections
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: geistdocsFrontmatterSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

// Extends the base fumadocs schema rather than `geistdocsFrontmatterSchema`:
// extending the (already extended) geistdocs schema trips TypeScript's type
// instantiation depth limit, and adapter pages don't use the extra
// geistdocs-only frontmatter fields.
export const adapters = defineDocs({
  dir: "content/adapters",
  docs: {
    schema: frontmatterSchema.extend({
      packageName: z.string(),
      slug: z.string(),
      type: z.enum(["platform", "state"]),
      logo: z.string().optional(),
      tagline: z.string(),
      community: z.boolean().optional(),
      vendorOfficial: z.boolean().optional(),
      author: z.string().optional(),
      mdxBody: z.boolean().optional(),
    }),
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

export const changelog = defineCollections({
  type: "doc",
  dir: "content/changelog",
  files: ["*.mdx"],
  schema: z
    .object({
      title: z.string().trim().min(1),
      description: z.string().trim().min(1),
      date: z.iso.date(),
      version: z.string().trim().min(1).optional(),
      release: z
        .url({ protocol: /^https$/, hostname: /^github\.com$/ })
        .optional(),
    })
    .refine(({ version, release }) => Boolean(version) === Boolean(release), {
      message:
        "Provide both version and release, or omit both for an announcement.",
    }),
  postprocess: { includeProcessedMarkdown: true },
});

export default defineGeistdocsSourceConfig();
