import {
  type AdapterFeatures,
  type AdapterType,
  getCatalogEntry,
} from "@chat-adapter/catalog";
import { createRelativeLink } from "fumadocs-ui/mdx";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ComponentProps, FC } from "react";
import { AdapterHero } from "@/components/geistdocs/adapter-hero";
import { DocsBody, DocsPage } from "@/components/geistdocs/docs-page";
import { FeatureSupport } from "@/components/geistdocs/feature-support";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { getMDXComponents } from "@/components/geistdocs/mdx-components";
import { Upsell } from "@/components/geistdocs/upsell";
import { getAdapterJsonLd } from "@/lib/geistdocs/adapter-jsonld";
import { adaptersSource } from "@/lib/geistdocs/adapters-source";
import { AdapterNotice } from "../../../components/adapter-notice";
import { getAdapterPrompt } from "../../../components/adapter-prompt";

const EXTERNAL_HREF_PATTERN = /^https?:\/\//i;

type MdxLinkProps = ComponentProps<"a">;

const wrapWithNofollow = (BaseLink: FC<MdxLinkProps>): FC<MdxLinkProps> => {
  const NofollowExternalLink: FC<MdxLinkProps> = (props) => {
    if (props.href && EXTERNAL_HREF_PATTERN.test(props.href)) {
      const { children, ...rest } = props;
      return (
        <a {...rest} rel="nofollow ugc noopener noreferrer" target="_blank">
          {children}
        </a>
      );
    }
    return <BaseLink {...props} />;
  };
  return NofollowExternalLink;
};

interface AdapterFrontmatter {
  community?: boolean;
  description: string;
  logo?: string;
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
  const page = adaptersSource.getPage(["community", slug], lang);

  if (!page) {
    notFound();
  }

  const data = page.data as unknown as AdapterFrontmatter;
  const adapter = getCatalogEntry(slug);
  const prompt = getAdapterPrompt(page);
  const markdownPath = `/adapters/community/${slug}.md`;
  const jsonLd = getAdapterJsonLd({
    adapter,
    group: "community",
    packageName: data.packageName,
    slug,
    tagline: data.tagline,
    title: data.title,
  });
  const MDX = page.data.body;
  const BoundFeatureSupport = renderBoundFeatureSupport(
    adapter?.features,
    data.type
  );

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
          community
          logo={data.logo}
          name={data.title}
          packageName={data.packageName}
          sourceUrl={adapter?.sourceUrl}
          tagline={data.tagline}
        />
        <AdapterNotice adapter={adapter} group="community" />
        <MDX
          components={getMDXComponents({
            ...prompt.components,
            a: wrapWithNofollow(createRelativeLink(adaptersSource, page)),
            FeatureSupport: BoundFeatureSupport,
          })}
        />
        {prompt.afterBody}
      </DocsBody>
    </DocsPage>
  );
};

export const generateStaticParams = () =>
  adaptersSource
    .generateParams()
    .filter((entry) => entry.slug?.[0] === "community")
    .map((entry) => ({ lang: entry.lang, slug: entry.slug?.[1] }));

export const generateMetadata = async ({
  params,
}: {
  params: Promise<PageParams>;
}): Promise<Metadata> => {
  const { slug, lang } = await params;
  const page = adaptersSource.getPage(["community", slug], lang);

  if (!page) {
    return {};
  }

  return {
    title: page.data.title,
    description: page.data.description,
    openGraph: {
      title: page.data.title,
      images: `/${lang}/adapters/community/${slug}/og`,
    },
    twitter: {
      card: "summary_large_image",
    },
    alternates: {
      canonical: `/adapters/community/${slug}`,
      types: {
        "text/markdown": `/adapters/community/${slug}.md`,
      },
    },
  };
};

export default Page;
