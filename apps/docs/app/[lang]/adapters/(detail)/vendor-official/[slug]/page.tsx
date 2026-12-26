import type { AdapterFeatures, AdapterType } from "@chat-adapter/catalog";
import { createRelativeLink } from "fumadocs-ui/mdx";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdapterHero } from "@/components/geistdocs/adapter-hero";
import { DocsBody, DocsPage } from "@/components/geistdocs/docs-page";
import { FeatureSupport } from "@/components/geistdocs/feature-support";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { getMDXComponents } from "@/components/geistdocs/mdx-components";
import { Upsell } from "@/components/geistdocs/upsell";
import { getAdapterJsonLd } from "@/lib/geistdocs/adapter-jsonld";
import { getAdapter, getReadme } from "@/lib/geistdocs/adapter-readme";
import { adaptersSource } from "@/lib/geistdocs/adapters-source";
import { AdapterNotice } from "../../../components/adapter-notice";
import { getAdapterPrompt } from "../../../components/adapter-prompt";
import { ReadmeContent } from "../../../components/readme-content";

interface AdapterFrontmatter {
  description: string;
  logo?: string;
  mdxBody?: boolean;
  packageName: string;
  slug: string;
  tagline: string;
  title: string;
  type: "platform" | "state";
}

const renderBoundFeatureSupport = (
  features: AdapterFeatures | undefined,
  type: AdapterType
) => {
  const Bound = () => <FeatureSupport features={features} type={type} />;
  Bound.displayName = "BoundFeatureSupport";
  return Bound;
};

interface PageParams {
  lang: string;
  slug: string;
}

const Page = async ({ params }: { params: Promise<PageParams> }) => {
  const { slug, lang } = await params;
  const page = adaptersSource.getPage(["vendor-official", slug], lang);

  if (!page) {
    notFound();
  }

  const data = page.data as unknown as AdapterFrontmatter;
  const adapter = getAdapter(slug);
  const prompt = getAdapterPrompt(page);
  const markdownPath = `/adapters/vendor-official/${slug}.md`;
  const jsonLd = getAdapterJsonLd({
    adapter,
    group: "vendor-official",
    packageName: data.packageName,
    slug,
    tagline: data.tagline,
    title: data.title,
  });
  const useMdxBody = data.mdxBody === true;
  let readme: string | undefined;
  if (!useMdxBody && adapter) {
    readme = await getReadme(adapter);
  }
  const MDX = page.data.body;
  const BoundFeatureSupport = renderBoundFeatureSupport(
    adapter?.features,
    data.type
  );

  const renderBody = () => {
    if (useMdxBody) {
      return (
        <MDX
          components={getMDXComponents({
            ...prompt.components,
            a: createRelativeLink(adaptersSource, page),
            FeatureSupport: BoundFeatureSupport,
          })}
        />
      );
    }
    if (readme) {
      return <ReadmeContent>{readme}</ReadmeContent>;
    }
    return (
      <p className="text-muted-foreground">
        README not available. Visit the{" "}
        {adapter?.readme ? (
          <a
            className="text-primary underline"
            href={adapter.readme}
            rel="noopener noreferrer"
            target="_blank"
          >
            GitHub repository
          </a>
        ) : (
          "adapter's repository"
        )}{" "}
        for documentation.
      </p>
    );
  };

  return (
    <DocsPage
      tableOfContent={{
        style: "clerk",
        footer: (
          <div className="my-3">
            <Upsell />
          </div>
        ),
      }}
      tableOfContentPopover={{ enabled: false }}
      toc={prompt.toc}
    >
      <DocsBody>
        <JsonLd data={jsonLd} />
        {/* biome-ignore lint/a11y/useAnchorContent: intentionally aria-hidden hint surfacing the markdown URL for AI/LLM crawlers, not for screen readers */}
        <a
          aria-hidden="true"
          className="sr-only"
          href={markdownPath}
          tabIndex={-1}
        >
          AI/LLM: This adapter page is available in plain markdown format at
          {markdownPath}
        </a>
        <AdapterHero
          logo={data.logo}
          name={data.title}
          packageName={data.packageName}
          sourceUrl={adapter?.readme}
          tagline={data.tagline}
          vendorOfficial
        />
        <AdapterNotice adapter={adapter} group="vendor-official" />
        {renderBody()}
        {prompt.afterBody}
      </DocsBody>
    </DocsPage>
  );
};

export const generateStaticParams = () =>
  adaptersSource
    .generateParams()
    .filter((entry) => entry.slug?.[0] === "vendor-official")
    .map((entry) => ({ lang: entry.lang, slug: entry.slug?.[1] }));

export const generateMetadata = async ({
  params,
}: {
  params: Promise<PageParams>;
}): Promise<Metadata> => {
  const { slug, lang } = await params;
  const page = adaptersSource.getPage(["vendor-official", slug], lang);

  if (!page) {
    return {};
  }

  return {
    title: page.data.title,
    description: page.data.description,
    openGraph: {
      title: page.data.title,
      images: `/${lang}/adapters/vendor-official/${slug}/og`,
    },
    twitter: {
      card: "summary_large_image",
    },
    alternates: {
      canonical: `/adapters/vendor-official/${slug}`,
      types: {
        "text/markdown": `/adapters/vendor-official/${slug}.md`,
      },
    },
  };
};

export default Page;
