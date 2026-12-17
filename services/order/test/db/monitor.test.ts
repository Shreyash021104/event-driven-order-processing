// Alert monitor against a real Postgres: state is stored once per episode,
// only one replica evaluates at a time, and webhook delivery is in order,
// signed, retried and eventually given up on.
// Run with: npm run test:db (after npm run migrate).

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ORDER_DDL } from "../../src/schema.js";
import { ALERT_LOCK, alertsOverview, collectSnapshot, deliverNext, recordCheck, webhookSender } from "../../src/monitor.js";
import { DEFAULT_RULES, verifySignature, type Observation } from "../../src/alerts.js";
import { dbUrl, raceDb } from "../../../../scripts/test/race-helpers.js";

const db = raceDb(dbUrl("orders_svc"), "alerts_test");

const dlq = (count: number): Observation => ({
  key: "dead_letters:payment",
  rule: "dead_letters",
  severity: "critical",
  summary: `${count} messages waiting in payment.dead`,
  value: count,
  threshold: 0,
});
const notifications = async () =>
  (await db.pool.query<{ id: string; status: string; delivery: string; attempts: number; last_error: string | null }>(
    "SELECT id, status, delivery, attempts, last_error FROM alert_notifications ORDER BY id"
  )).rows;

// A webhook receiver that answers with whatever status the test sets.
let server: Server;
let hookUrl: URL;
let answer = 200;
const received: Array<{ headers: IncomingMessage["headers"]; body: string }> = [];

before(async () => {
  await db.setup(ORDER_DDL);
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = answer;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hookUrl = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
});
beforeEach(async () => {
  await db.pool.query("TRUNCATE alerts, alert_notifications, orders, outbox CASCADE");
  received.length = 0;
  answer = 200;
});
after(async () => {
  server.close();
  await db.teardown();
});

describe("alert monitor", () => {
  it("stores one firing and one resolved notification per episode", async () => {
    await recordCheck(db.pool, [dlq(1)], 0, true);
    await recordCheck(db.pool, [dlq(3)], 0, true); // still broken: refresh only
    const mid = await alertsOverview(db.pool);
    assert.equal(mid.firing.length, 1);
    assert.equal(mid.firing[0].value, 3, "the latest value is kept");
    await recordCheck(db.pool, [], 0, true);
    assert.deepEqual((await notifications()).map((n) => `${n.status}/${n.delivery}`), ["firing/pending", "resolved/pending"]);
    const end = await alertsOverview(db.pool);
    assert.equal(end.firing.length, 0);
    assert.deepEqual(end.recent.map((r) => r.status), ["resolved", "firing"], "newest first");
  });

  it("without a webhook the notices are kept as history only", async () => {
    await recordCheck(db.pool, [dlq(1)], 0, false);
    assert.deepEqual((await notifications()).map((n) => n.delivery), ["off"]);
    assert.equal((await alertsOverview(db.pool)).deliveries.off, 1);
  });

  it("skips the check while another replica holds the evaluator lock", async () => {
    const other = await db.begin();
    await other.c.query("SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))", [ALERT_LOCK]);
    assert.equal(await recordCheck(db.pool, [dlq(1)], 0, true), null);
    await db.commit(other.c);
    assert.equal((await notifications()).length, 0);
    assert.notEqual(await recordCheck(db.pool, [dlq(1)], 0, true), null);
  });

  it("two replicas checking at the same moment notify once", async () => {
    await Promise.all(Array.from({ length: 5 }, () => recordCheck(db.pool, [dlq(2)], 0, true)));
    assert.equal((await notifications()).length, 1);
  });

  it("measures the outbox, overdue orders, failure rate and an unreachable broker", async () => {
    await db.pool.query(`INSERT INTO outbox (event, created_at) VALUES ('{}', now() - interval '45 seconds'), ('{}', now())`);
    await db.pool.query(
      `INSERT INTO orders (customer_email, items, total_cents, status, deadline_at, updated_at) VALUES
       ('a@x.io', '[]', 1, 'paid', now() - interval '2 minutes', now()),
       ('b@x.io', '[]', 1, 'pending', now() + interval '2 minutes', now()),
       ('c@x.io', '[]', 1, 'failed', NULL, now()),
       ('d@x.io', '[]', 1, 'completed', NULL, now()),
       ('e@x.io', '[]', 1, 'failed', NULL, now() - interval '1 hour')`
    );
    const snap = await collectSnapshot(db.pool, () => Promise.reject(new Error("connect ECONNREFUSED")), DEFAULT_RULES);
    assert.equal(snap.outbox.unsent, 2);
    assert.ok(snap.outbox.oldestAgeMs! >= 44_000, String(snap.outbox.oldestAgeMs));
    assert.equal(snap.pastDeadline, 1);
    assert.deepEqual(snap.finished, { completed: 1, failed: 1 }, "the hour-old failure is outside the 15 minute window");
    assert.equal(snap.deadLetters, null);
    assert.match(snap.brokerError!, /ECONNREFUSED/);
  });

  it("delivers in order with a signature a receiver can verify", async () => {
    await recordCheck(db.pool, [dlq(1)], 0, true);
    await recordCheck(db.pool, [], 0, true);
    const send = webhookSender({ url: hookUrl, secret: "test-secret" });
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 3, retryCapMs: 1000 }), "delivered");
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 3, retryCapMs: 1000 }), "delivered");
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 3, retryCapMs: 1000 }), "idle");
    assert.deepEqual(received.map((r) => JSON.parse(r.body).status), ["firing", "resolved"]);
    for (const r of received) {
      assert.ok(verifySignature("test-secret", r.headers["x-alert-timestamp"] as string, r.body, r.headers["x-alert-signature"] as string));
      assert.equal(r.headers["content-type"], "application/json");
    }
    assert.match(JSON.parse(received[0].body).text, /^\[FIRING critical\] Dead letters: 1 messages waiting in payment\.dead/);
    assert.deepEqual((await notifications()).map((n) => n.delivery), ["delivered", "delivered"]);
  });

  it("a failing webhook is retried, blocks later notices until it succeeds, then gives up", async () => {
    await recordCheck(db.pool, [dlq(1)], 0, true);
    await recordCheck(db.pool, [], 0, true);
    const send = webhookSender({ url: hookUrl });
    answer = 500;
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 2, retryCapMs: 1000 }), "retry");
    let rows = await notifications();
    assert.equal(rows[0].attempts, 1);
    assert.equal(rows[0].last_error, "HTTP 500");
    // The first notice is backing off: the second must not overtake it.
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 2, retryCapMs: 1000 }), "waiting");
    assert.equal(received.length, 1);
    await db.pool.query("UPDATE alert_notifications SET next_attempt_at = now()");
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 2, retryCapMs: 1000 }), "gave_up");
    answer = 200;
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 2, retryCapMs: 1000 }), "delivered");
    rows = await notifications();
    assert.deepEqual(rows.map((n) => n.delivery), ["failed", "delivered"]);
  });

  it("an unreachable webhook fails without leaking its URL", async () => {
    await recordCheck(db.pool, [dlq(1)], 0, true);
    const send = webhookSender({ url: new URL("http://127.0.0.1:1/secret-token-path"), timeoutMs: 2000 });
    assert.equal(await deliverNext(db.pool, send, { maxAttempts: 5, retryCapMs: 1000 }), "retry");
    const [row] = await notifications();
    assert.ok(row.last_error && !row.last_error.includes("secret-token-path"), String(row.last_error));
  });
});
