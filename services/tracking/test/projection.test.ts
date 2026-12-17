import { test } from "node:test";
import assert from "node:assert/strict";
import { canRequestCancel, foldOrder, moneySummary, describe, type JournalEvent } from "../src/projection.js";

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

// --- customer self-service cancel ------------------------------------------

const request = (offset: number, id = `req${offset}`) =>
  ev("order.cancel_requested", offset, { customerEmail: "Ana@Example.com", reason: "wrong size" }, id);

test("no cancel request: none shown, and an in-progress order can be cancelled", () => {
  const v = foldOrder(ORDER, [created(), ev("stock.reserved", 100)])!;
  assert.equal(v.cancelRequest, null);
  assert.equal(canRequestCancel(v), true);
});

test("a request with no answer yet is pending and blocks a second request", () => {
  const v = foldOrder(ORDER, [created(), ev("stock.reserved", 100), request(150, "rq")])!;
  assert.equal(v.status, "stock_reserved");
  assert.deepEqual(
    { id: v.cancelRequest?.requestId, state: v.cancelRequest?.state, reason: v.cancelRequest?.reason },
    { id: "rq", state: "pending", reason: "wrong size" }
  );
  assert.equal(canRequestCancel(v), false);
  assert.equal(v.history.at(-1)?.text, "You asked to cancel this order");
});

test("the request is done once the order is cancelled, whatever order the events arrive in", () => {
  const evs = [created(), request(150, "rq"), ev("payment.refund", 200), ev("order.cancelled", 210, { reason: "customer: wrong size" })];
  for (const p of permutations(evs)) {
    const v = foldOrder(ORDER, p)!;
    assert.equal(v.status, "cancelled");
    assert.equal(v.cancelRequest?.state, "done");
    assert.equal(canRequestCancel(v), false);
  }
});

test("a refusal is matched to its request by id and shows the reason", () => {
  const evs = [
    created(),
    request(150, "rq"),
    ev("shipping.dispatched", 160, { trackingNumber: "TRK-9" }),
    ev("order.completed", 170),
    ev("order.cancel_rejected", 180, { requestId: "rq", reason: "the order has already shipped", status: "completed" }),
  ];
  for (const p of permutations(evs)) {
    const v = foldOrder(ORDER, p)!;
    assert.equal(v.status, "completed");
    assert.equal(v.cancelRequest?.state, "refused");
    assert.equal(v.cancelRequest?.refusal, "the order has already shipped");
  }
  assert.equal(describe(evs[4]), "Cancellation refused (the order has already shipped)");
});

test("a refusal of an older request does not refuse the newer one", () => {
  const v = foldOrder(ORDER, [
    created(),
    request(100, "old"),
    ev("order.cancel_rejected", 110, { requestId: "old", reason: "the email does not match this order", status: "pending" }),
    request(200, "new"),
  ])!;
  assert.equal(v.cancelRequest?.requestId, "new");
  assert.equal(v.cancelRequest?.state, "pending");
});

test("after a refusal the customer may ask again while the order is still in progress", () => {
  const v = foldOrder(ORDER, [
    created(),
    request(100, "old"),
    ev("order.cancel_rejected", 110, { requestId: "old", reason: "try again", status: "pending" }),
  ])!;
  assert.equal(v.cancelRequest?.state, "refused");
  assert.equal(canRequestCancel(v), true);
});

test("an order that failed before the answer arrived marks the request overtaken", () => {
  const v = foldOrder(ORDER, [created(), request(100, "rq"), ev("order.failed", 120, { reason: "declined", failedStep: "payment" })])!;
  assert.equal(v.cancelRequest?.state, "overtaken");
});

test("shipped or finished orders cannot be cancelled by the customer", () => {
  for (const status of ["shipped", "completed", "failed", "cancelled"] as const) {
    assert.equal(canRequestCancel({ status, cancelRequest: null }), false, status);
  }
});
