import type { AdapterListing } from "@chat-adapter/catalog";
import {
  SiChatwoot,
  SiCloudflare,
  SiLine,
  SiMatrix,
  SiMattermost,
  SiMysql,
  SiPostgresql,
  SiRedis,
  SiResend,
  SiSignal,
  SiWebex,
  SiZoom,
} from "@icons-pack/react-simple-icons";
import { IconPlusCircle } from "@vercel/geistdocs/assets/icons/icon-plus-circle";
import { LogoIconMicrosoftTeamsSvg as teams } from "@vercel/geistdocs/assets/logos/logo-icon-microsoft-teams-svg";
import Link from "next/link";
import type { ComponentType, ReactNode } from "react";
import { getAdapterPath } from "@/lib/geistdocs/adapter-path";
import {
  github,
  gitlab,
  instagram,
  linear,
  memory,
  notion,
  web,
  x,
  xchat,
} from "@/lib/logos";
import {
  discord,
  gchat,
  gmail,
  messenger,
  slack,
  telegram,
  twilio,
  twitch,
  whatsapp,
} from "@/lib/logos-mono";
import { cn } from "@/lib/utils";

const icons: Record<string, ComponentType<{ className: string }>> = {
  discord,
  gchat,
  github,
  gitlab,
  gmail,
  instagram,
  linear,
  memory,
  messenger,
  notion,
  slack,
  teams,
  telegram,
  twilio,
  twitch,
  web,
  whatsapp,
  x,
  xchat,
  redis: SiRedis,
  ioredis: SiRedis,
  postgres: SiPostgresql,
  "cloudflare-agents": SiCloudflare,
  "cloudflare-do": SiCloudflare,
  mysql: SiMysql,
  resend: SiResend,
  zoom: SiZoom,
  chatwoot: SiChatwoot,
  line: SiLine,
  mattermost: SiMattermost,
  signal: SiSignal,
  webex: SiWebex,
  matrix: SiMatrix,
};

export type DirectoryEntry = Pick<
  AdapterListing,
  "description" | "group" | "icon" | "name" | "packageName" | "slug" | "type"
>;

function CardLink({
  children,
  description,
  href,
  title,
  variant = "adapter",
}: {
  children: ReactNode;
  description: string;
  href: string;
  title: string;
  variant?: "adapter" | "action";
}) {
  return (
    <Link
      className={cn(
        "flex min-h-[202px] min-w-0 flex-col justify-between gap-7 rounded-[14px] px-[22px] pt-6 pb-7 text-gray-1000 no-underline transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-4",
        variant === "action"
          ? "border border-gray-alpha-500 border-dashed hover:border-gray-700 hover:bg-gray-alpha-100"
          : "bg-background-100 shadow-[0_2px_3px_rgb(0_0_0/0.02)] ring-1 ring-gray-alpha-400 hover:bg-[color-mix(in_srgb,var(--ds-background-100),currentColor_1.5%)]"
      )}
      href={href}
      prefetch={true}
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center"
      >
        {children}
      </span>
      <div>
        <h4 className="text-balance font-[540] text-[19px] leading-[1.32] tracking-[-0.035em]">
          {title}
        </h4>
        <p className="mt-1.5 line-clamp-2 min-h-[2lh] text-balance text-gray-900 text-sm leading-normal">
          {description}
        </p>
      </div>
    </Link>
  );
}

const listingGuides = {
  community: {
    title: "List a community adapter",
    description: "Learn how to add your adapter to the Chat SDK catalog.",
    href: "/docs/contributing/publishing#listing-on-chat-sdkdev",
  },
  "vendor-official": {
    title: "List a vendor adapter",
    description: "Check eligibility and learn how to submit your adapter.",
    href: "/docs/contributing/vendor",
  },
};

export function ListingCard({ group }: { group: keyof typeof listingGuides }) {
  return (
    <CardLink {...listingGuides[group]} variant="action">
      <IconPlusCircle size={28} />
    </CardLink>
  );
}

export function DirectoryCard({ adapter }: { adapter: DirectoryEntry }) {
  const { name, description, icon, slug, group } = adapter;
  const Icon = icons[icon ?? slug];

  return (
    <CardLink
      description={description}
      href={getAdapterPath(group, slug)}
      title={name}
    >
      {Icon ? (
        <Icon className="size-8" />
      ) : (
        <span className="flex size-8 items-center justify-center rounded-md bg-gray-alpha-200 font-mono text-sm uppercase">
          {name[0]}
        </span>
      )}
    </CardLink>
  );
}
