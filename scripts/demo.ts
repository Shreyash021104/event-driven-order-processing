// A narrated walkthrough: places one order of each outcome (success, payment
// failure, shipping failure) against the running system and prints each
// order's saga journey, so you can watch the compensation logic in action.
//
// Usage: npm run demo   (services must be running: npm run dev)

import { authFetch as fetch } from "./_auth.js";

const ORDER_URL = process.env.ORDER_URL ?? "http://localhost:4000";

const TERMINAL = ["completed", "failed", "cancelled"];

async function printJourney(id: string, status: string): Promise<void> {
  const detail = await (await fetch(`${ORDER_URL}/orders/${id}`)).json();
  console.log(`  order ${id} → ${status.toUpperCase()}`);
  for (const step of detail.sagaLog) {
    console.log(`    • ${step.event_name.padEnd(22)} ${step.note}`);
  }
}

async function placeOrder(
  label: string,
  body: unknown,
  opts: { cancelWhen?: string; timeoutMs?: number } = {}
): Promise<void> {
  console.log(`\n────────────────────────────────────────────────────────`);
  console.log(`▶ ${label}`);
  const res = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const { id } = await res.json();

  let status = "pending";
  let cancelled = false;
  const deadline = Date.now() + (opts.timeoutMs ?? 20000);
  while (Date.now() < deadline) {
    const detail = await (await fetch(`${ORDER_URL}/orders/${id}`)).json();
    status = detail.order.status;
    if (opts.cancelWhen === status && !cancelled) {
      cancelled = true;
      console.log(`  order reached "${status}", customer cancels it`);
      await fetch(`${ORDER_URL}/orders/${id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "changed my mind" }),
      });
      continue;
    }
    if (TERMINAL.includes(status)) {
      await new Promise((r) => setTimeout(r, 300)); // let the last log lines land
      await printJourney(id, status);
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log(`  order ${id} did not reach a terminal state`);
}

async function main() {
  await placeOrder("Successful order (WIDGET x2)", {
    customerEmail: "success@example.com",
    items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1500 }],
  });

  await placeOrder("Payment fails → stock released", {
    customerEmail: "payfail@example.com",
    items: [{ sku: "GADGET", quantity: 3, unitPriceCents: 2000 }],
    faults: { payment: true },
  });

  await placeOrder("Shipping fails → payment refunded AND stock released", {
    customerEmail: "shipfail@example.com",
    items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1500 }],
    faults: { shipping: true },
  });

  await placeOrder("Out-of-stock SKU → fails immediately, nothing to compensate", {
    customerEmail: "oos@example.com",
    items: [{ sku: "OUT", quantity: 1, unitPriceCents: 999 }],
  });

  await placeOrder(
    "Customer cancels after payment (shipping is slow) → refund AND stock released",
    {
      customerEmail: "cancel@example.com",
      items: [{ sku: "GADGET", quantity: 1, unitPriceCents: 2000 }],
      faults: { stall: "shipping" },
    },
    { cancelWhen: "paid" }
  );

  const timeoutMs = Number(process.env.SAGA_STEP_TIMEOUT_MS ?? 30000);
  await placeOrder(
    `Payment service hangs → saga deadline (${timeoutMs / 1000}s) fails the order and compensates`,
    {
      customerEmail: "hang@example.com",
      items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1500 }],
      faults: { stall: "payment" },
    },
    { timeoutMs: timeoutMs + 10000 }
  );

  console.log("\n────────────────────────────────────────────────────────");
  console.log("Demo complete. Each order's full saga journey is above.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
