import { test } from "node:test";
import assert from "node:assert/strict";
import { foldOrder, moneySummary, describe, type JournalEvent } from "../src/projection.js";

const ORDER = "11111111-1111-4111-8111-111111111111";
let seq = 0;
const t0 = Date.parse("2026-12-15T10:00:00Z");
function ev(name: string, offsetMs: number, payload: Record<string, unknown> = {}, id?: string): JournalEvent {
  seq++;
  return { seq, id: id ?? `e${seq}`, name, occurredAt: new Date(t0 + offsetMs), payload };
}

const created = () =>
  ev("order.created", 0, {
    customerEmail: "Ana@Example.com",
    totalCents: 2500,
    items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1250 }],
    faults: { payment: true },
  });

function happy(): JournalEvent[] {
  return [
    created(),
    ev("stock.reserved", 100, { reservationId: "r1", amountCents: 2500 }),
    ev("payment.completed", 200, { paymentId: "p1", amountCents: 2500 }),
    ev("shipping.dispatched", 300, { shipmentId: "s1", trackingNumber: "TRK-1" }),
    ev("order.completed", 400),
  ];
}

/** Every permutation of a small list (used to prove order independence). */
function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

test("empty journal folds to nothing", () => {
  assert.equal(foldOrder(ORDER, []), null);
});

test("happy path: completed, charged, tracking number, full history", () => {
  const v = foldOrder(ORDER, happy())!;
  assert.equal(v.status, "completed");
  assert.equal(v.customerEmail, "Ana@Example.com");
  assert.equal(v.totalCents, 2500);
  assert.deepEqual(v.items, [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1250 }]);
  assert.equal(v.chargedCents, 2500);
  assert.equal(v.trackingNumber, "TRK-1");
  assert.equal(v.refundRequested, false);
  assert.equal(v.history.length, 5);
  assert.equal(v.history[3].text, "Shipped, tracking number TRK-1");
  assert.equal(v.eventsApplied, 5);
  assert.equal(v.placedAt, new Date(t0).toISOString());
  assert.equal(v.lastEventAt, new Date(t0 + 400).toISOString());
  assert.equal(moneySummary(v), "$25.00 charged");
});

test("in-flight statuses follow the furthest forward step", () => {
  const evs = happy();
  assert.equal(foldOrder(ORDER, evs.slice(0, 1))!.status, "placed");
  assert.equal(foldOrder(ORDER, evs.slice(0, 2))!.status, "stock_reserved");
  assert.equal(foldOrder(ORDER, evs.slice(0, 3))!.status, "paid");
  assert.equal(foldOrder(ORDER, evs.slice(0, 4))!.status, "shipped");
});

test("arrival order does not matter: all 120 permutations give the same view", () => {
  const evs = happy();
  const expected = foldOrder(ORDER, evs);
  for (const p of permutations(evs)) assert.deepEqual(foldOrder(ORDER, p), expected);
});

test("a late payment never moves a cancelled order back to paid", () => {
  const evs = [
    created(),
    ev("stock.reserved", 100),
    ev("order.cancelled", 150, { reason: "customer request" }),
    ev("shipping.cancel", 151, { reason: "order cancelled" }),
    ev("payment.refund", 152, { reason: "order cancelled" }),
    ev("inventory.release", 153, { reason: "order cancelled" }),
    ev("payment.completed", 200, { paymentId: "p1", amountCents: 2500 }),
  ];
  for (const p of [evs, [...evs].reverse()]) {
    const v = foldOrder(ORDER, p)!;
    assert.equal(v.status, "cancelled");
    assert.equal(v.statusReason, "customer request");
    assert.equal(v.chargedCents, 2500);
    assert.equal(v.refundRequested, true);
    assert.equal(moneySummary(v), "$25.00 charged, refund issued");
  }
});

test("failure keeps the failed step and reason; no charge reads 'not charged'", () => {
  const v = foldOrder(ORDER, [
    created(),
    ev("stock.reserved", 100),
    ev("payment.failed", 200, { reason: "card declined" }),
    ev("inventory.release", 210, { reason: "payment failed" }),
    ev("order.failed", 211, { reason: "card declined", failedStep: "payment" }),
  ])!;
  assert.equal(v.status, "failed");
  assert.equal(v.failedStep, "payment");
  assert.equal(v.statusReason, "card declined");
  assert.equal(moneySummary(v), "You were not charged");
  assert.equal(v.history.at(-1)!.text, "Order failed at payment (card declined)");
});

test("a recalled shipment is visible", () => {
  const v = foldOrder(ORDER, [
    created(),
    ev("shipping.dispatched", 300, { trackingNumber: "TRK-9" }),
    ev("order.cancelled", 310, { reason: "changed my mind" }),
    ev("shipping.cancel", 311, { reason: "order cancelled" }),
  ])!;
  assert.equal(v.trackingNumber, "TRK-9");
  assert.equal(v.shipmentCancelRequested, true);
});

test("events before order.created still fold; the email arrives later", () => {
  const early = foldOrder(ORDER, [ev("stock.reserved", 100)])!;
  assert.equal(early.customerEmail, null);
  assert.equal(early.status, "stock_reserved");
  assert.equal(moneySummary(early), "Not charged yet");
});

test("duplicate event ids are applied once", () => {
  const c = created();
  const v = foldOrder(ORDER, [c, { ...c, seq: 99 }])!;
  assert.equal(v.eventsApplied, 1);
  assert.equal(v.history.length, 1);
});

test("malformed payloads do not throw and drop bad item lines", () => {
  const v = foldOrder(ORDER, [
    ev("order.created", 0, { customerEmail: 42, items: [{ sku: "A", quantity: "2" }, null, { sku: "B", quantity: 1, unitPriceCents: 5 }] }),
    ev("payment.completed", 1, { amountCents: "lots" }),
  ])!;
  assert.equal(v.customerEmail, null);
  assert.deepEqual(v.items, [{ sku: "B", quantity: 1, unitPriceCents: 5 }]);
  assert.equal(v.chargedCents, 0);
});

test("describe falls back to the event name for unknown events", () => {
  assert.equal(describe({ name: "something.new", payload: {} }), "something.new");
});
