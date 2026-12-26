import { expectTypeOf, it } from "vitest";
import type {
  Adapter,
  Channel,
  Chat,
  Message,
  MessageContext,
  MessageFilter,
  MessageHandler,
  MessageHandlerOptions,
  Thread,
} from "./index";
import { mentionsBot } from "./index";

const HELP = /help/i;

interface State {
  enabled: boolean;
}

declare const chat: Chat<{ slack: Adapter }, State>;
declare const handler: MessageHandler<State>;
declare const patternOrOptions: RegExp | MessageHandlerOptions<State>;

it("accepts mentionsBot on a bot with custom thread state", () => {
  chat.onSubscribedMessage({ filter: mentionsBot }, handler);
  expectTypeOf(mentionsBot).returns.toEqualTypeOf<boolean>();
});

it("accepts reusable sync and async filters with the bot's thread state", () => {
  const filter: MessageFilter<State> = async (thread) =>
    (await thread.state)?.enabled === true;
  const options: MessageHandlerOptions<State> = { filter };
  chat.onNewMessage(options, handler);
  chat.onSubscribedMessage(options, handler);
  chat.onNewMention(options, handler);
  chat.onDirectMessage(
    {
      filter: (thread, message, context) => {
        expectTypeOf(thread).toEqualTypeOf<Thread<State>>();
        expectTypeOf(message).toEqualTypeOf<Message>();
        expectTypeOf(context).toEqualTypeOf<MessageContext | undefined>();
        return true;
      },
    },
    (thread, message, channel, context) => {
      expectTypeOf(thread).toEqualTypeOf<Thread<State>>();
      expectTypeOf(message).toEqualTypeOf<Message>();
      expectTypeOf(channel).toEqualTypeOf<Channel<State>>();
      expectTypeOf(context).toEqualTypeOf<MessageContext | undefined>();
    }
  );
});

it("preserves handler-only and RegExp registrations", () => {
  chat.onNewMessage(handler);
  chat.onNewMessage(HELP, handler);
  chat.onSubscribedMessage(handler);
  chat.onNewMention(handler);
  chat.onDirectMessage((_thread, _message, channel) => {
    expectTypeOf(channel).toEqualTypeOf<Channel<State>>();
  });
});

it("accepts a union without widening the onNewMessage parameter tuple", () => {
  chat.onNewMessage(patternOrOptions, handler);
  expectTypeOf<Parameters<typeof chat.onNewMessage>>().toEqualTypeOf<
    [RegExp, MessageHandler<State>]
  >();
});

it("requires a filter that returns a boolean or a promise of one", () => {
  expectTypeOf<{ filter: () => string }>().not.toMatchTypeOf<
    MessageHandlerOptions<State>
  >();
  expectTypeOf<{ filter: () => Promise<number> }>().not.toMatchTypeOf<
    MessageHandlerOptions<State>
  >();
  expectTypeOf<MessageFilter<State>>().returns.toEqualTypeOf<
    boolean | Promise<boolean>
  >();
});
