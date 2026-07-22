// A narrated walkthrough: places one order of each outcome (success, payment
// failure, shipping failure) against the running system and prints each
// order's saga journey, so you can watch the compensation logic in action.
//
// Usage: npm run demo   (services must be running: npm run dev)

const ORDER_URL = process.env.ORDER_URL ?? "http://localhost:4000";

async function placeOrder(label: string, body: unknown): Promise<void> {
  console.log(`\n────────────────────────────────────────────────────────`);
  console.log(`▶ ${label}`);
  const res = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const { id } = await res.json();

  let terminal = "pending";
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const detail = await (await fetch(`${ORDER_URL}/orders/${id}`)).json();
    terminal = detail.order.status;
    if (terminal === "completed" || terminal === "failed") {
      console.log(`  order ${id} → ${terminal.toUpperCase()}`);
      for (const step of detail.sagaLog) {
        console.log(`    • ${step.event_name.padEnd(22)} ${step.note}`);
      }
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

  console.log("\n────────────────────────────────────────────────────────");
  console.log("Demo complete. Each order's full saga journey is above.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
