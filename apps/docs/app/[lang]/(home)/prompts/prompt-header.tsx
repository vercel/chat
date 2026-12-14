import { JsonLd } from "@/components/geistdocs/json-ld";
import {
  absoluteUrl,
  breadcrumbNode,
  jsonLdGraph,
  webPageNode,
} from "@/lib/geistdocs/jsonld";
import {
  libraryDescription,
  libraryTitle,
  type Prompt,
  prompts,
} from "@/lib/prompts";

export function PromptHeader({ prompt }: { prompt?: Prompt }) {
  const name = prompt?.title ?? libraryTitle;
  const description = prompt?.lead ?? libraryDescription;
  const url = absoluteUrl(prompt ? `/prompts/${prompt.slug}` : "/prompts");
  const breadcrumbs = [{ name: libraryTitle, url: "/prompts" }];
  if (prompt) {
    breadcrumbs.push({ name, url });
  }
  const graph = jsonLdGraph([
    webPageNode({
      name,
      description,
      url,
      type: prompt ? "WebPage" : "CollectionPage",
      mainEntityId: prompt ? undefined : `${url}#prompts`,
    }),
    breadcrumbNode(url, breadcrumbs),
    ...(prompt
      ? []
      : [
          {
            "@type": "ItemList",
            "@id": `${url}#prompts`,
            itemListElement: prompts.map((item, index) => ({
              "@type": "ListItem",
              position: index + 1,
              name: item.title,
              url: absoluteUrl(`/prompts/${item.slug}`),
            })),
          },
        ]),
  ]);
  if (!prompt) {
    return (
      <>
        <JsonLd data={graph} />
        <header className="mt-(--fd-nav-height) space-y-4 px-4 pt-16 pb-8 sm:pt-24">
          <h1 className="text-balance text-heading-40 sm:text-heading-48">
            {name}
          </h1>
          <p className="max-w-2xl text-[15px] text-muted-foreground leading-[1.55]">
            {description}
          </p>
        </header>
      </>
    );
  }

  return (
    <header className="mt-6 mb-12 md:mt-7 md:mb-16">
      <JsonLd data={graph} />
      <h1 className="text-balance font-[540] text-[35px] leading-[1.1] tracking-[-0.05em] md:text-[40px] lg:text-[48px]">
        {name}
      </h1>
      <p className="mt-2.5 max-w-[620px] text-balance text-base text-gray-900 leading-[1.55] tracking-[-0.017em] md:mt-3.5 md:text-lg">
        {description}
      </p>
    </header>
  );
}
