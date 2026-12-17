---
"@chat-adapter/discord": patch
---
Release each Discord Gateway listener's abort callback when its duration expires. Long-running servers can reuse one shutdown signal without retaining completed listeners.
