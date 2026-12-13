import type { Metadata } from "next";
import { PromptGrid } from "./prompt-grid";
import {
  libraryDescription,
  libraryTitle,
  PromptHeader,
} from "./prompt-header";

export const metadata: Metadata = {
  title: libraryTitle,
  description: libraryDescription,
  alternates: { canonical: "/prompts" },
};

export default function PromptsPage() {
  return (
    <div className="mx-auto mt-(--fd-nav-height) max-w-[1056px] px-5 pt-7 text-gray-1000 tracking-[-0.012em] md:px-6 md:pt-[68px]">
      <PromptHeader />
      <PromptGrid />
    </div>
  );
}
