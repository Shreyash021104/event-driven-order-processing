import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMetrics, escapeLabel, formatMetrics } from "../src/metrics.js";

test("exposition text has HELP and TYPE before the samples, and escapes label values", () => {
  const text = formatMetrics([
    { name: "x_total", help: "Line one\nline two \\ end", type: "counter", samples: [{ labels: { q: 'a"b\\c\nd' }, value: 3 }] },
    { name: "empty", help: "no samples", type: "gauge", samples: [] },
    { name: "y", help: "y", type: "gauge", samples: [{ value: NaN }, { value: 1.5 }] },
  ]);
  assert.equal(
    text,
    [
      "# HELP x_total Line one\\nline two \\\\ end",
      "# TYPE x_total counter",
      'x_total{q="a\\"b\\\\c\\nd"} 3',
      "# HELP y y",
      "# TYPE y gauge",
      "y NaN",
      "y 1.5",
      "",
    ].join("\n")
  );
  assert.equal(escapeLabel("plain"), "plain");
});

test("bad metric or label names are refused rather than producing an unparseable scrape", () => {
  assert.throws(() => formatMetrics([{ name: "bad-name", help: "", type: "gauge", samples: [{ value: 1 }] }]), /invalid metric name/);
  assert.throws(() => formatMetrics([{ name: "ok", help: "", type: "gauge", samples: [{ labels: { "a-b": "1" }, value: 1 }] }]), /invalid label/);
});

test("the order service's metrics cover statuses, queues, outbox, latency and alerts", () => {
  const text = formatMetrics(
    buildMetrics({
      ordersByStatus: { completed: 10, failed: 2 },
      snapshot: {
        deadLetters: [
          { queue: "payment", count: 3 },
          { queue: "tracking", count: null },
        ],
        outbox: { unsent: 4, oldestAgeMs: 1500 },
        pastDeadline: 1,
        finished: { completed: 10, failed: 2 },
      },
      lastHour: {
        completion: { count: 10, p50Ms: 1200, p95Ms: 2500, maxMs: 3000 },
        steps: { inventory: { count: 10, p50Ms: 300, p95Ms: 400 }, payment: { count: 0, p50Ms: null, p95Ms: null }, shipping: { count: 5, p50Ms: 250, p95Ms: 260 } },
      },
      firingByRule: { dead_letters: 1 },
      deliveries: { delivered: 2 },
    })
  );
  for (const line of [
    'order_service_orders{status="completed"} 10',
    'order_service_orders{status="pending"} 0',
    "order_service_orders_past_deadline 1",
    "order_service_outbox_unsent 4",
    "order_service_outbox_oldest_unsent_seconds 1.5",
    "order_service_broker_up 1",
    'order_service_dead_letters{queue="payment"} 3',
    'order_service_saga_completion_seconds{quantile="0.95"} 2.5',
    'order_service_step_latency_seconds{step="inventory",quantile="0.5"} 0.3',
    'order_service_alerts_firing{rule="dead_letters"} 1',
    'order_service_alerts_firing{rule="broker_unreachable"} 0',
    'order_service_alert_notifications{delivery="delivered"} 2',
  ]) {
    assert.ok(text.includes(line + "\n"), `missing: ${line}`);
  }
  assert.ok(!text.includes('queue="tracking"'), "a queue that does not exist yet has no sample");
  assert.ok(!text.includes('step="payment"'), "a step with no data has no sample");
});

test("broker down shows as broker_up 0 with no dead-letter samples", () => {
  const text = formatMetrics(
    buildMetrics({
      ordersByStatus: {},
      snapshot: { deadLetters: null, outbox: { unsent: 0, oldestAgeMs: null }, pastDeadline: 0, finished: { completed: 0, failed: 0 } },
      lastHour: { completion: { count: 0, p50Ms: null, p95Ms: null, maxMs: null }, steps: { inventory: { count: 0, p50Ms: null, p95Ms: null }, payment: { count: 0, p50Ms: null, p95Ms: null }, shipping: { count: 0, p50Ms: null, p95Ms: null } } },
      firingByRule: {},
      deliveries: {},
    })
  );
  assert.ok(text.includes("order_service_broker_up 0\n"));
  assert.ok(!text.includes("order_service_dead_letters"));
  assert.ok(text.includes("order_service_outbox_oldest_unsent_seconds 0\n"));
});
