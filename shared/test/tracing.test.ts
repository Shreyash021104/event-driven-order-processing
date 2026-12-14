import { test } from "node:test";
import assert from "node:assert/strict";
import { context, trace } from "@opentelemetry/api";
import { initTracing, getTracer, currentTraceContext, withEventSpan } from "../src/tracing.js";
import type { Event } from "../src/events.js";

// Guards the OpenTelemetry 3.x upgrade: without a registered context manager
// the active span is lost after an await, no trace context rides on outgoing
// events, and every service starts its own disconnected trace.
initTracing("tracing-test");

test("the active span survives an await, so events carry the trace context", async () => {
  const span = getTracer().startSpan("root");
  await context.with(trace.setSpan(context.active(), span), async () => {
    await new Promise((r) => setTimeout(r, 5));
    const ctx = currentTraceContext();
    assert.ok(ctx, "expected an active span after await");
    assert.equal(ctx.traceId, span.spanContext().traceId);
    assert.equal(ctx.spanId, span.spanContext().spanId);
  });
  span.end();
});

test("withEventSpan continues the trace carried on an incoming event", async () => {
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const event = {
    id: "e",
    name: "stock.reserved",
    orderId: "o",
    occurredAt: "",
    payload: {},
    trace: { traceId, spanId: "b7ad6b7169203331", traceFlags: 1 },
  } as unknown as Event;
  await withEventSpan("payment stock.reserved", event, async (span) => {
    assert.equal(span.spanContext().traceId, traceId);
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(currentTraceContext()?.traceId, traceId);
  });
});

test("no active span means no trace context (and no crash)", () => {
  assert.equal(currentTraceContext(), undefined);
});
