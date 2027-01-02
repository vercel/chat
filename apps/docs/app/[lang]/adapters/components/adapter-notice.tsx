import type { CatalogEntry } from "@chat-adapter/catalog";
import { Callout } from "@vercel/geistdocs/components/callout";

const GITHUB_REPO_ROOT_PATTERN = /^(https:\/\/github\.com\/[^/]+\/[^/]+)/;

interface AdapterNoticeProps {
  adapter?: CatalogEntry;
  group: "community" | "vendor-official";
}

export const AdapterNotice = ({ adapter, group }: AdapterNoticeProps) => {
  const isVendor = group === "vendor-official";
  const author = adapter?.author;
  const repoUrl = adapter?.sourceUrl?.match(GITHUB_REPO_ROOT_PATTERN)?.[1];
  const repository = "the adapter’s repository";
  const maintainer = isVendor
    ? `This adapter is built and maintained by ${author || "the platform vendor"}, not by Vercel.`
    : "This adapter is maintained by the community, not by Vercel or the platform vendor.";

  return (
    <Callout
      className="text-balance"
      title={
        <strong className="font-bold! text-inherit">
          {isVendor ? "Vendor-Official Adapter" : "Community Adapter"}
        </strong>
      }
      type={isVendor ? "info" : "warn"}
    >
      <p>
        {maintainer} Review its source code, dependencies, and permissions
        before installing it or granting it access to your&nbsp;data.
      </p>
      <p>
        For support, bug reports, or feature requests, visit{" "}
        {repoUrl ? (
          <a
            className="whitespace-nowrap"
            href={`${repoUrl}/issues`}
            rel="noopener noreferrer"
            target="_blank"
          >
            {repository}
          </a>
        ) : (
          repository
        )}
        .
      </p>
    </Callout>
  );
};
