import type { WebhookOptions } from "chat";
import { vi } from "vitest";
import queryLinkInvoke from "../fixtures/query-link-invoke.json";
import searchInvoke from "../fixtures/search-invoke.json";
import { TeamsAdapter } from "./index";

export const appId = "11111111-2222-3333-4444-555555555555";
export const botId = `28:${appId}`;
export const serviceUrl = "https://smba.trafficmanager.net/amer/";

/** Token the SDK would have validated from the inbound JWT. */
export const token = {
  appId,
  serviceUrl,
  from: "azure" as const,
  fromId: appId,
  isExpired: () => false,
  toString: () => "test-token",
};

/** Modeled on Microsoft's dynamic search example, not a captured invoke. */
export function sampleSearchInvoke() {
  return structuredClone(searchInvoke);
}

/** Sanitized channel `composeExtension/queryLink` capture. */
export function sampleQueryLinkInvoke() {
  return structuredClone(queryLinkInvoke);
}

/** TeamsAdapter with hooks to drive the Microsoft SDK router without a network. */
export class TestTeamsAdapter extends TeamsAdapter {
  /** Return fixed WebhookOptions instead of the ones scoped to the current request. */
  stubWebhookOptions(options?: WebhookOptions) {
    return vi
      .spyOn(this.bridgeAdapter, "getWebhookOptions")
      .mockReturnValue(options);
  }

  /** The SDK looks up a user token per activity; keep that off the network. */
  stubUserToken() {
    return vi
      .spyOn(this.app.api.users, "getToken")
      .mockRejectedValue(new Error("no user token in tests"));
  }

  /** Stub outbound Bot Framework calls so posts do not hit the network. */
  stubOutbound() {
    this.stubUserToken();
    return vi
      .spyOn(this.app, "sendTo")
      .mockResolvedValue({ id: "sent", type: "message" });
  }

  /** Observe the SDK transport send, including the resolved conversation reference. */
  spyActivitySender() {
    const app = this.app as unknown as {
      activitySender: { send: (...args: unknown[]) => Promise<unknown> };
    };
    this.stubUserToken();
    return vi
      .spyOn(app.activitySender, "send")
      .mockResolvedValue({ id: "sent", type: "message" });
  }

  /** Accept webhooks without a JWT so handleWebhook can be driven end to end. */
  allowUnauthenticatedWebhooks() {
    const server = this.app.server as unknown as {
      authorize: () => Promise<unknown>;
    };
    vi.spyOn(server, "authorize").mockResolvedValue({ success: true, token });
    this.stubUserToken();
  }

  receive(body: { type: string; [key: string]: unknown }) {
    this.stubUserToken();
    return this.app.process({ body, token });
  }
}

/** Record the activity that owns each native chunk, without sending it to Teams. */
export class StreamTestAdapter extends TestTeamsAdapter {
  readonly close = vi.fn((_activityId: string) => {});
  readonly emit = vi.fn((_chunk: unknown, _activityId: string) => {});
  readonly dmThreadId = this.encodeThreadId({
    conversationId: "a:1-dm",
    serviceUrl,
  });

  receiveDM(id: string) {
    return this.receive({
      type: "message",
      id,
      text: id,
      channelId: "msteams",
      serviceUrl,
      timestamp: "2026-01-01T00:00:00.000Z",
      conversation: {
        id: "a:1-dm",
        conversationType: "personal",
        tenantId: "tenant",
      },
      from: { id: "29:user-1", name: "Ada" },
      recipient: { id: botId, name: "Bot" },
    });
  }

  protected override handleMessageActivity(
    ctx: Parameters<TeamsAdapter["handleMessageActivity"]>[0]
  ) {
    const id = ctx.activity.id;
    vi.spyOn(ctx.stream, "close").mockImplementation(async () => {
      this.close(id);
      return undefined;
    });
    let onChunk: ((activity: { id: string }) => void) | undefined;
    vi.spyOn(ctx.stream.events, "once").mockImplementation(((
      _event: string,
      listener: typeof onChunk
    ) => {
      onChunk = listener;
    }) as never);
    vi.spyOn(ctx.stream, "emit").mockImplementation((chunk) => {
      this.emit(chunk, id);
      onChunk?.({ id: `sent-${id}` });
    });
    return super.handleMessageActivity(ctx);
  }
}
