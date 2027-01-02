# Nuxt Chat SDK example

Run `pnpm --filter example-nuxt-chat dev` from the repository root after installing dependencies and building the workspace packages. The web adapter works without Slack credentials.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Inspect chat logs

The [evlog integration for Nuxt](https://nuxt.com/modules/evlog) writes structured events to the server console. You don't need a logging service. Open `/chat`, send `post-card`, and select **Say Hello**. Look for `dm` and `action.hello` in the `eventType` field.

When an adapter calls `waitUntil`, match the request to the `chat.background` event by `deliveryId`. A `200` response confirms the webhook acknowledgment. Check the background event's `level` and `failedOperation` to see whether processing failed after the acknowledgment.

To try a [structured error](https://www.evlog.dev/learn/structured-errors), open `/api/webhooks/missing`. The app returns HTTP 404 with `data.code` set to `UNKNOWN_PLATFORM`. Read `data.why` and `data.fix` for guidance, or search the server logs for `errorCode`. The app passes responses from configured adapters through unchanged.

To correlate these logs with traces, [initialize OpenTelemetry](https://opentelemetry.io/docs/languages/js/instrumentation) with a tracer provider, context manager, and exporter in the server process. Set `CHAT_OTEL_ENABLED=1` and restart the app. Send `post-card` again and look up the log's `traceId` in your tracing backend. The `chat.onDirectMessage` span contains the `chat.thread.post` span. Without a provider, the app doesn't export traces.

To also collect metrics, configure an OpenTelemetry meter provider and metric reader in the server process. Send `post-card` and look for `chat.webhook.count` and `chat.handler.duration` on the `chat` meter. Metrics work without a tracer provider.
