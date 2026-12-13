import { CopyPrompt } from "@vercel/geistdocs/components/copy-prompt";
import { getGeistdocsMDXComponents } from "@vercel/geistdocs/mdx";
import type { ComponentProps, ComponentType } from "react";
import type { AdapterPage } from "@/lib/geistdocs/adapters-source";
import { absoluteUrl } from "@/lib/geistdocs/jsonld";

const Heading = getGeistdocsMDXComponents().h2 as ComponentType<
  ComponentProps<"h2">
>;
const id = "build-with-a-coding-agent";
const entry = { depth: 2, title: "Build with a coding agent", url: `#${id}` };

const buildPrompt = (page: AdapterPage) =>
  [
    `Help me build something with Chat SDK and the ${page.data.title} adapter. Start by asking me what I'd like to build. If I don't have an idea yet, suggest a few creative and practical use cases based on what the adapter supports.`,
    "Work with me to refine the idea, asking one question at a time. Once we've agreed on what to build, outline a plan before writing any code.",
    `Read the adapter documentation at ${absoluteUrl(`${page.url}.md`)} and the Chat SDK documentation at ${absoluteUrl("/llms.txt")} to understand the available APIs and recommended patterns.`,
    "Inspect my existing project and follow its conventions. Build a working implementation, test it, and walk me through how to run it and try it out.",
  ].join("\n\n");

// Insert before the next h2 so subsections stay inside Quick start. Pages
// without a following section (including README-only pages) append the prompt.
export const getAdapterPrompt = (page: AdapterPage) => {
  const toc = [...page.data.toc];
  const quickStart = toc.findIndex((item) => item.url === "#quick-start");
  const next = toc.findIndex(
    (item, index) => quickStart >= 0 && index > quickStart && item.depth === 2
  );
  const before = toc[next]?.url;
  toc.splice(next < 0 ? toc.length : next, 0, entry);

  const prompt = (
    <section aria-labelledby={id}>
      <Heading id={id}>{entry.title}</Heading>
      <CopyPrompt
        className="block whitespace-pre-line"
        collapsible
        text={buildPrompt(page)}
      />
    </section>
  );
  const SectionHeading = (props: ComponentProps<"h2">) => (
    <>
      {before === `#${props.id}` && prompt}
      <Heading {...props} />
    </>
  );
  return {
    toc,
    components: { h2: SectionHeading },
    afterBody: before ? null : prompt,
  };
};
