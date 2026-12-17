import { describe, expect, it, vi } from "vitest";
import {
  callTwilioApi,
  deleteTwilioMessage,
  encodeBase64Utf8,
  fetchTwilioMedia,
  fetchTwilioMessage,
  listTwilioMessageMedia,
  listTwilioMessages,
  sendTwilioMessage,
  sendTwilioTypingIndicator,
  TwilioApiError,
  twilioMediaResourceUrl,
  updateTwilioCall,
} from "./index";

describe("Twilio api helpers", () => {
  it("encodes basic auth credentials without relying on btoa", () => {
    expect(encodeBase64Utf8("AC123:token")).toBe("QUMxMjM6dG9rZW4=");
  });
  it("supports object-shaped raw API calls", async () => {
    const request = mockFetch({ ok: true });

    const response = await callTwilioApi({
      apiBaseUrl: "https://twilio.test",
      body: { Body: "hello", Optional: undefined, To: "+15550000002" },
      credentials: credentials(),
      fetch: request,
      path: "/2010-04-01/Accounts/AC123/Messages.json",
    });

    expect(response.ok).toBe(true);
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://twilio.test/2010-04-01/Accounts/AC123/Messages.json"
    );
    const body = request.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({
      Body: "hello",
      To: "+15550000002",
    });
  });

  it("sends form encoded messages with phone number sender", async () => {
    const request = mockFetch({ sid: "SM123" });

    const message = await sendTwilioMessage({
      body: "hello",
      credentials: credentials(),
      fetch: request,
      from: "+15550000001",
      mediaUrl: ["https://example.com/photo.jpg"],
      statusCallbackUrl: "https://example.com/status",
      to: "+15550000002",
    });

    expect(message.sid).toBe("SM123");
    expect(request).toHaveBeenCalledWith(
      new URL("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json"),
      expect.objectContaining({
        body: expect.any(URLSearchParams),
        method: "POST",
      })
    );
    const body = request.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Body")).toBe("hello");
    expect(body.get("From")).toBe("+15550000001");
    expect(body.get("MediaUrl")).toBe("https://example.com/photo.jpg");
    expect(body.get("StatusCallback")).toBe("https://example.com/status");
    expect(body.get("To")).toBe("+15550000002");
  });

  it("sends messages with a messaging service sid", async () => {
    const request = mockFetch({ sid: "SM123" });

    await sendTwilioMessage({
      body: "hello",
      credentials: credentials(),
      fetch: request,
      messagingServiceSid: "MG123",
      to: "+15550000002",
    });

    const body = request.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("MessagingServiceSid")).toBe("MG123");
    expect(body.has("From")).toBe(false);
  });

  it("fetches messages by sid", async () => {
    const request = mockFetch({ sid: "SM123" });

    await fetchTwilioMessage({
      credentials: credentials(),
      fetch: request,
      messageSid: "SM123",
    });

    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/SM123.json"
    );
    expect(request.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("lists messages with from and to filters", async () => {
    const request = mockFetch({
      messages: [{ sid: "SM123" }, { sid: "SM124" }],
    });

    const messages = await listTwilioMessages({
      credentials: credentials(),
      fetch: request,
      from: "+15550000001",
      limit: 1,
      pageSize: 50,
      to: "+15550000002",
    });

    expect(messages).toEqual([{ sid: "SM123" }]);
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json?From=%2B15550000001&PageSize=50&To=%2B15550000002"
    );
  });

  it("lists the media attached to a message", async () => {
    const item = {
      content_type: "image/jpeg",
      parent_sid: "MM123",
      sid: "ME123",
      uri: "/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123.json",
    };
    const request = mockFetch({ media_list: [item], page: 0 });

    const media = await listTwilioMessageMedia({
      credentials: credentials(),
      fetch: request,
      messageSid: "MM123",
    });

    expect(media).toEqual([item]);
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MM123/Media.json"
    );
    expect(request.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("returns no media when the response has no media list", async () => {
    const request = mockFetch({ page: 0 });

    const media = await listTwilioMessageMedia({
      credentials: credentials(),
      fetch: request,
      messageSid: "MM123",
    });

    expect(media).toEqual([]);
  });

  it("returns no media when the response body is empty", async () => {
    const request = mockFetch(null);

    const media = await listTwilioMessageMedia({
      credentials: credentials(),
      fetch: request,
      messageSid: "MM123",
    });

    expect(media).toEqual([]);
  });

  it("resolves media file URLs against apiBaseUrl when apiUrl is not set", () => {
    const uri = "/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123.json";

    expect(
      twilioMediaResourceUrl({ uri }, { apiBaseUrl: "https://twilio.test" })
    ).toBe(
      "https://twilio.test/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123"
    );
    expect(
      twilioMediaResourceUrl(
        { uri },
        {
          apiBaseUrl: "https://twilio.test",
          apiUrl: "https://api.dublin.ie1.twilio.com",
        }
      )
    ).toBe(
      "https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123"
    );
  });

  it("resolves a media resource uri to the media file URL", () => {
    const uri = "/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123.json";

    expect(twilioMediaResourceUrl({ uri })).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123"
    );
    expect(
      twilioMediaResourceUrl(
        { uri },
        { apiUrl: "https://api.dublin.ie1.twilio.com" }
      )
    ).toBe(
      "https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/AC123/Messages/MM123/Media/ME123"
    );
    expect(twilioMediaResourceUrl({})).toBeUndefined();
  });

  it("deletes messages by sid", async () => {
    const request = mockFetch(null);

    await deleteTwilioMessage({
      credentials: credentials(),
      fetch: request,
      messageSid: "SM123",
    });

    expect(request.mock.calls[0]?.[1]?.method).toBe("DELETE");
  });

  it("updates live calls with TwiML", async () => {
    const request = mockFetch({ sid: "CA123" });

    const call = await updateTwilioCall({
      callSid: "CA123",
      credentials: credentials(),
      fetch: request,
      twiml: "<Response><Say>hello</Say></Response>",
    });

    expect(call.sid).toBe("CA123");
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Calls/CA123.json"
    );
    const body = request.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Twiml")).toBe("<Response><Say>hello</Say></Response>");
  });

  it("updates live calls with a redirect URL", async () => {
    const request = mockFetch({ sid: "CA123" });

    await updateTwilioCall({
      callSid: "CA123",
      credentials: credentials(),
      fetch: request,
      method: "GET",
      url: "https://example.com/voice",
    });

    const body = request.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Method")).toBe("GET");
    expect(body.get("Url")).toBe("https://example.com/voice");
  });

  it("fetches media with basic auth", async () => {
    const request = vi.fn(async () => new Response("photo"));

    const media = await fetchTwilioMedia({
      credentials: credentials(),
      fetch: request,
      url: "https://api.twilio.com/media/photo",
    });

    expect(new TextDecoder().decode(media)).toBe("photo");
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      authorization: "Basic QUMxMjM6dG9rZW4=",
    });
  });

  it("fetches media from the configured regional api origin", async () => {
    const request = vi.fn(async () => new Response("photo"));

    const media = await fetchTwilioMedia({
      apiUrl: "https://api.dublin.ie1.twilio.com",
      credentials: credentials(),
      fetch: request,
      url: "https://api.dublin.ie1.twilio.com/2010-04-01/media/photo",
    });

    expect(new TextDecoder().decode(media)).toBe("photo");
  });

  it.each([
    "https://api.twilio.com.attacker.example/media/photo",
    "http://api.twilio.com/media/photo",
    "https://api.twilio.com:444/media/photo",
  ])("rejects media outside the configured api origin", async (url) => {
    const accountSid = vi.fn(() => "AC123");
    const authToken = vi.fn(() => "token");
    const request = vi.fn(async () => new Response("photo"));

    await expect(
      fetchTwilioMedia({
        credentials: { accountSid, authToken },
        fetch: request,
        url,
      })
    ).rejects.toThrow("configured Twilio API origin");

    expect(accountSid).not.toHaveBeenCalled();
    expect(authToken).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("sends typing indicators as JSON to the messaging API", async () => {
    const request = mockFetch({ success: true });

    const result = await sendTwilioTypingIndicator({
      channel: "WHATSAPP",
      credentials: credentials(),
      fetch: request,
      messageId: "SM123",
    });

    expect(result).toEqual({ success: true });
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://messaging.twilio.com/v3/Indicators/Typing.json"
    );
    expect(request.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        body: JSON.stringify({
          channel: "WHATSAPP",
          messageId: "SM123",
        }),
        headers: {
          authorization: "Basic QUMxMjM6dG9rZW4=",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );
  });

  it("sends an RCS typing body without messageId", async () => {
    const request = mockFetch({ success: true });

    await sendTwilioTypingIndicator({
      channel: "RCS",
      credentials: credentials(),
      event: "START",
      fetch: request,
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });

    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://messaging.twilio.com/v3/Indicators/Typing.json"
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "RCS",
      event: "START",
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });
  });

  it("sends typing indicators to messagingApiUrl, then apiUrl", async () => {
    const request = mockFetch({ success: true });

    await sendTwilioTypingIndicator({
      apiUrl: "https://api.test",
      channel: "WHATSAPP",
      credentials: credentials(),
      fetch: request,
      messageId: "SM123",
      messagingApiUrl: "https://messaging.test",
    });
    await sendTwilioTypingIndicator({
      apiUrl: "https://api.test",
      channel: "WHATSAPP",
      credentials: credentials(),
      fetch: request,
      messageId: "SM123",
    });

    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://messaging.test/v3/Indicators/Typing.json"
    );
    expect(String(request.mock.calls[1]?.[0])).toBe(
      "https://api.test/v3/Indicators/Typing.json"
    );
  });

  it("defaults the RCS typing event to START", async () => {
    const request = mockFetch({ success: true });

    await sendTwilioTypingIndicator({
      channel: "RCS",
      credentials: credentials(),
      fetch: request,
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });

    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "RCS",
      event: "START",
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });
  });

  it("rejects a typing indicator 2xx response that is not JSON", async () => {
    const request = vi.fn(
      async () => new Response("<html>ok</html>", { status: 200 })
    );

    await expect(
      sendTwilioTypingIndicator({
        channel: "WHATSAPP",
        credentials: credentials(),
        fetch: request,
        messageId: "SM123",
      })
    ).rejects.toBeInstanceOf(TwilioApiError);
  });

  it("keeps non-JSON error bodies out of the error message", async () => {
    const request = vi.fn(
      async () =>
        new Response("<html><body>Bad Gateway</body></html>", { status: 502 })
    );

    const error = await sendTwilioTypingIndicator({
      channel: "WHATSAPP",
      credentials: credentials(),
      fetch: request,
      messageId: "SM123",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TwilioApiError);
    expect((error as TwilioApiError).message).toBe(
      "Twilio API returned HTTP 502"
    );
    expect((error as TwilioApiError).body).toBe(
      "<html><body>Bad Gateway</body></html>"
    );
  });

  it("includes Twilio error details on typing indicator HTTP failures", async () => {
    const request = mockFetch(
      {
        code: 20422,
        message:
          "the specified message cannot be used to send a typing indicator",
      },
      400
    );

    await expect(
      sendTwilioTypingIndicator({
        channel: "WHATSAPP",
        credentials: credentials(),
        fetch: request,
        messageId: "SMoutbound",
      })
    ).rejects.toThrow(
      "Twilio API returned HTTP 400: 20422 the specified message cannot be used to send a typing indicator"
    );
  });

  it("throws TwilioApiError when typing indicator success is false", async () => {
    const request = mockFetch({ success: false });

    await expect(
      sendTwilioTypingIndicator({
        channel: "WHATSAPP",
        credentials: credentials(),
        fetch: request,
        messageId: "SM123",
      })
    ).rejects.toBeInstanceOf(TwilioApiError);
  });

  it("throws TwilioApiError for non-ok responses", async () => {
    const request = mockFetch({ message: "bad" }, 400);

    await expect(
      sendTwilioMessage({
        body: "hello",
        credentials: credentials(),
        fetch: request,
        from: "+15550000001",
        to: "+15550000002",
      })
    ).rejects.toBeInstanceOf(TwilioApiError);
  });

  it("rejects ambiguous call updates", async () => {
    await expect(
      updateTwilioCall({
        callSid: "CA123",
        credentials: credentials(),
        fetch: mockFetch({ sid: "CA123" }),
        twiml: "<Response></Response>",
        url: "https://example.com/voice",
      })
    ).rejects.toThrow("mutually exclusive");
  });
});

function credentials() {
  return {
    accountSid: "AC123",
    authToken: "token",
  };
}

function mockFetch(body: unknown, status = 200) {
  return vi.fn(
    async () =>
      new Response(body === null ? null : JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      })
  );
}
