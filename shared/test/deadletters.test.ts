import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConsumeMessage } from "amqplib";
import { processDelivery, deadLetterQueueOf, MAX_ATTEMPTS, type Delivery, type DeliveryChannel } from "../src/bus.js";
import { describeDeadLetter, replayHeaders, isServiceQueue, SERVICE_QUEUES } from "../src/deadletters.js";
import { validateOrderRequest } from "../src/validation.js";

// A fake channel that records what the bus does with a delivery.
function fakeChannel() {
  const sent: Array<{ queue: string; content: Buffer; options: any }> = [];
  const acked: ConsumeMessage[] = [];
  const ch: DeliveryChannel = {
    sendToQueue: ((queue: string, content: Buffer, options: any) => {
      sent.push({ queue, content, options });
      return true;
    }) as DeliveryChannel["sendToQueue"],
    ack: ((m: ConsumeMessage) => void acked.push(m)) as DeliveryChannel["ack"],
  };
  return { ch, sent, acked };
}

function message(body: string, headers: Record<string, unknown> = {}, messageId = "evt-1"): ConsumeMessage {
  return {
    content: Buffer.from(body),
    fields: { routingKey: "stock.reserved", deliveryTag: 1, redelivered: false, exchange: "orders.events", consumerTag: "c" },
    properties: { messageId, headers, contentType: "application/json" },
  } as unknown as ConsumeMessage;
}

const event = JSON.stringify({ id: "evt-1", name: "stock.reserved", orderId: "o-1", occurredAt: "", payload: {} });
const now = () => new Date("2026-12-14T08:00:00.000Z");
const immediately = (fn: () => void) => fn();

test("success: the handler runs once and the message is acked", async () => {
  const { ch, sent, acked } = fakeChannel();
  const seen: Delivery[] = [];
  await processDelivery(ch, "payment", message(event), async (_e, d) => void seen.push(d), { now });
  assert.deepEqual(seen, [{ attempt: 1, replayed: false }]);
  assert.equal(acked.length, 1);
  assert.equal(sent.length, 0);
});

test("failure: the retry goes back to the SAME queue only, never the topic exchange", async () => {
  const { ch, sent, acked } = fakeChannel();
  await processDelivery(ch, "payment", message(event), async () => { throw new Error("boom"); }, { now, schedule: immediately });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].queue, "payment", "a retry must not reach other services bound to stock.reserved");
  assert.equal(sent[0].options.headers["x-attempt"], 2);
  assert.equal(sent[0].options.messageId, "evt-1");
  assert.equal(acked.length, 1, "the original is acked once the retry is queued");
});

test("after MAX_ATTEMPTS the message is parked in that service's own dead-letter queue with the reason", async () => {
  const { ch, sent, acked } = fakeChannel();
  await processDelivery(
    ch,
    "payment",
    message(event, { "x-attempt": MAX_ATTEMPTS }),
    async () => { throw new Error("card processor exploded"); },
    { now, schedule: immediately }
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].queue, deadLetterQueueOf("payment"));
  assert.equal(sent[0].queue, "payment.dead");
  const h = sent[0].options.headers;
  assert.equal(h["x-dead-reason"], "Error: card processor exploded");
  assert.equal(h["x-dead-queue"], "payment");
  assert.equal(h["x-dead-at"], "2026-12-14T08:00:00.000Z");
  assert.equal(h["x-routing-key"], "stock.reserved");
  assert.equal(h["x-attempt"], MAX_ATTEMPTS);
  assert.equal(acked.length, 1);
});

test("an unparseable message is dead-lettered at once, and gets an id so it can be addressed", async () => {
  const { ch, sent } = fakeChannel();
  let ran = false;
  const msg = message("{not json", {}, null as unknown as string);
  await processDelivery(ch, "inventory", msg, async () => void (ran = true), { now });
  assert.equal(ran, false);
  assert.equal(sent[0].queue, "inventory.dead");
  assert.match(sent[0].options.headers["x-dead-reason"], /^unparseable message/);
  assert.match(sent[0].options.messageId, /^unidentified-/);
});

test("a replayed message tells the handler it was replayed, and keeps that on retries", async () => {
  const { ch, sent } = fakeChannel();
  const seen: Delivery[] = [];
  await processDelivery(
    ch,
    "payment",
    message(event, { "x-attempt": 1, "x-replayed": 1 }),
    async (_e, d) => {
      seen.push(d);
      throw new Error("still broken");
    },
    { now, schedule: immediately }
  );
  assert.deepEqual(seen, [{ attempt: 1, replayed: true }]);
  assert.equal(sent[0].options.headers["x-replayed"], 1);
});

test("very long error messages are cut so headers stay small", async () => {
  const { ch, sent } = fakeChannel();
  await processDelivery(ch, "payment", message(event, { "x-attempt": MAX_ATTEMPTS }), async () => {
    throw new Error("x".repeat(800));
  }, { now });
  assert.ok(sent[0].options.headers["x-dead-reason"].length <= 510);
});

test("describeDeadLetter reads our headers and the event inside", () => {
  const d = describeDeadLetter(
    message(event, {
      "x-attempt": 5,
      "x-dead-reason": "Error: boom",
      "x-dead-at": "2026-12-14T08:00:00.000Z",
      "x-routing-key": "stock.reserved",
      "x-replayed": 2,
    })
  );
  assert.equal(d.messageId, "evt-1");
  assert.equal(d.eventName, "stock.reserved");
  assert.equal(d.orderId, "o-1");
  assert.equal(d.reason, "Error: boom");
  assert.equal(d.attempts, 5);
  assert.equal(d.replayCount, 2);
  assert.equal(d.deadAt, "2026-12-14T08:00:00.000Z");
});

test("describeDeadLetter understands messages parked by older versions (x-death header)", () => {
  const at = new Date("2026-12-01T00:00:00.000Z");
  const d = describeDeadLetter(message(event, { "x-death": [{ reason: "rejected", time: at, "routing-keys": ["stock.reserved"] }] }));
  assert.equal(d.reason, "rejected (rejected)");
  assert.equal(d.deadAt, at.toISOString());
  assert.equal(d.routingKey, "stock.reserved");
});

test("describeDeadLetter keeps a non-JSON body as text and cuts huge bodies", () => {
  const d = describeDeadLetter(message("<script>alert(1)</script>" + "y".repeat(10000)));
  assert.equal(d.event, null);
  assert.equal(d.eventName, null);
  assert.ok(d.body.startsWith("<script>"), "returned as plain text; the dashboard renders it with textContent");
  assert.ok(d.body.length <= 4003);
  assert.equal(d.sizeBytes, 25 + 10000);
});

test("replayHeaders gives a fresh retry budget, counts replays and drops dead-letter markers", () => {
  const h = replayHeaders({ "x-attempt": 5, "x-replayed": 1, "x-dead-reason": "boom", "x-dead-at": "t", "x-death": [], "x-routing-key": "k" }, now());
  assert.equal(h["x-attempt"], 1);
  assert.equal(h["x-replayed"], 2);
  assert.equal(h["x-replayed-at"], "2026-12-14T08:00:00.000Z");
  assert.equal(h["x-routing-key"], "k");
  assert.equal(h["x-dead-reason"], undefined);
  assert.equal(h["x-death"], undefined);
});

test("only the system's own queues can be inspected or replayed into", () => {
  for (const q of SERVICE_QUEUES) assert.ok(isServiceQueue(q));
  for (const q of ["payment.dead", "amq.rabbitmq.trace", "", "../payment", 42, null]) assert.equal(isServiceQueue(q), false);
});

test("validation accepts faults.crash for a saga step and rejects anything else", () => {
  const base = { customerEmail: "a@example.com", items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1 }] };
  const ok = validateOrderRequest({ ...base, faults: { crash: "payment" } });
  assert.ok(ok.ok && ok.value.faults?.crash === "payment");
  const bad = validateOrderRequest({ ...base, faults: { crash: "order" } });
  assert.ok(!bad.ok && /faults.crash must be one of/.test(bad.errors.join()));
});
