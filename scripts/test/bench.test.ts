import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULTS,
  allowedOutcomes,
  checkInvariants,
  checkTrackingView,
  parseArgs,
  parseMix,
  percentile,
  planOrders,
  renderMarkdown,
  stepLatencies,
  summarize,
  type BenchResult,
  type OrderFacts,
} from "../bench/lib.js";

test("parseArgs: defaults, flags and ORDER_URL", () => {
  const o = parseArgs([], { ORDER_URL: "http://x:1" });
  assert.ok(o !== "help");
  assert.equal(o.orders, DEFAULTS.orders);
  assert.equal(o.orderUrl, "http://x:1");
  const p = parseArgs(["--orders", "50", "--concurrency", "5", "--stock", "10", "--duplicates", "0", "--json", "r.json"]);
  assert.ok(p !== "help");
  assert.deepEqual([p.orders, p.concurrency, p.stock, p.duplicatePercent, p.json], [50, 5, 10, 0, "r.json"]);
  assert.equal(parseArgs(["--help"]), "help");
});

test("parseArgs: rejects bad input with a clear message", () => {
  assert.throws(() => parseArgs(["--orders", "0"]), /--orders must be from 1/);
  assert.throws(() => parseArgs(["--orders", "1.5"]), /whole number/);
  assert.throws(() => parseArgs(["--concurrency"]), /needs a value/);
  assert.throws(() => parseArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseArgs(["--duplicates", "101"]), /from 0 to 100/);
});

test("parseMix: must name known scenarios once and add up to 100", () => {
  assert.deepEqual(parseMix("happy=50, cancel=50"), { happy: 50, payment: 0, shipping: 0, cancel: 50 });
  assert.throws(() => parseMix("happy=60,cancel=50"), /add up to 100 \(got 110\)/);
  assert.throws(() => parseMix("happy=100,refund=0"), /unknown scenario "refund"/);
  assert.throws(() => parseMix("happy=50,happy=50"), /given twice/);
  assert.throws(() => parseMix("happy"), /expected name=percent/);
});

test("planOrders: exact counts per kind, repeatable for a seed", () => {
  const plan = planOrders({ orders: 101, mix: { happy: 70, payment: 10, shipping: 10, cancel: 10 }, duplicatePercent: 0, seed: 7 });
  assert.equal(plan.length, 101);
  const count = (k: string) => plan.filter((p) => p.kind === k).length;
  assert.equal(count("happy") + count("payment") + count("shipping") + count("cancel"), 101);
  assert.equal(count("happy"), 71); // 70.7 has the largest remainder, so it gets the extra order
  assert.equal(count("payment"), 10);
  assert.ok(plan.every((p) => !p.duplicate));
  assert.ok(plan.filter((p) => p.kind === "cancel").every((p) => p.cancelAfterMs >= 0 && p.cancelAfterMs < 400));
  const again = planOrders({ orders: 101, mix: { happy: 70, payment: 10, shipping: 10, cancel: 10 }, duplicatePercent: 0, seed: 7 });
  assert.deepEqual(again, plan);
  const all = planOrders({ orders: 20, mix: { happy: 100, payment: 0, shipping: 0, cancel: 0 }, duplicatePercent: 100, seed: 1 });
  assert.ok(all.every((p) => p.duplicate && p.kind === "happy"));
});

test("percentile and summarize use nearest rank", () => {
  const s = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(s, 50), 50);
  assert.equal(percentile(s, 95), 100);
  assert.equal(percentile([], 50), null);
  assert.deepEqual(summarize([3, 1, 2]), { count: 3, p50: 2, p95: 3, p99: 3, max: 3 });
});

test("stepLatencies: time between the events that start and end each step", () => {
  const log = [
    { orderId: "a", event: "order.created", atMs: 0 },
    { orderId: "a", event: "stock.reserved", atMs: 100 },
    { orderId: "a", event: "payment.completed", atMs: 150 },
    { orderId: "a", event: "shipping.dispatched", atMs: 170 },
    { orderId: "b", event: "order.created", atMs: 0 },
    { orderId: "b", event: "stock.reserved", atMs: 300 },
    { orderId: "b", event: "payment.failed", atMs: 400 },
  ];
  const s = stepLatencies(log);
  assert.equal(s.inventory.count, 2);
  assert.equal(s.inventory.max, 300);
  assert.equal(s.payment.count, 1);
  assert.equal(s.payment.p50, 50);
  assert.equal(s.shipping.p50, 20);
});

test("allowedOutcomes: cancels that lost the race may complete; limited stock may fail at inventory", () => {
  assert.deepEqual(allowedOutcomes("happy", null, false), ["completed"]);
  assert.deepEqual(allowedOutcomes("happy", null, true), ["completed", "failed@inventory"]);
  assert.deepEqual(allowedOutcomes("cancel", 202, false), ["cancelled"]);
  assert.deepEqual(allowedOutcomes("cancel", 409, false), ["completed"]);
  assert.deepEqual(allowedOutcomes("shipping", null, false), ["failed@shipping"]);
});

function order(over: Partial<OrderFacts>): OrderFacts {
  return {
    id: over.id ?? "o",
    kind: "happy",
    cancelStatus: null,
    status: "completed",
    failedStep: null,
    failureReason: null,
    totalCents: 1000,
    quantity: 1,
    reservation: { released: false, units: 1 },
    payment: { status: "captured", amountCents: 1000 },
    shipment: "dispatched",
    ...over,
  };
}
const failed = (over: Partial<OrderFacts>) =>
  order({ kind: "payment", status: "failed", failedStep: "payment", reservation: { released: true, units: 1 }, payment: null, shipment: null, ...over });
const broken = (r: ReturnType<typeof checkInvariants>) => r.filter((i) => !i.ok).map((i) => i.name);

test("checkInvariants: a healthy run passes every check", () => {
  const r = checkInvariants([order({ id: "a" }), failed({ id: "b" })], { seeded: 10, available: 9 }, false);
  assert.deepEqual(broken(r), []);
  assert.equal(r.length, 9);
});

test("checkInvariants: catches a leaked unit of stock (the bug the bench found)", () => {
  const r = checkInvariants(
    [order({ id: "a" }), order({ id: "c", kind: "cancel", cancelStatus: 202, status: "cancelled", reservation: { released: true, units: 0 }, payment: { status: "refunded", amountCents: 1000 }, shipment: "recalled" })],
    { seeded: 10, available: 8 },
    false
  );
  assert.deepEqual(broken(r), ["every unit of stock is accounted for"]);
});

test("checkInvariants: catches charges, shipments and stock held for orders that did not complete", () => {
  const r = checkInvariants(
    [failed({ id: "x", payment: { status: "captured", amountCents: 1000 }, shipment: "dispatched", reservation: { released: false, units: 1 } })],
    { seeded: 10, available: 9 },
    false
  );
  assert.deepEqual(broken(r), [
    "every unit of stock is accounted for",
    "only completed orders keep their stock",
    "nobody is charged for an order that did not complete",
    "nothing ships for an order that did not complete",
  ]);
  assert.deepEqual(r.find((i) => i.name === "nothing ships for an order that did not complete")!.examples, ["x"]);
});

test("checkInvariants: catches an oversold SKU, unfinished sagas, wrong amounts and wrong outcomes", () => {
  const r = checkInvariants(
    [
      order({ id: "a", payment: { status: "captured", amountCents: 999 } }),
      order({ id: "b" }),
      order({ id: "p", status: "paid", reservation: null, payment: null, shipment: null }),
      order({ id: "s", kind: "shipping" }),
    ],
    { seeded: 2, available: -1 },
    true
  );
  assert.ok(broken(r).includes("stock is never oversold"));
  assert.ok(broken(r).includes("every order finished"));
  assert.ok(broken(r).includes("every completed order was charged exactly its total"));
  assert.ok(broken(r).includes("every order ended the way its scenario should"));
});

test("renderMarkdown: a readable report with every invariant", () => {
  const invariants = checkInvariants([order({ id: "a" })], { seeded: 5, available: 4 }, false);
  const r: BenchResult = {
    startedAt: "2026-12-15T00:00:00.000Z",
    runId: "abcd1234",
    sku: "BENCH-abcd1234",
    options: { ...DEFAULTS, orders: 1 },
    placement: { placed: 1, rejected: 0, wallMs: 10, perSecond: 100 },
    run: { wallMs: 500, finishedPerSecond: 2 },
    endToEnd: summarize([500]),
    endToEndCompleted: summarize([500]),
    steps: stepLatencies([]),
    outcomes: { "happy: completed": 1 },
    duplicatesSent: 0,
    settleMs: 12,
    invariants,
    passed: true,
  };
  const md = renderMarkdown(r);
  assert.match(md, /# Bench run abcd1234/);
  assert.match(md, /p50 500 ms/);
  assert.match(md, /## Invariants: all held/);
  assert.equal((md.match(/\| pass \|/g) ?? []).length, 9);
});

test("checkInvariants: deadline timeouts are reported as an outcome problem, not a consistency bug", () => {
  const r = checkInvariants(
    [failed({ id: "t", kind: "happy", failedStep: "inventory", failureReason: "inventory did not respond within 4s" })],
    { seeded: 10, available: 10 },
    false
  );
  const bad = r.filter((i) => !i.ok);
  assert.deepEqual(bad.map((i) => [i.name, i.kind]), [["every order ended the way its scenario should", "outcome"]]);
  assert.match(bad[0].detail, /1 of them hit the saga step deadline/);
});

test("checkTrackingView: agrees when the read model matches every service", () => {
  const views = new Map([
    ["a", { status: "completed", chargedCents: 1000, refundRequested: false, trackingNumber: "T1", shipmentCancelRequested: false }],
    ["b", { status: "failed", chargedCents: 0, refundRequested: false, trackingNumber: null, shipmentCancelRequested: false }],
  ]);
  const r = checkTrackingView([order({ id: "a" }), failed({ id: "b" })], views);
  assert.equal(r.ok, true, r.detail);
});

test("checkTrackingView: catches a stale status, a charge shown as kept, a missing view", () => {
  const ok = { status: "completed", chargedCents: 1000, refundRequested: false, trackingNumber: "T1", shipmentCancelRequested: false };
  const r = checkTrackingView(
    [order({ id: "a" }), order({ id: "b" }), failed({ id: "c" }), order({ id: "d" })],
    new Map([
      ["a", { ...ok, status: "paid" }],
      ["b", ok],
      ["c", { status: "failed", chargedCents: 1000, refundRequested: false, trackingNumber: null, shipmentCancelRequested: false }],
    ])
  );
  assert.equal(r.ok, false);
  assert.equal(r.kind, "consistency");
  assert.deepEqual(r.examples.sort(), ["a", "c", "d"]);
  assert.match(r.detail, /1 missing/);
});
