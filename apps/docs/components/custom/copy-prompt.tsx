import { IconSparkles } from "@vercel/geistdocs/assets/icons/icon-sparkles";
import { CopyPrompt as GeistdocsCopyPrompt } from "@vercel/geistdocs/components/copy-prompt";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import styles from "./copy-prompt.module.css";

export function CopyPrompt({
  className,
  title = "Agent Prompt",
  ...props
}: ComponentProps<typeof GeistdocsCopyPrompt>) {
  return (
    <div className={cn("relative my-4 mb-10", className)}>
      <IconSparkles className="pointer-events-none absolute top-5 left-4 z-10 md:left-6" />
      <GeistdocsCopyPrompt {...props} className={styles.prompt} title={title} />
    </div>
  );
}
