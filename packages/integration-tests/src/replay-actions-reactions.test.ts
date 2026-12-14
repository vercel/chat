/**
 * Replay tests for actions (button clicks) and reactions.
 *
 * These tests replay actual webhook payloads recorded from production
 * to verify the Chat SDK handles button clicks and emoji reactions correctly.
 *
 * Fixtures are loaded from JSON files in fixtures/replay/actions-reactions/
 */

import type { ActionEvent, ReactionEvent } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import gchatFixtures from "../fixtures/replay/actions-reactions/gchat.json";
import slackFixtures from "../fixtures/replay/actions-reactions/slack.json";
import teamsFixtures from "../fixtures/replay/actions-reactions/teams.json";
import gchatDM from "../fixtures/replay/dm/gchat.json";
import {
  createGchatTestContext,
  createSlackTestContext,
  createTeamsTestContext,
  expectSentMessage,
  expectValidAction,
  expectValidReaction,
  type GchatTestContext,
  type SlackTestContext,
  type TeamsTestContext,
} from "./replay-test-utils";

describe("Replay Tests - Actions & Reactions", () => {
  describe("Slack", () => {
    let ctx: SlackTestContext;
    let capturedAction: ActionEvent | null = null;
    let capturedReaction: ReactionEvent | null = null;

    beforeEach(() => {
      vi.clearAllMocks();
      capturedAction = null;
      capturedReaction = null;

      ctx = createSlackTestContext(
        { botName: slackFixtures.botName, botUserId: slackFixtures.botUserId },
        {
          onMention: async (thread) => {
            await thread.subscribe();
          },
          onAction: async (event) => {
            capturedAction = event;
            await event.thread?.post(`Action received: ${event.actionId}`);
          },
          onReaction: async (event) => {
            capturedReaction = event;
            await event.thread?.post(`Thanks for the ${event.emoji}!`);
          },
        }
      );
    });

    afterEach(async () => {
      await ctx.chat.shutdown();
    });

    it("should handle block_actions button click", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(slackFixtures.mention);
      vi.clearAllMocks();

      // Send block_actions payload
      await ctx.sendSlackAction(slackFixtures.action);

      expectValidAction(capturedAction, {
        actionId: "info",
        userId: "U00FAKEUSER1",
        userName: "testuser",
        adapterName: "slack",
        channelId: "slack:C00FAKECHAN1",
        isDM: false,
      });

      expectSentMessage(ctx.mockClient, "Action received: info");
    });

    it("should handle reaction_added event", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(slackFixtures.mention);
      vi.clearAllMocks();

      // Send reaction event
      await ctx.sendWebhook(slackFixtures.reaction);

      expectValidReaction(capturedReaction, {
        emojiName: "thumbs_up",
        rawEmoji: "+1",
        added: true,
        userId: "U00FAKEUSER1",
        adapterName: "slack",
        channelId: "slack:C00FAKECHAN1",
        messageId: "1767326126.896109",
        isDM: false,
      });

      expectSentMessage(ctx.mockClient, "Thanks for the");
    });

    it("should handle static_select action and extract value from selected_option", async () => {
      await ctx.sendWebhook(slackFixtures.mention);
      vi.clearAllMocks();

      await ctx.sendSlackAction(slackFixtures.staticSelectAction);

      expectValidAction(capturedAction, {
        actionId: "quick_action",
        userId: "U00FAKEUSER1",
        userName: "testuser",
        adapterName: "slack",
        channelId: "slack:C00FAKECHAN1",
        isDM: false,
      });

      expect(capturedAction?.value).toBe("greet");
      expectSentMessage(ctx.mockClient, "Action received: quick_action");
    });

    it("should handle radio_buttons action and extract value from selected_option", async () => {
      await ctx.sendWebhook(slackFixtures.mention);
      vi.clearAllMocks();

      await ctx.sendSlackAction(slackFixtures.radioButtonsAction);

      expectValidAction(capturedAction, {
        actionId: "plan_selected",
        userId: "U00FAKEUSER1",
        userName: "testuser",
        adapterName: "slack",
        channelId: "slack:C00FAKECHAN1",
        isDM: false,
      });

      expect(capturedAction?.value).toBe("all_text");
      expectSentMessage(ctx.mockClient, "Action received: plan_selected");
    });
  });

  describe("Teams", () => {
    let ctx: TeamsTestContext;
    let capturedAction: ActionEvent | null = null;
    let capturedReaction: ReactionEvent | null = null;

    beforeEach(async () => {
      vi.clearAllMocks();
      capturedAction = null;
      capturedReaction = null;

      ctx = await createTeamsTestContext(
        { botName: teamsFixtures.botName, appId: teamsFixtures.appId },
        {
          onMention: async (thread) => {
            await thread.subscribe();
          },
          onAction: async (event) => {
            capturedAction = event;
            await event.thread?.post(`Action received: ${event.actionId}`);
          },
          onReaction: async (event) => {
            capturedReaction = event;
            await event.thread?.post(`Thanks for the ${event.emoji}!`);
          },
        }
      );
    });

    afterEach(async () => {
      await ctx.chat.shutdown();
    });

    it("should handle adaptive card action submit", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(teamsFixtures.mention);
      ctx.mockTeamsApp.clearMocks();

      // Send action payload
      await ctx.sendWebhook(teamsFixtures.action);

      expectValidAction(capturedAction, {
        actionId: "info",
        userName: "Test User",
        adapterName: "teams",
        isDM: false,
      });

      // Teams user ID format
      expect(capturedAction?.user.userId).toContain("29:");

      expectSentMessage(ctx.mockTeamsApp, "Action received: info");
    });

    it("should handle messageReaction event", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(teamsFixtures.mention);
      ctx.mockTeamsApp.clearMocks();

      // Send reaction event
      await ctx.sendWebhook(teamsFixtures.reaction);

      expectValidReaction(capturedReaction, {
        emojiName: "thumbs_up",
        rawEmoji: "like",
        added: true,
        adapterName: "teams",
        isDM: false,
      });

      // Teams user ID format
      expect(capturedReaction?.user.userId).toContain("29:");

      expectSentMessage(ctx.mockTeamsApp, "Thanks for the");
    });
  });

  describe("Google Chat", () => {
    let ctx: GchatTestContext;
    let capturedAction: ActionEvent | null = null;
    let capturedReaction: ReactionEvent | null = null;

    beforeEach(async () => {
      vi.clearAllMocks();
      capturedAction = null;
      capturedReaction = null;

      ctx = await createGchatTestContext(
        { botName: gchatFixtures.botName, botUserId: gchatFixtures.botUserId },
        {
          onMention: async (thread) => {
            await thread.subscribe();
          },
          onAction: async (event) => {
            capturedAction = event;
            await event.thread?.post(`Action received: ${event.actionId}`);
          },
          onReaction: async (event) => {
            capturedReaction = event;
            await event.thread?.post(`Thanks for the ${event.emoji}!`);
          },
        }
      );
    });

    afterEach(async () => {
      await ctx.chat.shutdown();
    });

    it("should handle card button click", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(gchatFixtures.mention);
      ctx.mockChatApi.clearMocks();

      // Send button click payload
      await ctx.sendWebhook(gchatFixtures.action);

      expectValidAction(capturedAction, {
        actionId: "hello",
        userId: "users/100000000000000000001",
        userName: "Test User",
        adapterName: "gchat",
        isDM: false,
      });

      expect(capturedAction?.threadId).toBe(ctx.captured.mentionThread?.id);
      expectSentMessage(ctx.mockChatApi, "Action received: hello");
    });

    it.each([
      { type: "DM" },
      { spaceType: "DIRECT_MESSAGE" },
    ])("should share the DM thread and state with a card click marked %o", async (marker) => {
      let dmThreadId: string | undefined;
      ctx.chat.onDirectMessage(async (thread) => {
        dmThreadId = thread.id;
        await thread.setState({ pending: "hello" });
      });
      await ctx.sendWebhook(gchatDM.dmMessage);

      // Replay the recorded room click in the DM, on a different Google thread.
      const click = gchatFixtures.action;
      const { buttonClickedPayload } = click.chat;
      const { dmSpaceName } = gchatDM;
      const message = {
        ...buttonClickedPayload.message,
        name: `${dmSpaceName}/messages/card`,
        space: { name: dmSpaceName },
        thread: { name: `${dmSpaceName}/threads/card` },
      };
      await ctx.sendWebhook({
        ...click,
        chat: {
          ...click.chat,
          buttonClickedPayload: {
            space: { name: dmSpaceName, ...marker },
            message,
          },
        },
      });

      expect(dmThreadId).toBe(`gchat:${dmSpaceName}:dm`);
      expect(capturedAction?.threadId).toBe(dmThreadId);
      expect(capturedAction?.messageId).toBe(message.name);
      expect(capturedAction?.thread?.isDM).toBe(true);
      expect(await capturedAction?.thread?.state).toEqual({ pending: "hello" });
    });

    it("should handle reaction via Pub/Sub", async () => {
      // First subscribe via mention
      await ctx.sendWebhook(gchatFixtures.mention);
      ctx.mockChatApi.clearMocks();

      // Send reaction via Pub/Sub
      await ctx.sendWebhook(gchatFixtures.reaction);

      expectValidReaction(capturedReaction, {
        emojiName: "thumbs_up",
        rawEmoji: "👍",
        added: true,
        userId: "users/100000000000000000001",
        adapterName: "gchat",
      });

      // Verify messageId format
      expect(capturedReaction?.messageId).toContain("messages/");

      expectSentMessage(ctx.mockChatApi, "Thanks for the");
    });
  });
});
