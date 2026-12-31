# Architecture

`create-chat-sdk` scaffolds webhook-only [Chat SDK](https://chat-sdk.dev) bot projects. It uses `@chat-adapter/catalog` as the source of truth for adapter metadata and keeps CLI-only code-generation policy inside this package.

## Project structure

```txt
packages/create-chat-sdk/
├── src/
│   ├── frameworks.ts
│   ├── index.ts
│   ├── cli/
│   │   ├── program.ts
│   │   └── run.ts
│   ├── catalog/
│   │   ├── index.ts
│   │   ├── scaffold-spec.ts
│   │   └── selection.ts
│   ├── generators/
│   │   ├── ai.ts
│   │   ├── astro.ts
│   │   ├── bot.ts
│   │   ├── env-example.ts
│   │   ├── express.ts
│   │   ├── hono.ts
│   │   ├── next-config.ts
│   │   ├── nuxt.ts
│   │   ├── package-json.ts
│   │   ├── readme.ts
│   │   ├── routes.ts
│   │   └── tanstack-start.ts
│   ├── prompts/
│   │   ├── flow.ts
│   │   └── validate.ts
│   ├── scaffold/
│   │   ├── fs.ts
│   │   ├── run.ts
│   │   └── template.ts
│   ├── errors.ts
│   └── types.ts
├── docs/
│   └── create-chat-sdk.mdx
├── _template/
│   ├── .agents/skills/chat-sdk/SKILL.md
│   ├── AGENTS.md
│   ├── README.md
│   └── .env.example
├── _frameworks/
│   ├── astro/
│   │   └── src/pages/api/webhooks/[platform].ts
│   ├── express/
│   │   ├── src/routes/webhooks.ts
│   │   ├── src/server.ts
│   │   └── src/webhook.ts
│   ├── hono/
│   │   ├── src/routes/webhooks.ts
│   │   └── src/server.ts
│   ├── nextjs/
│   │   └── src/app/api/webhooks/[platform]/route.ts
│   ├── nuxt/
│   │   └── server/api/webhooks/[platform].ts
│   └── tanstack-start/
│       ├── src/router.ts
│       ├── src/routes/__root.ts
│       └── src/routes/api/webhooks/$platform.ts
├── README.md
├── ARCHITECTURE.md
├── tsup.config.ts
├── vitest.config.ts
└── package.json
```

## Data flow

```txt
CLI invocation
  │
  ▼
index.ts ──► cli/program.ts
                │
                ▼
           cli/run.ts
                │
                ├── prompts/flow.ts
                │      └── catalog/selection.ts
                │             └── @chat-adapter/catalog
                │
                ▼
           scaffold/run.ts
                │
                ├── copy _template/ and _frameworks/<framework>/
                ├── generators/bot.ts
                ├── generators/env-example.ts
                ├── generators/package-json.ts
                ├── frameworks.ts → framework config or app entry point and optional routes
                ├── generators/readme.ts
                └── generators/routes.ts → auth stub and cron schedule
```

## Catalog boundary

`@chat-adapter/catalog` owns adapter facts:

- slug
- package name
- display metadata
- env specs
- `vercelConnect` metadata, including the helper, connector UID variable, and webhook delivery mode
- peer dependencies
- `factoryExport`

`create-chat-sdk` owns scaffold policy in `CLI_SCAFFOLD_SPEC`:

- factory invocation shape and extra options to emit after the Connect helper, such as Resend's `fromAddress`
- extra dependencies
- Next.js `serverExternalPackages`
- state adapter prompt hints

The scaffold spec is declared with `satisfies Record<AdapterSlug, CliScaffoldSpec>`, so adding a catalog adapter without scaffold policy is a type error.

## Template model

`frameworkOptions` in `src/types.ts` supplies both the `--framework` choices and the interactive prompt. `prompts/flow.ts` defaults to Next.js. Each framework template includes a webhook handler, a package manifest, TypeScript configuration, and a `gitignore` file that the CLI renames to `.gitignore`.

`src/frameworks.ts` maps each framework to its file paths, local environment filename, and generators for the framework configuration or app entry point and optional routes. All frameworks share the same logic for selecting adapters, dependencies, environment variables, and cron jobs.

`--ai` selects a reply handler independently of the app framework. `cli/program.ts` normalizes aliases before prompting. `generators/ai.ts` pairs each starter with its imports and dependencies. The handlers live in the generated bot module, so `--force` can switch libraries or restore the echo bot without leaving an extra file.

The Astro template builds a standalone Node.js server locally and selects `@astrojs/vercel` when `VERCEL=1`. Discord sets `maxDuration` on the shared Vercel function. The webhook and Gateway routes export `ALL` and check the request method because Astro falls back to `GET` for `HEAD` requests. The config loads `.env.local` into `process.env` for local development, and the standalone server loads it at startup.

The Express and Hono templates generate `src/index.ts` instead of a framework config file. The default export is an app with routes for the selected adapters. `src/server.ts` starts the HTTP listener separately so importing the app doesn't open a port. With Discord, both templates schedule the Gateway cron job in `vercel.json`. Express sets `maxDuration` in the same file. Hono exports `config` from `src/index.ts` so the Vercel builder reads the duration from the app entry point.

`express.raw()` preserves the request body for signature verification. `src/webhook.ts` converts the Express request to a Web `Request` and streams the response back to the client. It uses `PUBLIC_URL`, then `VERCEL_PROJECT_PRODUCTION_URL` (production only), then `VERCEL_URL`, then `http://localhost:${PORT}` for the request origin.

Hono passes `c.req.raw` to the adapter unless `PUBLIC_URL` specifies a different origin. In that case, the route constructs a request with the configured origin and the original path, query string, and body stream. The app checks the original method because Hono routes `HEAD` requests to `GET` handlers. `src/server.ts` uses `@hono/node-server` for local development and standalone deployments.

The TanStack Start template uses `@tanstack/react-start` with Vite and Nitro. It includes the required router (`src/router.ts`) and root route (`src/routes/__root.ts`) without a client UI. `src/routes/api/webhooks/$platform.ts` registers the same handler for `GET` and `POST`. The `typecheck` script generates the route tree before running TypeScript, so it works before the first build. The bot calls `shutdown()` when Nitro closes to release persistent state connections.

Astro, Nuxt, and TanStack Start pass the original Web `Request` to the adapter without reading the body first. Nuxt reads it from `event.req`. Astro and TanStack Start receive it as `request` in the server route handler. All three pass Vercel's `waitUntil` to the SDK so the function can finish background work after acknowledging a webhook.

The CLI records the framework in `.chat-sdk.json` so it can detect framework switches without treating user-created routes as Express or Hono files. On `--force` reruns, the CLI removes optional files only if it recorded them in `.chat-sdk.json` and the new selection no longer needs them. Choose a new directory to switch frameworks.

## Testing

Tests use Vitest with v8 coverage and enforce 100% line, branch, function, and statement coverage for `src`.

- `catalog/selection.test.ts` verifies slug resolution and scaffold-spec coverage.
- `generators/generators.test.ts` verifies code generation for every catalog adapter.
- `cli/e2e.test.ts` scaffolds every supported catalog adapter across all frameworks.
- `cli/server-routes.test.ts` executes the generated Astro, Express, Hono, Nuxt, and TanStack Start route handlers with test adapters.
- `scaffold/run.test.ts` uses real temp directories and verifies spinner cleanup on failures.
