import { type CatalogEntry, getFeatureSupport } from "@chat-adapter/catalog";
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

const buildPrompt = (page: AdapterPage, adapter: CatalogEntry) => {
  const { title } = page.data;
  const { packageName, type } = adapter;
  const goal =
    type === "state"
      ? `Build a Chat SDK bot that uses the ${title} state adapter to keep a separate task list in each conversation.`
      : `Build a bug triage bot with Chat SDK and the ${title} adapter. Turn a message like "The export button does nothing" into a report the team can reproduce.`;
  const setup =
    adapter.group === "community"
      ? "Follow the example in the adapter guide for the correct import and initialization."
      : `Import ${adapter.factoryExport} from ${adapter.importPath ?? packageName}.`;
  const steps =
    type === "state"
      ? [
          "Use the project's existing chat platform. If there isn't one, ask me which platform to connect. Pass the state adapter to Chat and read and update each list with thread.state and thread.setState().",
          'Handle "add <task>", "list", and "done <number>". Show numbered tasks and explain how to fix an invalid command without changing the list.',
          `Add tests for completing a task and keeping two conversations separate. ${getFeatureSupport(adapter, "persistence").status === "yes" ? "Verify that tasks survive a bot restart." : "Explain why restarting the bot clears the list."}`,
        ]
      : [
          `Register the adapter with Chat and wire up the incoming events shown in the ${title} guide. Reuse the project's state adapter or use in-memory state for local development.`,
          "Collect the steps to reproduce, expected behavior, and actual behavior. Ask one question at a time with thread.post(), skipping details the reporter already gave you. Handle follow-up messages and save answers with thread.setState().",
          "Post the finished report in the same conversation. Add tests for a complete report, a missing detail supplied in a reply, and two conversations in progress at once.",
        ];

  return [
    goal,
    `Read ${absoluteUrl(`${page.url}.md`)} and inspect this project before editing. Reuse its framework and package manager. Install chat and ${packageName} if missing. ${setup}`,
    ...steps,
    "Run the tests. Show me any setup steps I need to complete, the command to start the bot, and a sample conversation I can use to verify it.",
  ].join("\n\n");
};

// Insert before the next h2 so subsections stay inside Quick start. Pages
// without a following section (including README-only pages) append the prompt.
export const getAdapterPrompt = (page: AdapterPage, adapter?: CatalogEntry) => {
  const toc = [...page.data.toc];
  if (!adapter) {
    return { toc };
  }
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
        text={buildPrompt(page, adapter)}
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
