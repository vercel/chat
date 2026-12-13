import { JsonLd } from "@/components/geistdocs/json-ld";
import {
  absoluteUrl,
  breadcrumbNode,
  jsonLdGraph,
  webPageNode,
} from "@/lib/geistdocs/jsonld";
import { cn } from "@/lib/utils";
import { type Prompt, prompts } from "./prompts";

export const libraryTitle = "Prompt library";
export const libraryDescription =
  "Choose what to build with Chat SDK, then paste the prompt into your coding agent.";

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
  return (
    <header
      className={prompt ? "mt-6 mb-12 md:mt-7 md:mb-16" : "mb-10 md:mb-16"}
    >
      <JsonLd data={graph} />
      <h1 className="text-balance font-[540] text-[35px] leading-[1.1] tracking-[-0.05em] md:text-[40px] lg:text-[48px]">
        {name}
      </h1>
      <p
        className={cn(
          "mt-2.5 text-balance text-base text-gray-900 leading-[1.55] tracking-[-0.017em] md:mt-3.5 md:text-lg",
          prompt ? "max-w-[620px]" : "max-w-md"
        )}
      >
        {description}
      </p>
    </header>
  );
}
