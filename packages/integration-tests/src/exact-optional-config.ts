import type {
  Adapter,
  ChannelImpl,
  ChatConfig,
  ChatTelemetry,
  StateAdapter,
  ThreadImpl,
} from "chat";

declare const adapter: Adapter;
declare const stateAdapter: StateAdapter;
declare const telemetry: ChatTelemetry | undefined;

// Assignability under exactOptionalPropertyTypes. A conditional such as
// `enabled ? new OpenTelemetry() : undefined` is not a `telemetry?: ChatTelemetry`
// property.
export const telemetryConfig: Pick<ChatConfig, "telemetry"> = { telemetry };

export const threadConfig: ConstructorParameters<typeof ThreadImpl>[0] = {
  adapter,
  channelId: "slack:C123",
  id: "slack:C123:thread",
  stateAdapter,
  telemetry,
};

export const channelConfig: ConstructorParameters<typeof ChannelImpl>[0] = {
  adapter,
  id: "slack:C123",
  stateAdapter,
  telemetry,
};
