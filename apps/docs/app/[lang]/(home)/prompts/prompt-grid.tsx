import Link from "next/link";
import { type Prompt, prompts } from "@/lib/prompts";
import { cn } from "@/lib/utils";
import { illustrations } from "./illustrations";

export function PromptGrid({ current }: { current?: Prompt }) {
  const Heading = current ? "h3" : "h2";
  const index = current ? prompts.indexOf(current) : -1;
  const items = current
    ? [...prompts.slice(index + 1), ...prompts.slice(0, index)].slice(0, 3)
    : prompts;

  return (
    <div
      className={cn(
        "grid gap-4 md:gap-[18px]",
        current ? "md:grid-cols-3" : "md:grid-cols-2 lg:grid-cols-3"
      )}
    >
      {items.map(({ slug, title, description }) => (
        <Link
          className={cn(
            "group flex overflow-hidden rounded-[14px] bg-background-100 text-gray-1000 no-underline shadow-[0_2px_3px_rgb(0_0_0/0.02)] ring-1 ring-gray-alpha-400 transition hover:ring-gray-alpha-600 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-4 motion-safe:hover:-translate-y-0.5",
            current ? "items-center md:flex-col md:items-stretch" : "flex-col"
          )}
          href={`/prompts/${slug}`}
          key={slug}
          prefetch={true}
        >
          <div
            className={cn(
              "relative grid shrink-0 place-items-center before:absolute before:inset-0 before:bg-[radial-gradient(currentColor_0.8px,transparent_1px)] before:bg-center before:bg-size-[9px_9px] before:opacity-20 before:[mask-image:radial-gradient(ellipse_64%_76%_at_50%_45%,transparent_8%,black_48%,transparent_93%)]",
              current
                ? "w-[100px] self-stretch md:h-[132px] md:w-full"
                : "h-[166px]"
            )}
          >
            <svg
              aria-hidden="true"
              className={cn(
                "transition-transform motion-safe:group-hover:-translate-y-0.5",
                current ? "w-24 md:w-36" : "w-48"
              )}
              fill="none"
              shapeRendering="crispEdges"
              stroke="currentColor"
              viewBox="0 0 48 24"
            >
              <path d={illustrations[slug]} transform="translate(0 .5)" />
            </svg>
          </div>
          <div
            className={
              current
                ? "px-3.5 py-5 md:px-[18px] md:pt-[18px] md:pb-[22px]"
                : "px-[22px] pt-6 pb-7"
            }
          >
            <Heading
              className={cn(
                "text-balance font-[540] leading-[1.32] tracking-[-0.035em]",
                current ? "text-[15px] md:text-[17px]" : "text-[19px]"
              )}
            >
              {title}
            </Heading>
            <p
              className={cn(
                "mt-1.5 text-balance text-gray-900 leading-normal",
                current ? "text-[13px] md:text-sm" : "text-[15px]"
              )}
            >
              {description}
            </p>
          </div>
        </Link>
      ))}
    </div>
  );
}
