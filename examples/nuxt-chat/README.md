# Nuxt Chat SDK example

Run `pnpm --filter example-nuxt-chat dev` from the repository root after installing dependencies and building the workspace packages. The web adapter works without Slack credentials.

## Inspect chat logs

The [evlog integration for Nuxt](https://nuxt.com/modules/evlog) writes structured events to the server console. You don't need a logging service. Open `/chat`, send `post-card`, and select **Say Hello**. Look for `dm` and `action.hello` in the `eventType` field.

When an adapter calls `waitUntil`, match the request to the `chat.background` event by `deliveryId`. A `200` response confirms the webhook acknowledgment. Check the background event's `level` and `failedOperation` to see whether processing failed after the acknowledgment.
