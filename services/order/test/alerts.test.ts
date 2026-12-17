import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RULES,
  alertRulesFromEnv,
  evaluate,
  notificationText,
  parseWebhookUrl,
  retryDelayMs,
  signBody,
  transition,
  verifySignature,
  webhookBody,
  type AlertRecord,
  type HealthSnapshot,
  type Observation,
} from "../src/alerts.js";

const healthy: HealthSnapshot = {
  deadLetters: [
    { queue: "inventory", count: 0 },
    { queue: "payment", count: 0 },
    { queue: "tracking", count: null },
  ],
  outbox: { unsent: 0, oldestAgeMs: null },
  pastDeadline: 0,
  finished: { completed: 40, failed: 2 },
};

test("a healthy system raises nothing", () => {
  assert.deepEqual(evaluate(healthy, DEFAULT_RULES), []);
});

test("each dead-letter queue over the threshold is its own critical alert", () => {
  const s = { ...healthy, deadLetters: [{ queue: "payment", count: 3 }, { queue: "inventory", count: 1 }, { queue: "shipping", count: null }] };
  const out = evaluate(s, DEFAULT_RULES);
  assert.deepEqual(out.map((o) => o.key), ["dead_letters:payment", "dead_letters:inventory"]);
  assert.equal(out[0].severity, "critical");
  assert.match(out[0].summary, /3 messages waiting in payment\.dead/);
  assert.match(out[1].summary, /1 message waiting/);
  // threshold 2: one message is fine, three are not
  assert.deepEqual(evaluate(s, { ...DEFAULT_RULES, dlqThreshold: 2 }).map((o) => o.key), ["dead_letters:payment"]);
});

test("an unreachable broker is one critical alert, not one per queue", () => {
  const out = evaluate({ ...healthy, deadLetters: null, brokerError: "connect ECONNREFUSED 127.0.0.1:5672" }, DEFAULT_RULES);
  assert.equal(out.length, 1);
  assert.equal(out[0].key, "broker_unreachable");
  assert.match(out[0].summary, /ECONNREFUSED/);
});

test("orders past their deadline mean the watchdog is behind", () => {
  const out = evaluate({ ...healthy, pastDeadline: 2 }, DEFAULT_RULES);
  assert.equal(out[0].key, "orders_past_deadline");
  assert.match(out[0].summary, /2 open orders more than 30 s past/);
});

test("outbox backlog alerts only when the oldest event is older than the limit", () => {
  assert.deepEqual(evaluate({ ...healthy, outbox: { unsent: 500, oldestAgeMs: 29_000 } }, DEFAULT_RULES), []);
  const out = evaluate({ ...healthy, outbox: { unsent: 5, oldestAgeMs: 45_000 } }, DEFAULT_RULES);
  assert.equal(out[0].key, "outbox_backlog");
  assert.equal(out[0].severity, "warning");
  assert.equal(out[0].value, 45);
});

test("failure rate needs enough finished orders before it can alert", () => {
  // 5 of 9 failed: above 50% but under the 10-order minimum
  assert.deepEqual(evaluate({ ...healthy, finished: { completed: 4, failed: 5 } }, DEFAULT_RULES), []);
  const out = evaluate({ ...healthy, finished: { completed: 5, failed: 5 } }, DEFAULT_RULES);
  assert.equal(out[0].key, "failure_rate");
  assert.match(out[0].summary, /50% of orders failed in the last 15 min \(5 of 10\)/);
  assert.deepEqual(evaluate({ ...healthy, finished: { completed: 6, failed: 4 } }, DEFAULT_RULES), []);
});

test("rules come from ALERT_* variables and bad values fail loudly", () => {
  const r = alertRulesFromEnv({ ALERT_INTERVAL_MS: "1000", ALERT_DLQ_THRESHOLD: "5", ALERT_FAILURE_RATE: "0.25", ALERT_FOR_MS: "0" });
  assert.equal(r.intervalMs, 1000);
  assert.equal(r.dlqThreshold, 5);
  assert.equal(r.failureRate, 0.25);
  assert.deepEqual(alertRulesFromEnv({}), DEFAULT_RULES);
  assert.throws(() => alertRulesFromEnv({ ALERT_INTERVAL_MS: "fast" }), /ALERT_INTERVAL_MS/);
  assert.throws(() => alertRulesFromEnv({ ALERT_INTERVAL_MS: "10" }), /between 250/);
  assert.throws(() => alertRulesFromEnv({ ALERT_FAILURE_RATE: "50%" }), /ALERT_FAILURE_RATE/);
  assert.throws(() => alertRulesFromEnv({ ALERT_FAILURE_RATE: "1.5" }), /ALERT_FAILURE_RATE/);
  assert.throws(() => alertRulesFromEnv({ ALERT_FAILURE_RATE: "0" }), /ALERT_FAILURE_RATE/);
});

const obs = (key: string, value = 1): Observation => ({
  key,
  rule: "dead_letters",
  severity: "critical",
  summary: `${value} waiting`,
  value,
  threshold: 0,
});
const t = (s: number) => new Date(Date.UTC(2026, 11, 17, 12, 0, s));

test("with no hold time an alert fires on first sight and notifies once", () => {
  const a = transition([], [obs("dead_letters:payment")], t(0), 0);
  assert.equal(a.records[0].state, "firing");
  assert.equal(a.records[0].firedAt, t(0).toISOString());
  assert.deepEqual(a.notifications.map((n) => n.status), ["firing"]);

  // Still broken, value changed: refreshed, but no second notification.
  const b = transition(a.records, [obs("dead_letters:payment", 4)], t(15), 0);
  assert.equal(b.records[0].state, "firing");
  assert.equal(b.records[0].value, 4);
  assert.equal(b.records[0].since, t(0).toISOString());
  assert.equal(b.notifications.length, 0);

  // Gone: resolved, with a notification.
  const c = transition(b.records, [], t(30), 0);
  assert.equal(c.records[0].state, "resolved");
  assert.equal(c.records[0].resolvedAt, t(30).toISOString());
  assert.deepEqual(c.notifications.map((n) => n.status), ["resolved"]);
  assert.match(notificationText(c.notifications[0]), /\[RESOLVED\] Dead letters \(dead_letters:payment\) cleared after 30 s/);

  // Resolved and still clear: nothing changes.
  assert.deepEqual(transition(c.records, [], t(45), 0), { records: [], notifications: [] });
});

test("a hold time keeps an alert pending, and a blip that clears first never notifies", () => {
  const a = transition([], [obs("x")], t(0), 20_000);
  assert.equal(a.records[0].state, "pending");
  assert.equal(a.notifications.length, 0);
  const b = transition(a.records, [obs("x")], t(10), 20_000);
  assert.equal(b.records[0].state, "pending");
  const c = transition(b.records, [obs("x")], t(20), 20_000);
  assert.equal(c.records[0].state, "firing");
  assert.equal(c.notifications.length, 1);

  const blip = transition(a.records, [], t(5), 20_000);
  assert.equal(blip.records[0].state, "resolved");
  assert.equal(blip.notifications.length, 0, "a pending alert that clears is silent");
});

test("a problem that comes back after resolving is a new episode", () => {
  const fired = transition([], [obs("x")], t(0), 0).records;
  const resolved = transition(fired, [], t(10), 0).records;
  const again = transition(resolved, [obs("x")], t(20), 0);
  assert.equal(again.records[0].since, t(20).toISOString());
  assert.equal(again.records[0].resolvedAt, null);
  assert.deepEqual(again.notifications.map((n) => n.status), ["firing"]);
});

test("several alerts move independently", () => {
  const a = transition([], [obs("a"), obs("b")], t(0), 0);
  const b = transition(a.records, [obs("b"), obs("c")], t(10), 0);
  const byKey = Object.fromEntries(b.records.map((r) => [r.key, r.state]));
  assert.deepEqual(byKey, { a: "resolved", b: "firing", c: "firing" });
  assert.deepEqual(
    b.notifications.map((n) => `${n.status}:${n.alert.key}`).sort(),
    ["firing:c", "resolved:a"]
  );
});

test("the webhook body works as a Slack message and carries structure", () => {
  const n = { status: "firing" as const, alert: transition([], [obs("dead_letters:payment", 3)], t(0), 0).records[0] as AlertRecord };
  const body = JSON.parse(webhookBody(7, n));
  assert.equal(body.text, "[FIRING critical] Dead letters: 3 waiting");
  assert.equal(body.id, 7);
  assert.equal(body.status, "firing");
  assert.equal(body.alert.key, "dead_letters:payment");
});

test("signatures verify, and a changed body, secret or stale timestamp does not", () => {
  const now = 1_800_000_000_000;
  const ts = now / 1000;
  const sig = signBody("s3cret", ts, '{"a":1}');
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.ok(verifySignature("s3cret", String(ts), '{"a":1}', sig, now));
  assert.ok(!verifySignature("s3cret", String(ts), '{"a":2}', sig, now));
  assert.ok(!verifySignature("other", String(ts), '{"a":1}', sig, now));
  assert.ok(!verifySignature("s3cret", String(ts), '{"a":1}', sig, now + 301_000), "older than 5 minutes");
  assert.ok(!verifySignature("s3cret", undefined, '{"a":1}', sig, now));
  assert.ok(!verifySignature("s3cret", String(ts), '{"a":1}', "sha256=short", now));
});

test("retries back off exponentially up to the cap", () => {
  assert.deepEqual([1, 2, 3, 4, 7, 8].map((a) => retryDelayMs(a, 60_000)), [1000, 2000, 4000, 8000, 60_000, 60_000]);
  assert.equal(retryDelayMs(3, 2000), 2000);
});

test("the webhook URL must be http(s) without credentials, and only its host is exposed", () => {
  assert.equal(parseWebhookUrl(undefined), null);
  assert.equal(parseWebhookUrl("  "), null);
  assert.equal(parseWebhookUrl("https://hooks.slack.com/services/T0/B0/XYZ")?.host, "hooks.slack.com");
  assert.throws(() => parseWebhookUrl("file:///etc/passwd"), /http/);
  assert.throws(() => parseWebhookUrl("not a url"), /valid URL/);
  assert.throws(() => parseWebhookUrl("https://user:pw@example.com/hook"), /user name/);
});
