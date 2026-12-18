import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type {
  ChatSpan,
  ChatSpanAttributes,
  ChatTelemetry,
  ChatTelemetryEvent,
} from "../telemetry";
import { recordEvent, recordOperation } from "./metrics";

/** Use the application's OpenTelemetry tracer and meter providers. */
export class OpenTelemetry implements ChatTelemetry {
  record(event: ChatTelemetryEvent) {
    recordEvent(event);
  }

  runDetached(callback: () => void) {
    context.with(ROOT_CONTEXT, callback);
  }

  startSpan(name: string, attributes: ChatSpanAttributes): ChatSpan {
    const parent = context.active();
    const span = trace
      .getTracer("chat")
      .startSpan(name, { attributes }, parent);
    const start = performance.now();
    return {
      run(callback) {
        context.with(trace.setSpan(parent, span), callback);
      },
      end(result) {
        const duration = (performance.now() - start) / 1000;
        const status = result.attributes?.["http.response.status_code"];
        const described = result.attributes?.["chat.outcome"];
        let outcome = typeof described === "string" ? described : "success";
        if (result.error || (typeof status === "number" && status >= 500)) {
          outcome = "error";
        } else if (typeof status === "number" && status >= 400) {
          outcome = "rejected";
        }
        try {
          // Metrics count every operation, even when the tracer drops the span.
          recordOperation(
            name,
            String(attributes["chat.platform"]),
            result.attributes,
            outcome,
            duration
          );
        } catch {
          // A failing meter must not prevent the span from finishing.
        }
        try {
          if (result.attributes) {
            span.setAttributes(result.attributes);
          }
          span.setAttribute("chat.outcome", outcome);
          if (outcome === "error") {
            // Exception messages and stacks can contain private chat content.
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
        } finally {
          span.end();
        }
      },
    };
  }
}
