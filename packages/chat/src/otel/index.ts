import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import type { ChatSpan, ChatSpanAttributes, ChatTelemetry } from "../telemetry";

/** Trace Chat SDK operations with the application's OpenTelemetry provider. */
export class OpenTelemetry implements ChatTelemetry {
  startSpan(name: string, attributes: ChatSpanAttributes): ChatSpan {
    const parent = context.active();
    const span = trace
      .getTracer("chat")
      .startSpan(name, { attributes }, parent);
    return {
      run(callback) {
        context.with(trace.setSpan(parent, span), callback);
      },
      end(result) {
        try {
          if (result.attributes) {
            span.setAttributes(result.attributes);
          }
          const status = result.attributes?.["http.response.status_code"];
          const failed =
            result.error || (typeof status === "number" && status >= 500);
          if (failed) {
            span.setAttribute("chat.outcome", "error");
            // Exception messages and stacks can contain private chat content.
            span.setStatus({ code: SpanStatusCode.ERROR });
          } else {
            span.setAttribute(
              "chat.outcome",
              typeof status === "number" && status >= 400
                ? "rejected"
                : "success"
            );
          }
        } finally {
          span.end();
        }
      },
    };
  }
}
