import DynamicLink from "fumadocs-core/dynamic-link";
import { cacheLife } from "next/cache";
import Link from "next/link";
import type { CSSProperties } from "react";
import { codeToTokens } from "shiki";
import { Button } from "@/components/ui/button";
import {
  CommandPromptContent,
  CommandPromptCopy,
  CommandPromptPrefix,
  CommandPromptRoot,
  CommandPromptSurface,
  CommandPromptViewport,
} from "@/components/ui/command-prompt";
import { cn } from "@/lib/utils";
import { sectionHeading } from "./styles";

const COMMAND = "npx create-chat-sdk@latest";

interface Template {
  code: string;
  description: string;
  link: string;
  title: string;
}

const parseRootStyle = (rootStyle: string): Record<string, string> => {
  const style: Record<string, string> = {};
  for (const decl of rootStyle.split(";")) {
    const idx = decl.indexOf(":");
    if (idx > 0) {
      const prop = decl.slice(0, idx).trim();
      const val = decl.slice(idx + 1).trim();
      if (prop && val) {
        style[prop] = val;
      }
    }
  }
  return style;
};

// Shiki reads unstable values (e.g. Date.now) internally, so the highlight
// step must run inside a cache scope to stay prerenderable.
const getCodePreview = async (code: string) => {
  "use cache";
  cacheLife("max");

  const { tokens, rootStyle } = await codeToTokens(code, {
    lang: "tsx",
    themes: { light: "github-light-default", dark: "github-dark-default" },
    defaultColor: false,
  });

  const preStyle: Record<string, string> = {};
  if (rootStyle) {
    Object.assign(preStyle, parseRootStyle(rootStyle));
  }

  return { preStyle, tokens };
};

const CodePreview = async ({ code }: { code: string }) => {
  const { preStyle, tokens } = await getCodePreview(code);

  return (
    <pre
      className="overflow-hidden p-3 text-xs leading-relaxed"
      style={{ "--sdm-bg": "#fff", ...preStyle } as CSSProperties}
    >
      <code className="grid min-w-max">
        {tokens.map((line, lineIndex) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static token array from shiki
          <span className="line" key={lineIndex}>
            {line.length > 0
              ? line.map((token, tokenIndex) => {
                  const tokenStyle: Record<string, string> = {};
                  if (token.htmlStyle) {
                    for (const [key, value] of Object.entries(
                      token.htmlStyle
                    )) {
                      if (key === "color" || key === "--shiki-light") {
                        tokenStyle["--sdm-c"] = value;
                      } else if (
                        key === "background-color" ||
                        key === "--shiki-light-bg"
                      ) {
                        tokenStyle["--sdm-tbg"] = value;
                      } else {
                        tokenStyle[key] = value;
                      }
                    }
                  }
                  const hasBg = Boolean(tokenStyle["--sdm-tbg"]);
                  return (
                    <span
                      className={cn(
                        "text-[var(--sdm-c,inherit)]",
                        "dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]",
                        hasBg && "bg-[var(--sdm-tbg)]",
                        hasBg && "dark:bg-[var(--shiki-dark-bg,var(--sdm-tbg))]"
                      )}
                      // biome-ignore lint/suspicious/noArrayIndexKey: static token array from shiki
                      key={tokenIndex}
                      style={tokenStyle as CSSProperties}
                    >
                      {token.content}
                    </span>
                  );
                })
              : "\n"}
          </span>
        ))}
      </code>
    </pre>
  );
};

export const GetStartedSection = ({ data }: { data: Template[] }) => (
  <section className="py-12 md:py-20">
    <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between lg:gap-12">
      <div>
        {/* "SDK" is a CSS pill sized in ems so "Chat" keeps the heading's weight. */}
        <h2 className={sectionHeading}>
          Build with Chat{" "}
          <span className="relative -top-1 inline-flex items-center rounded-full border-[3px] border-gray-1000 bg-background-200 px-[0.3em] py-[0.03em] align-middle font-semibold text-[0.6em] uppercase leading-none tracking-[-0.037em] lg:border-4">
            SDK
          </span>{" "}
          today
        </h2>
        <p className="mt-4 max-w-md text-copy-18 text-gray-900">
          Start from a template, or follow a guide to use Chat&nbsp;SDK with
          Vercel&nbsp;Connect and eve.
        </p>
      </div>
      <div className="flex flex-col items-stretch gap-3 sm:shrink-0 lg:flex-row lg:items-center">
        <Button asChild className="h-[42px] rounded-full px-5" size="default">
          <DynamicLink href="/[lang]/docs" prefetch={true}>
            Read the docs
          </DynamicLink>
        </Button>
        {/* Root is `w-full items-center` by default, which would stretch and
            centre the pill while the buttons are stacked. */}
        <CommandPromptRoot
          className="items-stretch lg:w-fit"
          defaultValue="install"
        >
          <CommandPromptSurface className="h-[42px] max-w-full py-0 max-sm:pl-3">
            <CommandPromptPrefix>$</CommandPromptPrefix>
            <CommandPromptViewport>
              <CommandPromptContent copyValue={COMMAND} value="install">
                {COMMAND}
              </CommandPromptContent>
            </CommandPromptViewport>
            <CommandPromptCopy className="ml-auto" />
          </CommandPromptSurface>
        </CommandPromptRoot>
      </div>
    </div>
    <div className="mt-10 grid gap-6 md:grid-cols-3">
      {data.map((item) => (
        <Link
          className="group flex flex-col overflow-hidden rounded-lg border bg-background p-4 transition-colors hover:bg-muted/40"
          href={item.link}
          key={item.title}
          prefetch={item.link.startsWith("/")}
        >
          <h3 className="text-heading-16">{item.title}</h3>
          <p className="mt-1 line-clamp-2 text-balance text-muted-foreground text-sm">
            {item.description}
          </p>
          <div
            className={cn(
              "mt-6 -mr-8 -mb-8 ml-4 aspect-[5/2] -rotate-3 overflow-hidden rounded-md border bg-background",
              "transition-transform duration-300 group-hover:-rotate-1 group-hover:scale-105"
            )}
          >
            <CodePreview code={item.code} />
          </div>
        </Link>
      ))}
    </div>
  </section>
);
