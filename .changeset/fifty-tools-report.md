---
"chat": minor
---

Add opt-in tracing for webhooks, handlers, message processing, and outgoing posts. Install `@opentelemetry/api` and pass `telemetry: new OpenTelemetry()` from `chat/otel` to use your app's tracer provider. You can also implement `ChatTelemetry` to use a different provider.
