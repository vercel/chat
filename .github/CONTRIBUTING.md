# Contributing

## How we value contributions

We strongly prefer detailed issues over pull requests. Maintainers and specialized agents triage open issues, reproduce bugs, and implement fixes, so a detailed report often helps more than a full implementation pull request.

Avoid opening a pull request to fix a bug report or implement a feature request authored by someone else. An exception is a pull request that adds context best expressed in code, such as a minimal reproduction, a failing test, or a focused example that clarifies expected behavior. Link the related issue and explain what new context your changes provide.

Pull requests are welcome when they:

- Fix documentation, examples, or typos
- Add a failing test or minimal reproduction that captures a bug
- Clarify an issue or improve an existing fix with a small, focused change
- Add a community or vendor-official adapter listing, as described in [Building your own adapter](#building-your-own-adapter)

You don't need to write a full fix to receive credit. When an issue leads to a fix, we credit the issue author as a co-author where appropriate. We also credit pull request authors whose reproductions, tests, or review context help resolve an issue.

## Reporting issues

Before opening a new issue, [search existing issues](https://github.com/vercel/chat/issues) to check whether the problem or idea is already tracked. If it is, add your context to the existing thread.

For bugs, feature requests, documentation issues, or new adapter requests, [pick an issue template](https://github.com/vercel/chat/issues/new/choose). Each template asks for the information we need to triage the report.

When filing an issue, include details such as:

- Reproduction steps and a minimal code sample, repository, or failing test
- Links to relevant documentation and source files
- Suggestions for a fix, expected behavior, or a proposed design
- Error messages, logs, and environment details, including package versions, runtime, and platform adapters
- Links to any related pull request that adds a reproduction or failing test so we can preserve contributor credit

For questions and getting help, see [SUPPORT.md](./SUPPORT.md). Report security vulnerabilities privately following [SECURITY.md](./SECURITY.md) instead of opening a public issue or pull request.

## Opening a pull request

In your pull request description, you must:

- Confirm that any unit or integration tests assess only actual behavior, logic, and types
- Confirm that you manually tested the pull request end to end yourself for any code change
- Attest that, to the best of your knowledge, the changes are stable, non-breaking, and function properly

For code changes, explain how you verified them end to end using locally built packages against a real platform or application flow. Docs-only changes do not require manual end-to-end testing. For bug fixes, reproduce the failure before your change and rerun the same steps afterward. Include the setup, commands, and observed before-and-after results in the pull request description, and keep reproduction-only files and secrets out of the repository. If you cannot verify part of the flow, state what was blocked and why. Unit tests and mocked requests do not replace manual end-to-end verification.

Link any related issues in your description so we can keep context together and preserve contributor credit.

## Building your own adapter

Want to add Chat SDK support for a platform that isn't covered by the official adapters? See [Building an adapter](https://chat-sdk.dev/docs/contributing/building) for a walkthrough of the `Adapter` interface, testing, and packaging. List as [community](https://chat-sdk.dev/docs/contributing/publishing#listing-on-chat-sdkdev) or [vendor-official](https://chat-sdk.dev/docs/contributing/vendor-official).

When opening a listing PR from a clone of this repo, use the [`add-adapter` skill](../.agents/skills/add-adapter/SKILL.md) (Cursor / Claude Code) so the registry, docs page, catalog, and tests stay in sync.

### Package conventions

The repo uses [konsistent](https://www.npmjs.com/package/konsistent) (configured in `.github/konsistent.json`, run via `pnpm konsistent`) to enforce a consistent public surface across adapter and state packages.

**Adapter packages (`packages/adapter-*`)** must:

- Live in `src/index.ts` with a sibling `src/types.ts`
- Import the `Adapter` type from `chat`
- Export a `${Name}Adapter` class that implements `Adapter`
- Export a `create${Name}Adapter` factory function whose parameter is typed `${Name}AdapterConfig`
- Export the `${Name}AdapterConfig` type from `./types`

**State packages (`packages/state-*`)** must:

- Import the `StateAdapter` type from `chat`
- Export a `${Name}StateAdapter` class that implements `StateAdapter`
- Export a `create${Name}State` factory function whose parameter is typed `${Name}StateAdapterOptions`
- Export the `${Name}StateAdapterOptions` type

`${Name}` is the kebab-case package suffix in PascalCase — most cases are mechanical (`discord` → `Discord`), but a few overrides live in `kebabToPascalMap` in the config (e.g. `gchat` → `GoogleChat`, `whatsapp` → `WhatsApp`).

**Example apps (`examples/*`)** must:

- Be marked `"private": true` (they are never published)
- Name their `package.json` `name` field `example-*` (e.g. `example-nextjs-chat`)

The `example-*` name lets the `ignore` glob in `.changeset/config.json` exclude every example from versioning and publishing automatically, so adding a new example needs no changeset and no edit to the changesets config. A test in `packages/integration-tests` asserts every `examples/*` package follows this convention and is in the resolved changesets `ignore` list.

## Signed Commits

All commits to this repository must be **signed and verified**. Pull requests with unsigned commits will not be merged.

GitHub has a guide on setting this up: [Signing commits](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits). The easiest path is usually [signing with SSH](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#ssh-commit-signature-verification) using a key you've already added to GitHub.

Verify your setup by checking that new commits show a "Verified" badge on github.com.

## Developer Certificate of Origin (DCO)

In addition to signing, every commit must be **signed off** to certify that you wrote the patch (or otherwise have the right to submit it under the project's license), per the [Developer Certificate of Origin](https://developercertificate.org/).

Sign off by adding the `-s` flag when you commit:

```bash
git commit -s -m "feat: add a thing"
```

This appends a trailer to your commit message:

```
Signed-off-by: Your Name <your.email@example.com>
```

The name and email must match the author of the commit. To set them once:

```bash
git config user.name "Your Name"
git config user.email "your.email@example.com"
```

If the DCO check fails on existing commits, the simplest fixes are to amend (`git commit --amend -s`) or rebase (`git rebase --signoff main`) and force-push. The DCO app also accepts a single remediation commit if you'd rather not rewrite history — follow the instructions in the failed check's details.

## Commit messages

We follow [Conventional Commits](https://www.conventionalcommits.org/) — `feat:`, `fix:`, `docs:`, `chore:`, etc., optionally with a scope (e.g., `fix(slack): ...`).

The release workflow's auto-generated version PRs also use this convention (`chore(release): version packages`), so keeping new commits consistent makes changelogs and release PRs predictable.

## Development

### Testing

Run all unit tests across every package in a single Vitest Workspace run:

```bash
pnpm test:workspace
```

This produces one combined report covering the unit-test packages and example tests. The integration-test package and PostgreSQL's real-database suite are excluded; run those through their package test commands.

You can also run tests per-package via Turborepo:

```bash
# All packages (including integration tests)
pnpm test

# Single package
pnpm --filter chat test
pnpm --filter @chat-adapter/slack test
```

### End-to-end tests

Run `pnpm test:e2e` from the repository root with Docker running. The [end-to-end tests](../packages/integration-tests/README.md#end-to-end-tests) exercise distributed delivery and a production Next.js webhook route. They run separately from `pnpm test` and `pnpm validate`.

### State adapter tests

The shared `stateAdapterContract` in `packages/tests/src/state-contract.ts` runs against memory without any services. To run the same cases against Redis, ioredis, and PostgreSQL, start disposable test servers, build the packages, and run:

```bash
pnpm turbo build --filter='@chat-adapter/state-*'
REDIS_TEST_URL=redis://127.0.0.1:6379 POSTGRES_TEST_URL=postgres://localhost/chat_test \
  pnpm --filter '@chat-adapter/state-*' test
```

Use a PostgreSQL role with `CREATEROLE` and `CREATE` on the test database. The PostgreSQL suite creates temporary schemas and roles. Both Redis clients use a unique key prefix per test. Never point these URLs at an application database.

Without the corresponding test URL, the package skips its real backend tests. CI starts both services and requires every state test to run. Keep client-specific assertions in the adapter package and put shared behavior in the contract.

### Other commands

```bash
pnpm check       # Check all packages (linting and formatting)
pnpm typecheck   # Type-check all packages
pnpm knip        # Check for unused exports/dependencies
pnpm konsistent  # Enforce adapter/state-package shape conventions
pnpm validate    # Run everything (knip, lint, typecheck, test, build)
```

## Changesets

This project uses [Changesets](https://github.com/changesets/changesets) for version management. **Every PR that changes a package's behavior must include a changeset.**

### Adding a Changeset

When you make a change that should be released (bug fix, new feature, breaking change), run:

```bash
pnpm changeset
```

This interactive CLI will ask:

1. **Which packages changed?** — Select affected packages (space to select, enter to confirm)
2. **Bump type?** — `major` (breaking), `minor` (feature), or `patch` (fix)
3. **Summary** — A brief description for the changelog

This creates a markdown file in `.changeset/` describing your change. Commit this file with your PR.

### When to Add a Changeset

- **Do add** for: bug fixes, new features, breaking changes, dependency updates affecting behavior
- **Don't add** for: documentation changes, internal refactors, test changes, CI updates, or changes to example apps (`examples/*` are private and ignored by changesets)

### Changeset Types

| Type    | When to Use                        | Version Bump      |
| ------- | ---------------------------------- | ----------------- |
| `patch` | Bug fixes, minor improvements      | `4.0.0` → `4.0.1` |
| `minor` | New features (backward compatible) | `4.0.0` → `4.1.0` |
| `major` | Breaking changes                   | `4.0.0` → `5.0.0` |

All packages in this monorepo use **fixed versioning** — they always share the same version number, and any release bumps every package together.

## Updating documentation

User-facing docs live in `apps/docs/content/docs/` and render at [chat-sdk.dev/docs](https://chat-sdk.dev/docs). When a PR changes behavior, public APIs, or environment variables, update the relevant page(s) in the same PR.

To preview docs locally:

```bash
pnpm --filter docs dev
```

### Writing with AI coding agents

If an AI coding agent writes any of your contribution's prose, it must use the [`technical-writer` skill](../.agents/skills/technical-writer/SKILL.md). That covers docs pages, READMEs, changesets, commit messages, PR descriptions, and issues. The skill sets the voice and editorial standards for this repo and checks technical claims against the source. Agents that read this repo's `AGENTS.md` pick up the requirement automatically.
