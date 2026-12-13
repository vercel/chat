import type { AdapterType } from "@chat-adapter/catalog";
import { CopyPrompt } from "@vercel/geistdocs/components/copy-prompt";
import { Heading } from "fumadocs-ui/components/heading";
import { absoluteUrl } from "@/lib/geistdocs/jsonld";

const id = "build-with-a-coding-agent";

export const adapterPromptToc = {
  depth: 2,
  title: "Build with a coding agent",
  url: `#${id}`,
};

interface AdapterPromptProps {
  adapter: { packageName: string; title: string; type: AdapterType };
  markdownPath: string;
}

export const AdapterPrompt = ({
  adapter,
  markdownPath,
}: AdapterPromptProps) => {
  const { packageName, title, type } = adapter;
  const task =
    type === "state"
      ? "Track the message count in each conversation and reply with the count. If the project has no platform adapter, ask me which one to use."
      : 'Reply with "pong" when someone sends "ping".';
  const prompt = `Build a bot with Chat SDK and the ${title} ${type} adapter (${packageName}). ${task} Follow the setup instructions at ${absoluteUrl(markdownPath)}. Use environment variables for secrets. Show me how to run the bot and test it locally.`;

  return (
    <section aria-labelledby={id}>
      <Heading as="h2" id={id}>
        {adapterPromptToc.title}
      </Heading>
      <CopyPrompt className="block" text={prompt} />
    </section>
  );
};
