import { Callout } from "@vercel/geistdocs/components/callout";
import {
  type Adapter,
  getAuthor,
  getIssuesUrl,
} from "@/lib/geistdocs/adapter-readme";

interface AdapterNoticeProps {
  adapter?: Adapter;
  group: "community" | "vendor-official";
}

export const AdapterNotice = ({ adapter, group }: AdapterNoticeProps) => {
  const isVendor = group === "vendor-official";
  const author = adapter ? getAuthor(adapter) : undefined;
  const issuesUrl = getIssuesUrl(adapter?.readme);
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
        {issuesUrl ? (
          <a
            className="whitespace-nowrap"
            href={issuesUrl}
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
