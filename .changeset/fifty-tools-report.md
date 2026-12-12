---
"chat": minor
---

Add opt-in traces and metrics for webhooks, handlers, message processing, and outgoing posts. Install `@opentelemetry/api` and pass `telemetry: new OpenTelemetry()` from `chat/otel` to use your app's tracer and meter providers. Counters, duration histograms, and observed queue depth work independently of trace sampling. You can also implement `ChatTelemetry` to use a different provider.
