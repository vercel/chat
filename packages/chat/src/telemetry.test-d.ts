import { expectTypeOf, it } from "vitest";
import type { ChatConfig, ChatTelemetry, ChatTelemetryEvent } from "./index";
import type { OpenTelemetry } from "./otel";

it("accepts OpenTelemetry and existing span-only providers without requiring a metrics hook", () => {
  expectTypeOf<OpenTelemetry>().toMatchTypeOf<
    NonNullable<ChatConfig["telemetry"]>
  >();
  expectTypeOf<
    Pick<ChatTelemetry, "startSpan">
  >().toMatchTypeOf<ChatTelemetry>();
  expectTypeOf<ChatConfig["telemetry"]>().toEqualTypeOf<
    ChatTelemetry | undefined
  >();
});

it("narrows metric events to the values each decision carries", () => {
  type Event = Parameters<NonNullable<ChatTelemetry["record"]>>[0];
  expectTypeOf<Event>().toEqualTypeOf<ChatTelemetryEvent>();
  expectTypeOf<
    Extract<Event, { type: "message.enqueued" }>["depth"]
  >().toBeNumber();
  expectTypeOf<
    Extract<Event, { type: "message.dropped" }>["reason"]
  >().toEqualTypeOf<"lock_conflict" | "queue_full">();
  expectTypeOf<
    Extract<Event, { type: "message.processed" }>["outcome"]
  >().toEqualTypeOf<"success" | "error">();
});
