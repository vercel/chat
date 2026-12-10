# Accessibility

Chat SDK is a TypeScript SDK for building chat bots across messaging platforms. Accessibility in this repository covers the documentation site at [chat-sdk.dev](https://chat-sdk.dev), the `chat` SDK and official adapters, and the `create-chat-sdk` CLI.

## Scope and boundaries

This document applies to code and content maintained in this repository: `apps/docs`, `packages/chat`, official platform and state adapters, `@chat-adapter/shared`, `@chat-adapter/catalog`, `create-chat-sdk`, and the apps in `examples/`.

Messaging platforms (such as Slack, Microsoft Teams, Discord, and Google Chat), third-party UI libraries, and independently maintained adapters control their own client rendering, focus management, contrast, and screen-reader behavior. Report barriers isolated to a platform client to that platform. Issues caused by how Chat SDK formats payloads, generates fallback text, or documents usage remain in scope here.

## Documentation site

We test [chat-sdk.dev](https://chat-sdk.dev) against [Web Content Accessibility Guidelines (WCAG) 2.2](https://www.w3.org/TR/WCAG22/) Level A and AA criteria.

### Automated checks

The `docs-a11y` job in [.github/workflows/ci.yml](.github/workflows/ci.yml) runs on pushes to `main` and on pull requests that change documentation inputs. It builds `apps/docs`, serves the production build locally, and runs [apps/docs/scripts/a11y.mts](apps/docs/scripts/a11y.mts) with Playwright Chromium and `@axe-core/playwright`.

The script collects routes from `/sitemap.md` and adds `/`, `/adapters`, and `/resources`. It audits every page in both light and dark color schemes against the `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22a`, and `wcag22aa` rule sets.

Automated checks catch a subset of WCAG issues. Keyboard navigation, focus order, screen-reader announcements, and interactive flows still require manual testing.

### Known upstream exceptions

`KNOWN_VIOLATIONS` in [apps/docs/scripts/a11y.mts](apps/docs/scripts/a11y.mts) tracks dependency-owned violations that this repository cannot fix directly. Each entry is scoped to one rule, path pattern, and element selector so unrelated failures under the same rule still fail CI. The script prints a notice when an entry stops matching so maintainers can remove it.

The list currently holds one entry: the sidebar section button rendered by `@vercel/geistdocs` triggers `label-content-name-mismatch` on adapter detail pages under `/adapters/official/`, `/adapters/community/`, and `/adapters/vendor-official/`.

### Running checks locally

1. Install Playwright Chromium once if it is not already installed (add `--with-deps` on Linux):

   ```bash
   pnpm --filter docs exec playwright install chromium
   ```

2. Build and start the docs server in one terminal:

   ```bash
   pnpm turbo build --filter=docs
   pnpm --filter docs start
   ```

3. Run the accessibility audit and its unit tests from a second terminal:

   ```bash
   pnpm --filter docs a11y
   pnpm --filter docs exec node --test scripts/a11y.test.mts
   ```

The audit exits `0` when all checked pages pass with no unexpected violations. Pass a URL argument to `pnpm --filter docs a11y <base-url>` if your server listens on another address.

## SDK and adapters

Chat SDK maps cards, modals, and Markdown to each platform's native format. Use the SDK's accessibility fields and plain-text fallbacks so bots remain usable across clients and assistive technologies:

- `Image({ url, alt })`: Pass descriptive `alt` text. Adapters map `alt` to native image descriptions where supported (Slack `alt_text`, Teams and Google Chat `altText`, Discord Components v2 `description`, and Markdown alt text on GitHub and Linear). When `alt` is omitted, adapters that require a description fall back to `"Image"`. Card header `imageUrl` does not accept a separate `alt` field. Use an `Image` child when an image needs custom alternative text.
- `cardToFallbackText` and `fallbackText`: Adapters generate plain text from cards for notifications, screen readers, and clients that cannot render rich cards. Set `fallbackText` on a `PostableCard` when the generated text omits important context.
- `Table` and `Chart`: `Table` renders native tables with header rows on platforms that support them and falls back to text elsewhere. Set `caption` on `Table` to provide an accessible table description for Slack data tables. `Chart` renders native visualizations on Slack and falls back to a text table of the underlying data on other platforms and in card fallback text.
- Card and modal controls: `Button`, `LinkButton`, `CardLink`, `TextInput`, `DateInput`, `NumberInput`, `Select`, `ExternalSelect`, and `RadioSelect` require explicit labels. Write labels that name the action or field without relying on color, emoji, or layout alone.

`@chat-adapter/web` ships server protocol handlers and framework chat hooks for React, Vue, and Svelte rather than UI components. Applications using `@chat-adapter/web` own semantic HTML, keyboard navigation, focus management, live regions, and color contrast in their browser UI.

## CLI

`create-chat-sdk` supports non-interactive scaffolding through `--adapter`, `-y` (`--yes`), and `-q` (`--quiet`) so you do not need to navigate interactive terminal prompts. Set `NO_COLOR=1` to disable ANSI colors in terminal output, following the [NO_COLOR](https://no-color.org/) standard.

## Contributing accessible changes

When contributing to this repository:

- Use semantic HTML, visible focus indicators, and WCAG 2.2 AA color contrast in both light and dark themes for changes in `apps/docs` and `examples/`.
- Give interactive controls accessible names, keep horizontally scrollable regions keyboard-focusable, and write descriptive link text and image `alt` text in documentation pages.
- Preserve `alt`, `label`, `caption`, and fallback text behavior when adding or updating card and modal rendering in an adapter.
- Run `pnpm --filter docs a11y` before opening a pull request that changes docs layout, styling, or components.

## Reporting an accessibility barrier

Open a GitHub issue if you hit an accessibility barrier on `chat-sdk.dev`, in an SDK package, or in `create-chat-sdk`:

- For `chat-sdk.dev`, use the [documentation issue template](https://github.com/vercel/chat/issues/new?template=docs_issue.yml).
- For the SDK, official adapters, or CLI, use the [bug report template](https://github.com/vercel/chat/issues/new?template=bug_report.yml).

Include as many of these details as apply, with secrets and private messages removed:

- Affected page URL, package version, or CLI command
- Browser, operating system, terminal, or chat client
- Assistive technology and settings, such as a screen reader, voice control, keyboard-only navigation, zoom level, or light or dark theme
- Steps to reproduce, what happened, and what you expected to happen
