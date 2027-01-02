# @chat-adapter/catalog

> npm package: [`@chat-adapter/catalog`](https://www.npmjs.com/package/@chat-adapter/catalog)

[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](../../LICENSE)

Static catalog of [Chat SDK](https://chat-sdk.dev) adapters: every official, vendor, and community adapter listed on [chat-sdk.dev/adapters](https://chat-sdk.dev/adapters), with its npm package, maintainer, and supported capabilities. Official and vendor entries also include the factory export, peer dependencies, and environment variables needed to set them up.

The package has no dependencies and imports no adapter code, so you can use it in websites, build scripts, setup screens, and CLIs. chat-sdk.dev and [`create-chat-sdk`](https://chat-sdk.dev/docs/create-chat-sdk) both read from it.

Documentation: [chat-sdk.dev/docs/adapter-catalog](https://chat-sdk.dev/docs/adapter-catalog) · Guides: [vercel.com/kb/chat-sdk](https://vercel.com/kb/chat-sdk)

## Installation

```bash
pnpm add @chat-adapter/catalog
```

## Usage

### Find and compare adapters

Find platforms that support both streaming and buttons. Include partial matches to compare how each platform streams messages:

```typescript
import { getFeatureSupport, listAdapters } from "@chat-adapter/catalog";

const platforms = listAdapters({
  type: "platform",
  group: ["official", "vendor-official"],
  features: ["streaming", "buttons"],
  includePartial: true,
});

console.table(platforms.map((adapter) => ({
  name: adapter.name,
  streaming: getFeatureSupport(adapter, "streaming").status,
  buttons: getFeatureSupport(adapter, "buttons").status,
})));
```

By default, every requested feature must have status `"yes"`. `includePartial: true` also accepts `"partial"` for each feature. A `"no"` or missing feature never matches. Omit `features` or pass `[]` to skip the feature filter.

### Build a dropdown for an installed package

`packageName` matches the exact npm package name. Use the slug as the dropdown value because one package can provide multiple adapters:

```typescript
import { listAdapters } from "@chat-adapter/catalog";

const options = listAdapters({ packageName: "@chat-adapter/x" }).map(
  ({ name, slug }) => ({ label: name, value: slug })
);
// X (x) and XChat (xchat)
```

### Look up setup requirements

Validate a selection with `isCatalogSlug()` before calling `getCatalogEntry()`. For community adapters, link to the maintainer's source code instead of assuming an empty environment variable list means no setup is necessary.

```typescript
import { getCatalogEntry, isCatalogSlug } from "@chat-adapter/catalog";

for (const slug of ["slack", "notion", "mattermost"]) {
  if (!isCatalogSlug(slug)) {
    throw new Error(`Unknown adapter: ${slug}`);
  }
  const adapter = getCatalogEntry(slug);
  if (adapter.group === "community") {
    console.log(adapter.sourceUrl);
    continue;
  }

  console.log(adapter.factoryExport, adapter.importPath ?? adapter.packageName);
  const { required = [], credentialModes = [], optional = [] } = adapter.env;
  console.log("Always required for native setup", required);
  for (const mode of credentialModes) {
    console.log("Choose one native mode", mode.label, mode.vars);
  }
  console.log("Optional", optional);
  const connect = adapter.vercelConnect;
  if (connect) {
    const extra = connect.extraEnv?.map(({ key }) => key) ?? [];
    console.log("Vercel Connect", connect.connectorEnvVar, ...extra);
  }
}
```

For Slack, choose a single-workspace bot token or multi-workspace OAuth. `listEnvVars()` flattens both modes and optional variables, so don't use it as a list of required fields. For [Vercel Connect](https://chat-sdk.dev/docs/vercel-connect), use the connector variable and any additional variables instead.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## API

| Export | Description |
| --- | --- |
| `listAdapters(options?)` | Entries in listing order, with community adapters last. Combine `group` (one or more groups), `type`, `packageName`, `features`, and `includePartial`. |
| `isCatalogSlug(slug)` | Narrows a string to `CatalogSlug`, including community slugs |
| `getCatalogEntry(slug)` | `CatalogAdapter` for official and vendor slugs, `CommunityAdapter` for community slugs, or `undefined` for unknown strings |
| `getAdapter(slug)` | An official or vendor entry by slug, or `undefined` |
| `isAdapterSlug(slug)` | Narrows a string to `AdapterSlug` (official and vendor) |
| `listPlatformAdapters()` / `listStateAdapters()` | Official and vendor entries sorted by slug |
| `getFeatureSupport(adapterOrSlug, key)` | `{ status, label? }` for one capability; undeclared capabilities return `{ status: "no" }` |
| `getFeatureCategories(type)` | Capability keys and labels grouped for display |
| `listEnvVars(slug)` / `getSecretEnvVars(slug)` | Flattened, de-duplicated env vars; empty for community adapters |
| `ADAPTERS` / `COMMUNITY_ADAPTERS` | Entries keyed by slug |
| `ADAPTER_NAMES` | Official and vendor slugs, sorted |
| `PLATFORM_FEATURE_CATEGORIES` / `STATE_FEATURE_CATEGORIES` | Every capability key with its display label |

The `chat/adapters` subpath of the `chat` package is a deprecated re-export of the API for official and vendor adapters in this package.

## Adding an adapter

Each adapter is one file in `src/adapters/<group>/<slug>.ts`, registered in `src/adapters/index.ts`, with a docs page in `apps/docs/content/adapters/<tier>/`. For vendor adapters, the catalog group is `vendor-official` and the docs folder is `vendor`. See [Publishing your adapter](https://chat-sdk.dev/docs/contributing/publishing#listing-on-chat-sdkdev) for community listings and [List a vendor adapter](https://chat-sdk.dev/docs/contributing/vendor) for vendor listings.

## AI Coding Agents

If you use an AI coding agent such as OpenAI Codex, Claude Code, or Cursor, install the Chat SDK skill so it knows the SDK APIs, adapter patterns, and project conventions before writing code.

```bash
npx skills add vercel/chat
```

For agent-readable documentation, see [chat-sdk.dev/llms.txt](https://chat-sdk.dev/llms.txt) (page index) or [chat-sdk.dev/llms-full.txt](https://chat-sdk.dev/llms-full.txt) (full text).

## License

MIT
