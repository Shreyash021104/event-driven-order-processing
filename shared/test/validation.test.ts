import { test } from "node:test";
import assert from "node:assert/strict";
import { validateOrderRequest, isUuid, LIMITS } from "../src/validation.js";

const good = {
  customerEmail: "you@example.com",
  items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1500 }],
};

function errorsOf(body: unknown): string[] {
  const r = validateOrderRequest(body);
  assert.equal(r.ok, false, "expected validation to fail");
  return r.ok ? [] : r.errors;
}

test("accepts a normal order and computes the total server-side", () => {
  const r = validateOrderRequest({ ...good, items: [...good.items, { sku: "GADGET", quantity: 1, unitPriceCents: 999 }] });
  assert.ok(r.ok);
  assert.equal(r.value.totalCents, 2 * 1500 + 999);
  assert.equal(r.value.faults, undefined);
});

test("rejects a negative quantity (used to ADD stock instead of reserving it)", () => {
  const errs = errorsOf({ ...good, items: [{ sku: "GIZMO", quantity: -500, unitPriceCents: 100 }] });
  assert.match(errs.join(), /quantity must be a whole number/);
});

test("rejects a fractional quantity (used to wedge the order in pending forever)", () => {
  assert.match(errorsOf({ ...good, items: [{ sku: "GIZMO", quantity: 1.5, unitPriceCents: 100 }] }).join(), /quantity/);
});

test("rejects zero, huge, and string quantities", () => {
  for (const quantity of [0, LIMITS.maxQuantity + 1, "2"]) {
    assert.match(errorsOf({ ...good, items: [{ sku: "W", quantity, unitPriceCents: 1 }] }).join(), /quantity/);
  }
});

test("rejects negative or missing prices (used to produce NaN totals and a 500)", () => {
  assert.match(errorsOf({ ...good, items: [{ sku: "W", quantity: 1, unitPriceCents: -1 }] }).join(), /unitPriceCents/);
  assert.match(errorsOf({ ...good, items: [{ sku: "W", quantity: 1 }] }).join(), /unitPriceCents/);
});

test("allows free items (price 0)", () => {
  assert.ok(validateOrderRequest({ ...good, items: [{ sku: "FREEBIE", quantity: 1, unitPriceCents: 0 }] }).ok);
});

test("rejects duplicate SKUs, bad SKU characters and too many lines", () => {
  assert.match(errorsOf({ ...good, items: [good.items[0], good.items[0]] }).join(), /more than once/);
  assert.match(errorsOf({ ...good, items: [{ sku: "a b", quantity: 1, unitPriceCents: 1 }] }).join(), /sku/);
  const many = Array.from({ length: LIMITS.maxLines + 1 }, (_, i) => ({ sku: `S${i}`, quantity: 1, unitPriceCents: 1 }));
  assert.match(errorsOf({ ...good, items: many }).join(), /at most/);
});

test("rejects missing or malformed email and non-object bodies", () => {
  assert.match(errorsOf({ items: good.items }).join(), /customerEmail/);
  assert.match(errorsOf({ ...good, customerEmail: "not-an-email" }).join(), /customerEmail/);
  assert.deepEqual(errorsOf(null), ["body must be a JSON object"]);
  assert.deepEqual(errorsOf([1, 2]), ["body must be a JSON object"]);
});

test("reports every problem at once, not just the first", () => {
  const errs = errorsOf({ customerEmail: "x", items: [{ sku: "", quantity: -1, unitPriceCents: -1 }] });
  assert.equal(errs.length, 4);
});

test("faults: accepts known keys, rejects wrong types and unknown keys", () => {
  const r = validateOrderRequest({ ...good, faults: { payment: true, stall: "shipping" } });
  assert.ok(r.ok);
  assert.deepEqual(r.value.faults, { payment: true, stall: "shipping" });
  assert.match(errorsOf({ ...good, faults: { stall: "order" } }).join(), /faults.stall/);
  assert.match(errorsOf({ ...good, faults: { payment: "yes" } }).join(), /faults.payment/);
  assert.match(errorsOf({ ...good, faults: { explode: true } }).join(), /unknown keys: explode/);
});

test("isUuid", () => {
  assert.ok(isUuid("6fb43246-40db-4523-94fc-dabbf2bbbdd5"));
  assert.ok(!isUuid("not-a-uuid"));
  assert.ok(!isUuid(undefined));
});
