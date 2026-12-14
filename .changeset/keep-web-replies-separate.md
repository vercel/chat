---
"chat": patch
"@chat-adapter/web": patch
---

Fix overlapping Web requests that sent both replies to the first request and left the second response empty. Web now uses `concurrent` when you configure `queue`, `debounce`, or `burst`. Other adapters keep their configured strategy.
