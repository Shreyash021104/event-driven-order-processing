import { test } from "node:test";
import assert from "node:assert/strict";
import { canAdvance, compensationsForAbort, isTerminal, stepAwaited } from "../src/state.js";

test("forward events advance the order one way only", () => {
  assert.ok(canAdvance("pending", "stock_reserved"));
  assert.ok(canAdvance("stock_reserved", "paid"));
  assert.ok(canAdvance("paid", "completed"));
  // Out-of-order delivery (retries) must never move status backwards.
  assert.ok(!canAdvance("paid", "stock_reserved"));
  assert.ok(!canAdvance("paid", "paid"));
});

test("a late answer can never resurrect a finished order", () => {
  for (const terminal of ["failed", "cancelled", "completed"]) {
    assert.ok(isTerminal(terminal));
    assert.ok(!canAdvance(terminal, "stock_reserved"), terminal);
    assert.ok(!canAdvance(terminal, "paid"), terminal);
    assert.ok(!canAdvance(terminal, "completed"), terminal);
  }
});

test("the saga knows which participant it is waiting on", () => {
  assert.equal(stepAwaited("pending"), "inventory");
  assert.equal(stepAwaited("stock_reserved"), "payment");
  assert.equal(stepAwaited("paid"), "shipping");
  assert.equal(stepAwaited("completed"), null);
});

test("aborting an in-flight order compensates every step, in reverse", () => {
  for (const s of ["pending", "stock_reserved", "paid"]) {
    assert.deepEqual(compensationsForAbort(s), ["shipping.cancel", "payment.refund", "inventory.release"]);
  }
});

test("aborting a finished order does nothing", () => {
  for (const s of ["completed", "failed", "cancelled"]) assert.deepEqual(compensationsForAbort(s), []);
});
