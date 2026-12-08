import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseTwilioWebhookBody,
  readTwilioWebhook,
  signTwilioRequest,
  TwilioWebhookVerificationError,
  twilioSignatureBase,
} from "./index";

const SAMPLE_HEADING_PATTERN = /^## /m;
const SAMPLE_BODY_PATTERN = /```\n([^\n]+)\n```/;

/** The form-encoded body under each `## heading` in sample-messages.md. */
function loadSampleMessages(): Map<string, string> {
  const file = readFileSync(
    new URL("../../sample-messages.md", import.meta.url),
    "utf8"
  );
  const samples = new Map<string, string>();
  for (const section of file.split(SAMPLE_HEADING_PATTERN).slice(1)) {
    const heading = section.slice(0, section.indexOf("\n"));
    const body = section.match(SAMPLE_BODY_PATTERN)?.[1];
    if (!body) {
      throw new Error(`No sample body under "${heading}"`);
    }
    samples.set(heading, body);
  }
  return samples;
}

describe("Twilio webhook verification", () => {
  it("matches Twilio's documented form signature example", async () => {
    const params = new URLSearchParams({
      CallSid: "CA1234567890ABCDE",
      Caller: "+12349013030",
      Digits: "1234",
      From: "+12349013030",
      To: "+18005551212",
    });

    const signature = await signTwilioRequest({
      authToken: "12345",
      params,
      url: "https://mycompany.com/myapp",
    });

    expect(signature).toBe("3KI2uRuYyAdhZIJXcpU0izDUzWI=");
  });

  it("builds a form POST signature base with sorted parameters", () => {
    const params = new URLSearchParams();
    params.set("To", "+15550000002");
    params.set("From", "+15550000001");
    params.set("Body", "hello");

    expect(twilioSignatureBase("https://example.com/twilio", params)).toBe(
      "https://example.com/twilioBodyhelloFrom+15550000001To+15550000002"
    );
  });

  it("sorts duplicate form parameters like twilio-node", () => {
    const params = new URLSearchParams();
    params.append("MediaUrl", "https://example.com/b.jpg");
    params.append("MediaUrl", "https://example.com/a.jpg");

    expect(twilioSignatureBase("https://example.com/twilio", params)).toBe(
      "https://example.com/twilioMediaUrlhttps://example.com/a.jpgMediaUrlhttps://example.com/b.jpg"
    );
  });

  it("reads verified POST form webhooks", async () => {
    const body = new URLSearchParams({
      Body: "hello",
      From: "+15550000001",
      MessageSid: "SM123",
      NumMedia: "0",
      To: "+15550000002",
    });
    const signature = await signTwilioRequest({
      authToken: "token",
      params: body,
      url: "https://example.com/twilio",
    });

    const payload = await readTwilioWebhook(
      new Request("https://example.com/twilio", {
        body,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": signature,
        },
        method: "POST",
      }),
      { authToken: "token" }
    );

    expect(payload).toMatchObject({
      body: "hello",
      from: "+15550000001",
      kind: "text",
      messageSid: "SM123",
      to: "+15550000002",
    });
  });

  it("reads verified GET webhooks", async () => {
    const url =
      "https://example.com/twilio?Body=hello&From=%2B15550000001&To=%2B15550000002";
    const signature = await signTwilioRequest({
      authToken: "token",
      params: null,
      url,
    });

    const payload = await readTwilioWebhook(
      new Request(url, {
        headers: { "x-twilio-signature": signature },
        method: "GET",
      }),
      { authToken: "token" }
    );

    expect(payload).toMatchObject({
      body: "hello",
      from: "+15550000001",
      kind: "text",
      to: "+15550000002",
    });
  });

  it("rejects invalid signatures", async () => {
    await expect(
      readTwilioWebhook(
        new Request("https://example.com/twilio", {
          body: "Body=hello",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-twilio-signature": "invalid",
          },
          method: "POST",
        }),
        { authToken: "token" }
      )
    ).rejects.toThrow(TwilioWebhookVerificationError);
  });
});

describe("Twilio sample messages", () => {
  const samples = loadSampleMessages();
  const expectations = new Map<string, Record<string, unknown>>([
    ["SMS inbound text", { body: "Hello bot", kind: "text", media: [] }],
    [
      "RCS inbound text with ChannelMetadata",
      {
        body: "Hello from RCS",
        channelMetadata: { type: "rcs" },
        kind: "text",
      },
    ],
    [
      "RCS button tap (ButtonPayload)",
      {
        buttonPayload: 'chat:{"a":"approve","v":"prod"}',
        buttonText: "Approve",
        kind: "action",
      },
    ],
    [
      "RCS location share",
      {
        body: "",
        kind: "text",
        latitude: "37.4220936",
        longitude: "-122.0840897",
      },
    ],
    [
      "Status callback with ChannelPrefix=rcs",
      { channelPrefix: "rcs", kind: "status", messageStatus: "delivered" },
    ],
    [
      "Status callback with EventType=READ",
      { eventType: "READ", kind: "status", messageStatus: "read" },
    ],
    [
      "MMS inbound with media",
      {
        body: "Check this photo",
        kind: "text",
        media: [
          {
            contentType: "image/jpeg",
            url: "https://api.twilio.com/2010-04-01/Accounts/AC000000000000000000000000000/Messages/SM66666666666666666666666666666/Media/ME00000000000000000000000000000",
          },
        ],
      },
    ],
    [
      "SMS inbound text with SmsStatus=received",
      { body: "Hello bot", from: "+15551234567", kind: "text", media: [] },
    ],
    [
      "MMS inbound with media and no caption",
      {
        body: "",
        from: "+15551234567",
        kind: "text",
        media: [
          {
            contentType: "image/jpeg",
            url: "https://api.twilio.com/2010-04-01/Accounts/AC000000000000000000000000000/Messages/MM88888888888888888888888888888/Media/ME11111111111111111111111111111",
          },
        ],
      },
    ],
    [
      "WhatsApp location share",
      {
        address: "500 Castro St, Mountain View, CA",
        body: "",
        from: "whatsapp:+15551234567",
        kind: "text",
        label: "Cafe",
        latitude: "37.3893889",
        longitude: "-122.0832101",
      },
    ],
    [
      "WhatsApp quick-reply button tap",
      {
        buttonPayload: 'chat:{"a":"approve","v":"prod"}',
        buttonText: "Approve",
        from: "whatsapp:+15551234567",
        kind: "action",
      },
    ],
    ["WhatsApp inbound without supported content", { kind: "unsupported" }],
    [
      "Status callback with MessageStatus and SmsStatus",
      {
        from: "+15559876543",
        kind: "status",
        messageSid: "SMddddddddddddddddddddddddddddd",
        messageStatus: "delivered",
      },
    ],
    [
      "WhatsApp status callback with MessageStatus=read",
      { channelPrefix: "whatsapp", kind: "status", messageStatus: "read" },
    ],
  ]);

  // Runs once per heading in the file and per expectation, so a sample
  // without an expectation fails here, and so does the reverse.
  it.each([
    ...new Set([...samples.keys(), ...expectations.keys()]),
  ])("parses %s", (heading) => {
    const sample = samples.get(heading);
    const expected = expectations.get(heading);
    if (!sample) {
      throw new Error(`No sample under "${heading}" in sample-messages.md`);
    }
    if (!expected) {
      throw new Error(`No expected payload for the sample "${heading}"`);
    }

    expect(parseTwilioWebhookBody(new URLSearchParams(sample))).toMatchObject(
      expected
    );
  });
});

describe("Twilio webhook parsing", () => {
  it("parses MMS media parameters", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "photo",
        From: "+15550000001",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/one",
        MessageSid: "SM123",
        NumMedia: "1",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      kind: "text",
      media: [
        {
          contentType: "image/jpeg",
          url: "https://api.twilio.com/media/one",
        },
      ],
    });
  });

  it("parses media-only MMS with SmsStatus=received as text", () => {
    // Twilio sends SmsStatus=received and an empty Body on every inbound
    // message, including a picture sent without a caption.
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "",
        From: "+15550000001",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/one",
        MessageSid: "SM123",
        NumMedia: "1",
        SmsStatus: "received",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      body: "",
      kind: "text",
      media: [
        {
          contentType: "image/jpeg",
          url: "https://api.twilio.com/media/one",
        },
      ],
    });
  });

  it("parses status callbacks separately", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        From: "+15550000002",
        MessageSid: "SM123",
        MessageStatus: "delivered",
        To: "+15550000001",
      })
    );

    expect(payload).toMatchObject({
      kind: "status",
      messageStatus: "delivered",
    });
  });

  it("parses status callbacks with NumMedia=0 as status", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        From: "+15550000002",
        MessageSid: "SM123",
        MessageStatus: "sent",
        NumMedia: "0",
        SmsStatus: "sent",
        To: "+15550000001",
      })
    );

    expect(payload).toMatchObject({
      kind: "status",
      messageStatus: "sent",
    });
  });

  it("parses status callbacks that carry message content as status", () => {
    // Twilio documents that a <Message action> status request includes the
    // standard message parameters next to MessageStatus.
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "photo attached",
        From: "+15550000001",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/one",
        MessageSid: "MM123",
        MessageStatus: "delivered",
        NumMedia: "1",
        SmsStatus: "delivered",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      from: "+15550000001",
      kind: "status",
      messageSid: "MM123",
      messageStatus: "delivered",
    });
  });

  it("parses status callbacks for outbound media without a Body as status", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        From: "+15550000001",
        MessageSid: "MM123",
        NumMedia: "1",
        SmsSid: "MM123",
        SmsStatus: "failed",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      from: "+15550000001",
      kind: "status",
      messageSid: "MM123",
      messageStatus: "failed",
    });
  });

  it("reports MessageStatus when it differs from SmsStatus", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        From: "+15550000001",
        MessageSid: "SM123",
        MessageStatus: "delivered",
        SmsStatus: "sent",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      kind: "status",
      messageStatus: "delivered",
    });
  });

  it("parses a status value it does not know as a status callback", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "hello",
        From: "+15550000001",
        MessageSid: "SM123",
        MessageStatus: "some_future_status",
        To: "+15550000002",
      })
    );

    expect(payload).toMatchObject({
      kind: "status",
      messageStatus: "some_future_status",
    });
  });

  it("does not parse a single coordinate as a location message", () => {
    const params = new URLSearchParams({
      From: "whatsapp:+15550000002",
      Latitude: "40.7128",
      MessageSid: "SM123",
      SmsStatus: "received",
      To: "whatsapp:+15550000001",
    });

    expect(parseTwilioWebhookBody(params)).toEqual({
      kind: "unsupported",
      raw: params,
    });
  });

  it("parses messages that are still being received as inbound", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "hello",
        From: "+15550000002",
        MessageSid: "SM123",
        NumMedia: "0",
        SmsStatus: "receiving",
        To: "+15550000001",
      })
    );

    expect(payload).toMatchObject({
      body: "hello",
      from: "+15550000002",
      kind: "text",
    });
  });

  it("does not parse NumMedia without a media URL as a text message", () => {
    const params = new URLSearchParams({
      Body: "",
      From: "+15550000002",
      MessageSid: "MM123",
      NumMedia: "1",
      SmsStatus: "received",
      To: "+15550000001",
    });

    expect(parseTwilioWebhookBody(params)).toEqual({
      kind: "unsupported",
      raw: params,
    });
  });

  it("parses inbound messages without supported content as unsupported", () => {
    const params = new URLSearchParams({
      Body: "",
      From: "whatsapp:+15550000002",
      MessageSid: "SM123",
      NumMedia: "0",
      SmsStatus: "received",
      To: "whatsapp:+15550000001",
    });

    expect(parseTwilioWebhookBody(params)).toEqual({
      kind: "unsupported",
      raw: params,
    });
  });

  it("parses button taps with SmsStatus=received and no Body as actions", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        ButtonPayload: 'chat:{"a":"approve","v":"yes"}',
        ButtonText: "Approve",
        From: "rcs:+15550000002",
        MessageSid: "SM789",
        NumMedia: "0",
        SmsStatus: "received",
        To: "rcs:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      buttonPayload: 'chat:{"a":"approve","v":"yes"}',
      buttonText: "Approve",
      from: "rcs:+15550000002",
      kind: "action",
    });
  });

  it("parses foreign button taps with SmsStatus=received and no Body as actions", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        ButtonPayload: "legacy_id",
        From: "rcs:+15550000002",
        MessageSid: "SM789",
        SmsStatus: "received",
        To: "rcs:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      buttonPayload: "legacy_id",
      kind: "action",
    });
  });

  it("parses ButtonPayload as action kind", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        ButtonPayload: 'chat:{"a":"approve","v":"yes"}',
        ButtonText: "Approve",
        From: "rcs:+15550000002",
        MessageSid: "SM789",
        To: "rcs:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      kind: "action",
      buttonPayload: 'chat:{"a":"approve","v":"yes"}',
      buttonText: "Approve",
      from: "rcs:+15550000002",
    });
  });

  it("keeps foreign button taps with a Body as text messages", () => {
    // WhatsApp quick-reply taps send ButtonPayload alongside Body. Buttons
    // not rendered by this SDK (no chat: prefix) must keep reaching message
    // handlers the way they did before RCS support.
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "Yes",
        ButtonPayload: "studio_flow_yes",
        ButtonText: "Yes",
        From: "whatsapp:+15550000002",
        MessageSid: "SM790",
        To: "whatsapp:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      body: "Yes",
      kind: "text",
    });
  });

  it("parses chat-sdk button taps as actions even when Body is present", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "Approve",
        ButtonPayload: 'chat:{"a":"approve"}',
        ButtonText: "Approve",
        From: "whatsapp:+15550000002",
        MessageSid: "SM791",
        To: "whatsapp:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      buttonPayload: 'chat:{"a":"approve"}',
      kind: "action",
    });
  });

  it("parses location share with latitude and longitude", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Address: "123 Main St",
        Body: "",
        From: "rcs:+15550000002",
        Label: "Home",
        Latitude: "37.7749",
        Longitude: "-122.4194",
        MessageSid: "SM456",
        NumMedia: "0",
        To: "rcs:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      kind: "text",
      latitude: "37.7749",
      longitude: "-122.4194",
      address: "123 Main St",
      label: "Home",
    });
  });

  it("parses MessagingServiceSid on inbound payloads", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "hello",
        From: "+15550000002",
        MessageSid: "SM123",
        MessagingServiceSid: "MG123",
        To: "+15550000001",
      })
    );

    expect(payload.kind).toBe("text");
    if (payload.kind === "text") {
      expect(payload.messagingServiceSid).toBe("MG123");
    }
  });

  it("parses ChannelMetadata JSON", () => {
    const metadata = JSON.stringify({ type: "rcs" });
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "hello",
        ChannelMetadata: metadata,
        From: "+15550000002",
        MessageSid: "SM123",
        To: "+15550000001",
      })
    );

    expect(payload.kind).toBe("text");
    if (payload.kind === "text") {
      expect(payload.channelMetadata).toEqual({ type: "rcs" });
    }
  });

  it("includes ChannelMetadata in action payloads", () => {
    const metadata = JSON.stringify({ type: "rcs" });
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        ButtonPayload: "approve",
        ChannelMetadata: metadata,
        From: "+15550000002",
        MessageSid: "SM123",
        To: "+15550000001",
      })
    );

    expect(payload.kind).toBe("action");
    if (payload.kind === "action") {
      expect(payload.channelMetadata).toEqual({ type: "rcs" });
    }
  });

  it("parses status with EventType and ChannelPrefix", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        ChannelPrefix: "rcs",
        EventType: "READ",
        From: "+15550000002",
        MessageSid: "SM123",
        MessageStatus: "delivered",
        To: "+15550000001",
      })
    );

    expect(payload).toMatchObject({
      kind: "status",
      eventType: "READ",
      channelPrefix: "rcs",
      messageStatus: "delivered",
    });
  });

  it("parses location-only messages without body", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        From: "+15550000002",
        Latitude: "40.7128",
        Longitude: "-74.0060",
        MessageSid: "SM789",
        To: "+15550000001",
      })
    );

    expect(payload.kind).toBe("text");
    if (payload.kind === "text") {
      expect(payload.latitude).toBe("40.7128");
      expect(payload.longitude).toBe("-74.0060");
      expect(payload.body).toBe("");
    }
  });

  it("parses location-only messages with SmsStatus=received as text", () => {
    const payload = parseTwilioWebhookBody(
      new URLSearchParams({
        Body: "",
        From: "whatsapp:+15550000002",
        Latitude: "40.7128",
        Longitude: "-74.0060",
        MessageSid: "SM789",
        NumMedia: "0",
        SmsStatus: "received",
        To: "whatsapp:+15550000001",
      })
    );

    expect(payload).toMatchObject({
      body: "",
      kind: "text",
      latitude: "40.7128",
      longitude: "-74.0060",
    });
  });
});
