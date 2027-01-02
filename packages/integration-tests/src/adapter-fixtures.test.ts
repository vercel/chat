import { globSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import {
  isBotMention,
  parseSlackWebhookBody,
} from "@chat-adapter/slack/webhook";
import { parseTwilioWebhookBody } from "@chat-adapter/twilio/webhook";
import { describe, expect, it } from "vitest";
import { type Fixture, readCases } from "./fixtures/contract";
import { BOT_USER_ID, deliverSlack } from "./fixtures/slack";
import { deliverTikTok } from "./fixtures/tiktok";
import { deliverWhatsApp } from "./fixtures/whatsapp";

function parse(adapter: string, { body, contentType }: Fixture["input"]) {
  if (adapter === "adapter-slack" && typeof body === "string") {
    return parseSlackWebhookBody(body, { contentType });
  }
  if (adapter === "adapter-slack") {
    const payload = parseSlackWebhookBody(JSON.stringify(body), {
      contentType,
    });
    if (payload.kind !== "app_mention") {
      throw new Error(`Expected app_mention, got ${payload.kind}`);
    }
    return {
      ...payload,
      isMention: isBotMention(payload.raw, BOT_USER_ID),
    };
  }
  if (adapter === "adapter-twilio" && typeof body === "string") {
    return parseTwilioWebhookBody(new URLSearchParams(body));
  }
  throw new Error(`No parser runner for ${adapter} (${contentType})`);
}

function deliver(
  adapter: string,
  input: Fixture["input"],
  given?: { subscribedThreadId: string }
) {
  const { body, contentType } = input;
  if (adapter === "adapter-slack") {
    return deliverSlack(input, given);
  }
  if (adapter === "adapter-tiktok" && typeof body !== "string") {
    return deliverTikTok(input, given);
  }
  if (adapter === "adapter-whatsapp" && typeof body !== "string" && !given) {
    return deliverWhatsApp(body);
  }
  throw new Error(
    `No SDK runner for ${adapter} (${contentType}) with this setup`
  );
}

const packages = join(import.meta.dirname, "../..");
const files = globSync("adapter-*/fixtures/*.fixture.json", {
  cwd: packages,
}).sort();

for (const file of files) {
  const adapter = file.split(sep)[0];
  const cases = readCases(
    JSON.parse(readFileSync(join(packages, file), "utf8")),
    file
  );
  describe(file, () => {
    for (const { name, input, expected } of cases) {
      const parser = expected.parser;
      if (parser) {
        it(`${name} / parser`, () => {
          expect(parse(adapter, input)).toMatchObject(parser);
          if (parser.kind === "unsupported" && typeof input.body === "string") {
            // Missing sender or recipient would also produce unsupported.
            const control = new URLSearchParams(input.body);
            control.set("Body", "control");
            expect(parseTwilioWebhookBody(control)).toMatchObject({
              kind: "text",
              body: "control",
            });
          }
        });
      }
      for (const scenario of expected.sdk ?? []) {
        it(`${name} / sdk / ${scenario.name}`, async () => {
          const { given, response, handlers } = scenario;
          if (
            given &&
            !handlers.some((call) => call.threadId === given.subscribedThreadId)
          ) {
            throw new Error("Expected a handler for the subscribed thread");
          }
          const actual = await deliver(adapter, input, given);
          expect(actual.response).toEqual(response);
          expect(actual.handlers).toHaveLength(handlers.length);
          expect(actual.handlers).toMatchObject(handlers);
        });
      }
    }
  });
}
