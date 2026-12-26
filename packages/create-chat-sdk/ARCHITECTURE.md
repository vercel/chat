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
│   │   ├── bot.ts
│   │   ├── env-example.ts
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
                ├── frameworks.ts → framework config and optional routes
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

`src/frameworks.ts` maps each framework to its file paths, local environment filename, and generators for the framework configuration and optional routes. All frameworks share the same logic for selecting adapters, dependencies, environment variables, and cron jobs.

`--ai` selects a reply handler independently of the app framework. `cli/program.ts` normalizes aliases before prompting. `generators/ai.ts` pairs each starter with its imports and dependencies. The handlers live in the generated bot module, so `--force` can switch libraries or restore the echo bot without leaving an extra file.

The TanStack Start template uses `@tanstack/react-start` with Vite and Nitro. It includes the required router (`src/router.ts`) and root route (`src/routes/__root.ts`) without a client UI. `src/routes/api/webhooks/$platform.ts` registers the same handler for `GET` and `POST`. The `typecheck` script generates the route tree before running TypeScript, so it works before the first build. The bot calls `shutdown()` when Nitro closes to release persistent state connections.

Nuxt and TanStack Start pass the original Web `Request` to the adapter without reading the body first. Nuxt reads it from `event.req`, and TanStack Start receives it as `request` in the server route handler. Both pass Vercel's `waitUntil` to the SDK so the function can finish background work after acknowledging a webhook.

On `--force` reruns, the CLI removes optional files only if it recorded them in `.chat-sdk.json` and the new selection no longer needs them. Choose a new directory to switch frameworks.

## Testing

Tests use Vitest with v8 coverage and enforce 100% line, branch, function, and statement coverage for `src`.

- `catalog/selection.test.ts` verifies slug resolution and scaffold-spec coverage.
- `generators/generators.test.ts` verifies code generation for every catalog adapter.
- `cli/e2e.test.ts` scaffolds every supported catalog adapter across all three frameworks.
- `cli/server-routes.test.ts` executes the generated Nuxt and TanStack Start route handlers with test adapters.
- `scaffold/run.test.ts` uses real temp directories and verifies spinner cleanup on failures.
