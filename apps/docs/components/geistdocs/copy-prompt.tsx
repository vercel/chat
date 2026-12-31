import { IconSparkles } from "@vercel/geistdocs/assets/icons/icon-sparkles";
import { CopyPrompt as GeistdocsCopyPrompt } from "@vercel/geistdocs/components/copy-prompt";
import type { ComponentProps, ComponentType, ReactNode } from "react";

type CopyPromptProps = ComponentProps<typeof GeistdocsCopyPrompt>;

// Geistdocs 3.1.5 renders the title as children but types it as a string.
// Keep the wider type local so callers still use the public props.
const Prompt = GeistdocsCopyPrompt as ComponentType<
  Omit<CopyPromptProps, "title"> & { title: ReactNode }
>;

const defaultTitle = (
  <>
    <IconSparkles />
    Agent Prompt
  </>
);

export const CopyPrompt = ({ title, ...props }: CopyPromptProps) => (
  <Prompt {...props} title={title ?? defaultTitle} />
);
