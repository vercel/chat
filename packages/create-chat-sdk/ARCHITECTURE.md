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
│   │   ├── bot.ts
│   │   ├── env-example.ts
│   │   ├── next-config.ts
│   │   ├── nuxt.ts
│   │   ├── package-json.ts
│   │   ├── readme.ts
│   │   └── routes.ts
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
│   └── nuxt/
│       └── server/api/webhooks/[platform].ts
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
                ├── frameworks.ts → generators/next-config.ts or nuxt.ts
                ├── generators/readme.ts
                └── generators/routes.ts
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

`prompts/flow.ts` resolves the framework before scaffolding. The default is Next.js. Both templates contain a webhook handler, a package manifest, TypeScript configuration, and a `gitignore` file that the CLI renames to `.gitignore`. Neither template includes pages or layouts.

`src/frameworks.ts` maps the framework to its file paths, environment filename, and generators. The bot, adapter dependencies, environment variables, and cron schedule use the same selection logic for both frameworks. The Nuxt handlers use `nuxt/server` and pass the original Web `Request` from `event.req` to the adapter without reading the body first. They pass Vercel's `waitUntil` to the SDK so the function can finish background work after acknowledging a webhook.

On `--force` reruns, the CLI removes optional files only if it recorded them in `.chat-sdk.json` and the new selection no longer needs them. Choose a new directory to switch frameworks.

## Testing

Tests use Vitest with v8 coverage and enforce 100% line, branch, function, and statement coverage for `src`.

- `catalog/selection.test.ts` verifies slug resolution and scaffold-spec coverage.
- `generators/generators.test.ts` verifies code generation for every catalog adapter.
- `cli/e2e.test.ts` scaffolds each supported catalog adapter for both frameworks.
- `cli/nuxt-routes.test.ts` executes the generated route handlers with test adapters.
- `scaffold/run.test.ts` uses real temp directories and verifies spinner cleanup on failures.
