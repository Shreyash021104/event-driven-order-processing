import { trace, context, SpanKind, type Span, TraceFlags } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { env } from "./env.js";
import type { Event, TraceContext } from "./events.js";

let serviceName = "unknown-service";

export function initTracing(name: string): void {
  serviceName = name;
  // Three modes, by env:
  //   OTLP_ENDPOINT set        -> export to Jaeger (the real, visual path)
  //   TRACE_CONSOLE=true       -> print spans to stdout (inspect without Jaeger)
  //   neither                  -> no span export (quiet; spans still propagate
  //                               across services so the plumbing is exercised)
  const processors: SpanProcessor[] = [];
  if (env.otlpEndpoint) {
    processors.push(
      new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${env.otlpEndpoint}/v1/traces` }) })
    );
  } else if (process.env.TRACE_CONSOLE === "true") {
    processors.push(new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() }));
  }

  // OpenTelemetry JS 3.x: the SDK lives in @opentelemetry/sdk-trace (the old
  // sdk-trace-base is deprecated), resources are built with
  // resourceFromAttributes(), and the provider no longer has register(), so
  // the global tracer provider and context manager are set explicitly.
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: name }),
    spanProcessors: processors,
  });
  // The context manager is what makes context.with()/getActiveSpan() actually
  // work across await boundaries. WITHOUT it, the active span is never found
  // at enqueue time, so no trace context rides on the event and every service
  // starts a fresh root trace — the whole order fragments into disconnected
  // traces instead of one. (Learned this the hard way; see the README.)
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
}

export function getTracer() {
  return trace.getTracer(serviceName);
}

// Serialize the currently-active span into the plain object we put on the
// outgoing event, so the next service can continue the same trace.
export function currentTraceContext(): TraceContext | undefined {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const ctx = span.spanContext();
  return { traceId: ctx.traceId, spanId: ctx.spanId, traceFlags: ctx.traceFlags };
}

// Run `fn` inside a span that is a child of the trace carried on an incoming
// event — this is what stitches per-service spans into one end-to-end trace
// for a whole order. Falls back to a fresh root span if the event has none.
export async function withEventSpan<T>(
  spanName: string,
  event: Event,
  fn: (span: Span) => Promise<T>
): Promise<T> {
  const tracer = getTracer();
  let parentCtx = context.active();
  if (event.trace) {
    parentCtx = trace.setSpanContext(context.active(), {
      traceId: event.trace.traceId,
      spanId: event.trace.spanId,
      traceFlags: event.trace.traceFlags as TraceFlags,
      isRemote: true,
    });
  }
  const span = tracer.startSpan(
    spanName,
    { kind: SpanKind.CONSUMER, attributes: { "order.id": event.orderId, "event.name": event.name } },
    parentCtx
  );
  try {
    return await context.with(trace.setSpan(parentCtx, span), () => fn(span));
  } catch (err) {
    span.recordException(err as Error);
    throw err;
  } finally {
    span.end();
  }
}
