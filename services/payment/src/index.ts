import {
  PROCESSED_EVENTS_DDL,
  OUTBOX_DDL,
  createPool,
  enqueue,
  env,
  initTracing,
  startOutboxRelay,
  subscribe,
  withEventSpan,
  withIdempotency,
  type Event,
} from "@shared/core";
import { randomUUID } from "node:crypto";

initTracing("payment-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "payment";

const DDL = `
CREATE TABLE IF NOT EXISTS payments (
  order_id UUID PRIMARY KEY,
  payment_id UUID NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,        -- captured | refunded
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

// Mock "charge the card." Fails if either the global FAIL_PAYMENT flag is
// set OR this specific order requested a payment fault — so compensation can
// be demonstrated per-order without restarting the service.
function chargeSucceeds(faults?: { payment?: boolean }): boolean {
  return !env.failPayment && !faults?.payment;
}

async function handle(event: Event): Promise<void> {
  await withEventSpan(`payment ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "stock.reserved") {
        // The amount rides on the event, so payment stays self-contained —
        // it never has to reach into another service's database.
        const { amountCents, faults } = event.payload as {
          amountCents: number;
          faults?: { payment?: boolean; shipping?: boolean };
        };
        const paymentId = randomUUID();
        if (chargeSucceeds(faults)) {
          await client.query(
            `INSERT INTO payments (order_id, payment_id, amount_cents, status)
             VALUES ($1, $2, $3, 'captured')
             ON CONFLICT (order_id) DO NOTHING`,
            [event.orderId, paymentId, amountCents]
          );
          await enqueue(client, "payment.completed", event.orderId, {
            paymentId,
            amountCents,
            faults,
          });
        } else {
          await enqueue(client, "payment.failed", event.orderId, {
            reason: "card declined",
          });
        }
      } else if (event.name === "payment.refund") {
        // Compensation: refund a captured payment, exactly once.
        const res = await client.query(
          "UPDATE payments SET status = 'refunded' WHERE order_id = $1 AND status = 'captured'",
          [event.orderId]
        );
        if (res.rowCount) {
          console.log(`[payment] refunded order ${event.orderId}`);
        }
      }
    });
  });
}

async function main() {
  await pool.query(DDL);
  startOutboxRelay(pool);
  await subscribe("payment", ["stock.reserved", "payment.refund"], handle);
  console.log(`[payment] listening (failPayment=${env.failPayment})`);
}

main().catch((err) => {
  console.error("[payment] fatal:", err);
  process.exit(1);
});
