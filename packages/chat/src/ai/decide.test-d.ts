import type { Experimental_DecisionModel, LanguageModel } from "ai";
import { expectTypeOf, it } from "vitest";
import type { Adapter, Chat, Message, MessageContext, Thread } from "../index";
import { type DecideOptions, decide } from "./index";

interface State {
  topic: string;
}
declare const chat: Chat<{ slack: Adapter }, State>;
declare const thread: Thread<State>;
declare const message: Message;
declare const context: MessageContext;
declare const model: Experimental_DecisionModel;

it("accepts AI SDK decision models and preserves a promise when called directly", () => {
  expectTypeOf<
    NonNullable<DecideOptions["model"]>
  >().toEqualTypeOf<Experimental_DecisionModel>();
  expectTypeOf<Exclude<LanguageModel, string>>().not.toMatchTypeOf<
    NonNullable<DecideOptions["model"]>
  >();
  const custom = decide("Is the question resolved?", { model });
  const respond = decide.shouldRespond({
    model,
    instructions: "Only about previews",
  });
  const follow = decide.shouldSubscribe({ history: false });
  decide("Is this a follow-up?", {
    history: async (t, m, ctx) => {
      expectTypeOf(t).toEqualTypeOf<Thread<unknown>>();
      expectTypeOf(m).toEqualTypeOf<Message>();
      expectTypeOf(ctx).toEqualTypeOf<MessageContext | undefined>();
      return ctx?.skipped ?? [];
    },
  });
  expectTypeOf<{ history: true }>().not.toMatchTypeOf<DecideOptions>();
  const leave = decide.shouldUnsubscribe();
  expectTypeOf(custom(thread, message, context)).toEqualTypeOf<
    Promise<boolean>
  >();
  expectTypeOf(respond(thread, message)).toEqualTypeOf<Promise<boolean>>();
  expectTypeOf(follow(thread, message, context)).toEqualTypeOf<
    Promise<boolean>
  >();
  expectTypeOf(leave(thread, message)).toEqualTypeOf<Promise<boolean>>();
  chat.onNewMessage({ filter: custom }, () => {});
  chat.onSubscribedMessage({ filter: respond }, () => {});
  chat.onNewMention({ filter: follow }, async (t) => {
    await t.subscribe();
  });
  chat.onSubscribedMessage({ filter: leave }, async (t) => {
    await t.unsubscribe();
  });
});
