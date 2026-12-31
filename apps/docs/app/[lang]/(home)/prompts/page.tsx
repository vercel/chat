import type { Metadata } from "next";
import { ListingContainer } from "@/components/listing-container";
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
    <ListingContainer>
      <PromptHeader />
      <div className="tracking-[-0.012em]">
        <PromptGrid />
      </div>
    </ListingContainer>
  );
}
