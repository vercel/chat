---
"@chat-adapter/catalog": minor
---

Filter `listAdapters()` by npm package name or by the features your app needs. Set `includePartial: true` to accept partial support for any requested feature.

Use `isCatalogSlug()` to narrow a string to `CatalogSlug`, including community adapters. `getCatalogEntry()` now returns a defined entry for known slugs.
