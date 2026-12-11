import type { CardElement, TaskUpdateChunk } from "chat";
import { describe, expectTypeOf, it } from "vitest";
import type { WebCardData, WebPlanData, WebTaskData } from "./index";
import {
  sendWebAction as reactSendWebAction,
  type WebUIMessage,
  type WebUseChatHelpers,
} from "./react";
import {
  type WebChat as SvelteWebChat,
  sendWebAction as svelteSendWebAction,
} from "./svelte";
import {
  type WebChat as VueWebChat,
  sendWebAction as vueSendWebAction,
} from "./vue";

describe("WebUIMessage", () => {
  it("narrows data-card, data-task, and data-plan parts to their payloads", () => {
    const parts: WebUIMessage["parts"] = [];
    for (const part of parts) {
      if (part.type === "data-card") {
        expectTypeOf(part.data).toEqualTypeOf<WebCardData>();
        expectTypeOf(part.data).toEqualTypeOf<CardElement>();
      }
      if (part.type === "data-task") {
        expectTypeOf(part.data).toEqualTypeOf<WebTaskData>();
        expectTypeOf(part.data.status).toEqualTypeOf<
          TaskUpdateChunk["status"]
        >();
      }
      if (part.type === "data-plan") {
        expectTypeOf(part.data).toEqualTypeOf<WebPlanData>();
        expectTypeOf(part.data.title).toBeString();
      }
    }
  });

  it("exposes sendAction and sendWebAction on React, Vue, and Svelte chat entries", () => {
    expectTypeOf<
      WebUseChatHelpers<WebUIMessage>["sendAction"]
    >().toBeFunction();
    expectTypeOf<
      WebUseChatHelpers<WebUIMessage>["isActionPending"]
    >().toBeBoolean();
    expectTypeOf<VueWebChat<WebUIMessage>["sendAction"]>().toBeFunction();
    expectTypeOf<VueWebChat<WebUIMessage>["isActionPending"]>().toBeBoolean();
    expectTypeOf<SvelteWebChat<WebUIMessage>["sendAction"]>().toBeFunction();
    expectTypeOf<
      SvelteWebChat<WebUIMessage>["isActionPending"]
    >().toBeBoolean();
    expectTypeOf(reactSendWebAction).toBeFunction();
    expectTypeOf(vueSendWebAction).toBeFunction();
    expectTypeOf(svelteSendWebAction).toBeFunction();
  });
});
