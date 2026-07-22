// Integration test for the whole event-driven system. Assumes the five
// services are running (npm run dev) and RabbitMQ + the per-service
// databases are up. Exercises, against ONE running system:
//   1. Happy path        — order reaches 'completed'
//   2. Payment failure    — compensation releases reserved stock
//   3. Shipping failure   — compensation refunds payment AND releases stock
//   4. Idempotency        — a duplicated order.created reserves stock ONCE
//
// Usage: npm run test:saga

import { connect as pgConnect } from "./_pg.js";
import { connect as busConnect, publishEvent, makeEvent, closeBus } from "@shared/core";

const ORDER_URL = process.env.ORDER_URL ?? "http://localhost:4000";

async function placeOrder(body: unknown): Promise<string> {
  const res = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`create order failed: ${res.status}`);
  return (await res.json()).id;
}

async function waitForStatus(orderId: string, timeoutMs = 20000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${ORDER_URL}/orders/${orderId}`);
    if (res.ok) {
      const status = (await res.json()).order.status as string;
      if (status === "completed" || status === "failed") return status;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`order ${orderId} never reached a terminal state`);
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

  await inventory.end();
  await payment.end();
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
