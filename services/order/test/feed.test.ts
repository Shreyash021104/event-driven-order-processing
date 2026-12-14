import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTimeline, classifyStep, cursorMax, formatSse, parseCursor, toFeedEntry } from "../src/feed.js";
import { parseWindowHours } from "../src/stats.js";

test("parseCursor: missing means from the start", () => {
  assert.equal(parseCursor(undefined), "0");
  assert.equal(parseCursor(""), "0");
});

test("parseCursor: accepts non-negative integers, normalises them", () => {
  assert.equal(parseCursor("42"), "42");
  assert.equal(parseCursor(" 007 "), "7");
  assert.equal(parseCursor("900719925474099312"), "900719925474099312"); // beyond Number precision
});

test("parseCursor: rejects anything else", () => {
  for (const bad of ["-1", "1.5", "abc", "1e3", "12345678901234567890", ["1"], 5]) {
    assert.equal(parseCursor(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("cursorMax compares as bigints, not strings", () => {
  assert.equal(cursorMax("9", "10"), "10");
  assert.equal(cursorMax("100", "99"), "100");
});

test("formatSse writes a well-formed frame", () => {
  assert.equal(
    formatSse({ id: "5", event: "saga", data: { a: 1 }, retryMs: 2000 }),
    'retry: 2000\nid: 5\nevent: saga\ndata: {"a":1}\n\n'
  );
});

test("formatSse cannot be tricked into extra fields", () => {
  const frame = formatSse({ id: "1\ndata: evil", event: "saga\r\nid: 9", data: { note: "line1\nline2" } });
  // exactly one data line, the newline inside the note stays JSON-escaped
  assert.equal(frame.split("\n").filter((l) => l.startsWith("data:")).length, 1);
  assert.equal(frame.split("\n").filter((l) => l.startsWith("id:")).length, 1);
  assert.ok(frame.includes('"line1\\nline2"'));
});

test("toFeedEntry maps a row and keeps the bigint id as a string", () => {
  const e = toFeedEntry({
    id: "12",
    order_id: "o-1",
    event_name: "stock.reserved",
    note: "stock reserved",
    at: new Date("2026-12-10T08:00:00.000Z"),
    status: "stock_reserved",
  });
  assert.deepEqual(e, {
    id: "12",
    orderId: "o-1",
    event: "stock.reserved",
    note: "stock reserved",
    at: "2026-12-10T08:00:00.000Z",
    status: "stock_reserved",
  });
});

test("classifyStep separates forward steps, failures, compensations and ignored late answers", () => {
  assert.equal(classifyStep("stock.reserved", "stock reserved"), "forward");
  assert.equal(classifyStep("stock.failed", "inventory failed: insufficient stock"), "failure");
  assert.equal(classifyStep("payment.failed", "payment failed: card declined — compensating: release stock"), "compensation");
  assert.equal(classifyStep("saga.timeout", "payment did not respond within 4s"), "compensation");
  assert.equal(classifyStep("order.cancelled", "cancelled by customer"), "compensation");
  assert.equal(classifyStep("payment.completed", "late payment ignored: order already failed"), "ignored");
});

test("buildTimeline computes time since placed and per-step durations", () => {
  const t = buildTimeline([
    { event_name: "order.created", note: "order placed", at: "2026-12-10T08:00:00.000Z" },
    { event_name: "stock.reserved", note: "stock reserved", at: "2026-12-10T08:00:00.250Z" },
    { event_name: "payment.failed", note: "payment failed: x — compensating: release stock", at: "2026-12-10T08:00:01.000Z" },
  ]);
  assert.deepEqual(
    t.map((s) => [s.event, s.sincePlacedMs, s.sincePreviousMs, s.kind]),
    [
      ["order.created", 0, 0, "forward"],
      ["stock.reserved", 250, 250, "forward"],
      ["payment.failed", 1000, 750, "compensation"],
    ]
  );
  assert.deepEqual(buildTimeline([]), []);
});

test("parseWindowHours defaults to 24 and bounds the window", () => {
  assert.equal(parseWindowHours(undefined), 24);
  assert.equal(parseWindowHours("1"), 1);
  assert.equal(parseWindowHours("720"), 720);
  for (const bad of ["0", "721", "-5", "2.5", "abc", ["3"]]) assert.equal(parseWindowHours(bad), null);
});

test("classifyStep marks dead-letter operator actions", () => {
  assert.equal(classifyStep("dead_letter.replayed", "stock.reserved replayed to payment by an operator"), "operator");
  assert.equal(classifyStep("dead_letter.discarded", "x"), "operator");
});
