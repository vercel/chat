---
"@chat-adapter/whatsapp": patch
"@chat-adapter/catalog": patch
---

Fix WhatsApp cards that silently dropped tables, charts, and inline links. Tables and charts now render as ASCII tables in code blocks, and inline links render as `Label: url`. When a card with reply buttons exceeds WhatsApp's 1024-character body limit, tables and charts lose rows before other text is truncated. The adapter catalog now lists partial table support for WhatsApp.
