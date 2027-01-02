import { listPlatformAdapters } from "@chat-adapter/catalog";
import { getAdapterPath } from "./adapter-path";

export const vercelConnectColumns = [
  "Adapter",
  "Helper",
  "Outbound fields",
  "Inbound",
  "Connector environment variable",
];

export const vercelConnectRows = listPlatformAdapters().flatMap(
  ({ group, name, slug, vercelConnect }) => {
    if (!vercelConnect) {
      return [];
    }
    return [
      {
        ...vercelConnect,
        name,
        href: getAdapterPath(group, slug),
        inbound:
          vercelConnect.inbound === "connect-triggers"
            ? "Connect triggers"
            : "Native",
      },
    ];
  }
);

const code = (value: string) => `\`${value}\``;

export const vercelConnectTableMarkdown = () =>
  [
    vercelConnectColumns,
    vercelConnectColumns.map(() => "---"),
    ...vercelConnectRows.map((row) => [
      `[${row.name}](${row.href})`,
      code(row.helper),
      row.outboundFields.map(code).join(", "),
      row.inbound,
      code(row.connectorEnvVar),
    ]),
  ]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
