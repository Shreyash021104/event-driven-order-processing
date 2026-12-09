// Integration test for the whole event-driven system. Assumes the five
// services are running (npm run dev) and RabbitMQ + the per-service
// databases are up. Exercises, against ONE running system:
//   1. Happy path        — order reaches 'completed'
//   2. Payment failure    — compensation releases reserved stock
//   3. Shipping failure   — compensation refunds payment AND releases stock
//   4. Idempotency        — a duplicated order.created reserves stock ONCE
//   5. Step deadline      — a hung payment service times out; stock released
//   6. Late answer        — a payment arriving after the timeout is ignored,
//                           and shipping refuses to dispatch it
//   7. Customer cancel    — cancelling a paid order refunds + releases
//   8. Cancel race        — a cancel that overtakes order.created leaves a
//                           tombstone, so the late reservation is refused
//   9. Cancel rules       — cancelling a finished order is a 409
//  10. Input validation   — bad orders are rejected with 400 before the bus
//  11. Partial stock      — a multi-line order with one unavailable line
//                           doesn't leak the other lines' stock
//
// Scenarios 5-8 need a short step timeout: start the services with
// SAGA_STEP_TIMEOUT_MS=4000 (CI does). With the 30s default they still pass,
// just slowly.
//
// Usage: npm run test:saga

import { connect as pgConnect } from "./_pg.js";
import { connect as busConnect, publishEvent, makeEvent, closeBus } from "@shared/core";

const ORDER_URL = process.env.ORDER_URL ?? "http://localhost:4000";
const STEP_TIMEOUT_MS = Number(process.env.SAGA_STEP_TIMEOUT_MS ?? 30000);
const TERMINAL = ["completed", "failed", "cancelled"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function placeOrder(body: unknown): Promise<string> {
  const res = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`create order failed: ${res.status}`);
  return (await res.json()).id;
}

async function getOrder(orderId: string): Promise<{ order: Record<string, any>; sagaLog: Array<{ event_name: string; note: string }> }> {
  const res = await fetch(`${ORDER_URL}/orders/${orderId}`);
  if (!res.ok) throw new Error(`get order failed: ${res.status}`);
  return res.json();
}

async function waitForStatus(orderId: string, timeoutMs = 20000, wanted: string[] = TERMINAL): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let status = "unknown";
  while (Date.now() < deadline) {
    const res = await fetch(`${ORDER_URL}/orders/${orderId}`);
    if (res.ok) {
      status = (await res.json()).order.status as string;
      if (wanted.includes(status)) return status;
    }
    await sleep(300);
  }
  throw new Error(`order ${orderId} never reached ${wanted.join("/")} (last status: ${status})`);
}

async function cancel(orderId: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${ORDER_URL}/orders/${orderId}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "changed my mind" }),
  });
  return { status: res.status, body: await res.json() };
}

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  PASS: ${name}`);
  else {
    console.error(`  FAIL: ${name} ${detail}`);
    failures++;
  }
}

async function main() {
  const inventory = pgConnect("inventory_svc");
  const payment = pgConnect("payment_svc");
  const shipping = pgConnect("shipping_svc");

  async function stock(sku: string): Promise<number> {
    return Number((await inventory.query("SELECT available FROM stock WHERE sku=$1", [sku])).rows[0].available);
  }

  // --- 1. Happy path ---
  console.log("\n[1] Happy path");
  const before1 = await stock("WIDGET");
  const o1 = await placeOrder({
    customerEmail: "happy@example.com",
    items: [{ sku: "WIDGET", quantity: 3, unitPriceCents: 1000 }],
  });
  check("order completes", (await waitForStatus(o1)) === "completed");
  check("stock decremented by 3", (await stock("WIDGET")) === before1 - 3);

  // --- 2. Payment failure → stock released ---
  console.log("\n[2] Payment failure (compensation: release stock)");
  const before2 = await stock("WIDGET");
  const o2 = await placeOrder({
    customerEmail: "payfail@example.com",
    items: [{ sku: "WIDGET", quantity: 4, unitPriceCents: 1000 }],
    faults: { payment: true },
  });
  check("order fails", (await waitForStatus(o2)) === "failed");
  await new Promise((r) => setTimeout(r, 1500)); // let compensation land
  check("stock restored (net zero change)", (await stock("WIDGET")) === before2, `got ${await stock("WIDGET")}, expected ${before2}`);

  // --- 3. Shipping failure → refund + release ---
  console.log("\n[3] Shipping failure (compensation: refund + release stock)");
  const before3 = await stock("WIDGET");
  const o3 = await placeOrder({
    customerEmail: "shipfail@example.com",
    items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1000 }],
    faults: { shipping: true },
  });
  check("order fails", (await waitForStatus(o3)) === "failed");
  await new Promise((r) => setTimeout(r, 1500));
  check("stock restored", (await stock("WIDGET")) === before3);
  const payRow = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o3]);
  check("payment refunded", payRow.rows[0]?.status === "refunded", `got ${payRow.rows[0]?.status}`);

  // --- 4. Idempotency: duplicate delivery reserves stock only once ---
  console.log("\n[4] Idempotency (duplicate event processed once)");
  await busConnect();
  const before4 = await stock("GADGET");
  // Craft an order.created event and publish it TWICE with the SAME id, as a
  // broker redelivery would. The inventory consumer must dedupe the second.
  const evt = makeEvent("order.created", crypto.randomUUID(), {
    items: [{ sku: "GADGET", quantity: 5, unitPriceCents: 1000 }],
    customerEmail: "dupe@example.com",
    totalCents: 5000,
  });
  publishEvent(evt);
  publishEvent(evt); // duplicate delivery, identical id
  await new Promise((r) => setTimeout(r, 2500));
  check(
    "stock decremented exactly once (not twice)",
    (await stock("GADGET")) === before4 - 5,
    `got ${await stock("GADGET")}, expected ${before4 - 5}`
  );

  // --- 5. Step deadline: a hung payment service ---
  console.log(`\n[5] Step deadline (payment hangs; saga times out after ${STEP_TIMEOUT_MS}ms and compensates)`);
  const before5 = await stock("WIDGET");
  const o5 = await placeOrder({
    customerEmail: "hang@example.com",
    items: [{ sku: "WIDGET", quantity: 6, unitPriceCents: 1000 }],
    faults: { stall: "payment" },
  });
  check("order fails instead of hanging forever", (await waitForStatus(o5, STEP_TIMEOUT_MS + 15000)) === "failed");
  const d5 = await getOrder(o5);
  check("failed_step is payment", d5.order.failed_step === "payment", `got ${d5.order.failed_step}`);
  check("saga log records the timeout", d5.sagaLog.some((l) => l.event_name === "saga.timeout"));
  check("deadline cleared once terminal", d5.order.deadline_at === null);
  await sleep(1500);
  check("stock released", (await stock("WIDGET")) === before5, `got ${await stock("WIDGET")}, expected ${before5}`);
  const pay5 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o5]);
  check("payment tombstoned (a late charge will be refused)", pay5.rows[0]?.status === "cancelled", `got ${pay5.rows[0]?.status}`);

  // --- 6. Late answer after the deadline ---
  console.log("\n[6] Late answer (payment.completed arrives after the timeout)");
  publishEvent(makeEvent("payment.completed", o5, { paymentId: crypto.randomUUID(), amountCents: 6000 }));
  await sleep(2000);
  const d6 = await getOrder(o5);
  check("order stays failed", d6.order.status === "failed", `got ${d6.order.status}`);
  check("saga logs the late payment as ignored", d6.sagaLog.some((l) => l.note.startsWith("late payment ignored")));
  const ship6 = await shipping.query("SELECT status FROM shipments WHERE order_id=$1", [o5]);
  check("shipping refused to dispatch it", ship6.rows[0]?.status === "cancelled", `got ${ship6.rows[0]?.status}`);

  // --- 7. Customer cancels a paid order (shipping hung) ---
  console.log("\n[7] Customer cancel (order is paid, shipping has not answered)");
  const before7 = await stock("GADGET");
  const o7 = await placeOrder({
    customerEmail: "cancel@example.com",
    items: [{ sku: "GADGET", quantity: 2, unitPriceCents: 2500 }],
    faults: { stall: "shipping" },
  });
  await waitForStatus(o7, 10000, ["paid"]);
  const c7 = await cancel(o7);
  check("cancel accepted (202)", c7.status === 202, `got ${c7.status}`);
  check("cancel reports the state it interrupted", c7.body.previousStatus === "paid", `got ${c7.body.previousStatus}`);
  check("order is cancelled", (await getOrder(o7)).order.status === "cancelled");
  await sleep(1500);
  check("stock released", (await stock("GADGET")) === before7, `got ${await stock("GADGET")}, expected ${before7}`);
  const pay7 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o7]);
  check("payment refunded", pay7.rows[0]?.status === "refunded", `got ${pay7.rows[0]?.status}`);
  check("second cancel is a 409", (await cancel(o7)).status === 409);

  // --- 8. Cancel overtakes order.created (tombstone) ---
  console.log("\n[8] Cancel race (cancel lands before inventory handles the order)");
  const before8 = await stock("GIZMO");
  const o8 = await placeOrder({
    customerEmail: "race@example.com",
    items: [{ sku: "GIZMO", quantity: 3, unitPriceCents: 700 }],
    faults: { stall: "inventory" },
  });
  check("cancel accepted", (await cancel(o8)).status === 202);
  await sleep(1500);
  // Simulate the original order.created being redelivered late (new
  // delivery, new event id, no stall fault this time).
  publishEvent(makeEvent("order.created", o8, {
    items: [{ sku: "GIZMO", quantity: 3, unitPriceCents: 700 }],
    customerEmail: "race@example.com",
    totalCents: 2100,
  }));
  await sleep(2000);
  check("late reservation refused (stock untouched)", (await stock("GIZMO")) === before8, `got ${await stock("GIZMO")}, expected ${before8}`);
  check("order stays cancelled", (await getOrder(o8)).order.status === "cancelled");

  // --- 9. Cancel rules ---
  console.log("\n[9] Cancel rules");
  check("cancelling a completed order is a 409", (await cancel(o1)).status === 409);
  check("cancelling an unknown order is a 404", (await cancel(crypto.randomUUID())).status === 404);

  // --- 10. Input validation ---
  console.log("\n[10] Input validation at the edge");
  const beforeGizmo = await stock("GIZMO");
  const bad = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ customerEmail: "x@example.com", items: [{ sku: "GIZMO", quantity: -500, unitPriceCents: 100 }] }),
  });
  check("negative quantity rejected with 400", bad.status === 400, `got ${bad.status}`);
  check("error lists the bad field", JSON.stringify(await bad.json()).includes("quantity"));
  await sleep(500);
  check("stock not minted", (await stock("GIZMO")) === beforeGizmo);
  check("malformed order id is a 404, not a 500", (await fetch(`${ORDER_URL}/orders/not-a-uuid`)).status === 404);
  check("unknown status filter is a 400", (await fetch(`${ORDER_URL}/orders?status=bogus`)).status === 400);
  const failedList = await (await fetch(`${ORDER_URL}/orders?status=cancelled`)).json();
  check("status filter returns only matching orders", failedList.orders.length >= 2 && failedList.orders.every((o: any) => o.status === "cancelled"));

  // --- 11. Partial availability doesn't leak stock ---
  console.log("\n[11] Multi-line order with one unavailable line");
  const before11 = await stock("WIDGET");
  const o11 = await placeOrder({
    customerEmail: "partial@example.com",
    items: [
      { sku: "WIDGET", quantity: 7, unitPriceCents: 100 },
      { sku: "OUT", quantity: 1, unitPriceCents: 100 },
    ],
  });
  check("order fails at inventory", (await waitForStatus(o11)) === "failed");
  check("available lines were not decremented", (await stock("WIDGET")) === before11, `got ${await stock("WIDGET")}, expected ${before11}`);

  await inventory.end();
  await payment.end();
  await shipping.end();
  await closeBus();

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll saga + idempotency checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
