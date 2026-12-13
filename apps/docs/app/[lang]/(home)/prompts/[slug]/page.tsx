import { IconSparkles } from "@vercel/geistdocs/assets/icons/icon-sparkles";
import { CopyPrompt } from "@vercel/geistdocs/components/copy-prompt";
import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PromptGrid } from "../prompt-grid";
import { PromptHeader } from "../prompt-header";
import { prompts } from "../prompts";
import styles from "./agent-prompt.module.css";

type Props = PageProps<"/[lang]/prompts/[slug]">;

export function generateStaticParams() {
  return prompts.map(({ slug }) => ({ slug }));
}

async function getPrompt(params: Props["params"]) {
  const { slug } = await params;
  return prompts.find((item) => item.slug === slug) ?? notFound();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const prompt = await getPrompt(params);
  return {
    title: prompt.title,
    description: prompt.lead,
    alternates: { canonical: `/prompts/${prompt.slug}` },
  };
}

export default async function PromptPage({ params }: Props) {
  const prompt = await getPrompt(params);
  return (
    <article className="mx-auto mt-(--fd-nav-height) max-w-[936px] px-5 pt-7 text-gray-1000 tracking-[-0.012em] md:px-6 md:pt-12">
      <Link
        className="flex w-fit items-center gap-2 text-gray-900 text-sm no-underline hover:text-gray-1000"
        href="/prompts"
        prefetch={true}
      >
        <ArrowLeft aria-hidden="true" size={15} />
        All prompts
      </Link>
      <PromptHeader prompt={prompt} />
      <div className="relative">
        <IconSparkles className="pointer-events-none absolute top-5 left-4 z-10 md:left-6" />
        <CopyPrompt
          className={styles.prompt}
          collapsible
          key={prompt.slug}
          text={prompt.body}
          title="Agent Prompt"
        >
          {prompt.body.split("\n\n").map((paragraph) => (
            <p
              className="not-first:mt-4 text-pretty text-[15px] text-gray-1000 leading-relaxed md:text-base"
              key={paragraph.slice(0, 40)}
            >
              {paragraph}
            </p>
          ))}
        </CopyPrompt>
      </div>
      <section aria-labelledby="browse-prompts" className="mt-16 md:mt-20">
        <h2
          className="mb-4 font-[540] text-xl tracking-[-0.04em] md:mb-5 md:text-2xl"
          id="browse-prompts"
        >
          Browse other prompts
        </h2>
        <PromptGrid current={prompt} />
      </section>
    </article>
  );
}
