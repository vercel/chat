import type { Metadata } from "next";
import { libraryDescription, libraryTitle } from "@/lib/prompts";
import { PromptGrid } from "./prompt-grid";
import { PromptHeader } from "./prompt-header";

export const metadata: Metadata = {
  title: libraryTitle,
  description: libraryDescription,
  alternates: {
    canonical: "/prompts",
    types: { "text/markdown": "/prompts.md" },
  },
};

export default function PromptsPage() {
  return (
    <div className="container mx-auto max-w-5xl">
      <PromptHeader />
      <div className="px-4 tracking-[-0.012em]">
        <PromptGrid />
      </div>
    </div>
  );
}
