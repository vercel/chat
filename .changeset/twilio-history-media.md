---
"@chat-adapter/twilio": minor
---

Return media attachments from `fetchMessages` and `fetchMessage`. Twilio's Messages API reports only a media count for each message, so a picture sent without a caption came back from history with empty text and no attachments. The adapter now requests the media list for each returned message whose `num_media` is above `0`, which adds one request per such message. `fetchMessages` runs up to five of these requests at a time. If a request fails, the adapter logs a warning and returns that message without attachments.

`@chat-adapter/twilio/api` exports `listTwilioMessageMedia` and `twilioMediaResourceUrl` for the same lookup.
