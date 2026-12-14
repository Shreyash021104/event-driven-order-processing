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
  type Delivery,
  type Event,
  type Faults,
} from "@shared/core";
import { randomUUID } from "node:crypto";

initTracing("shipping-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "shipping";

const DDL = `
CREATE TABLE IF NOT EXISTS shipments (
  order_id UUID PRIMARY KEY,
  shipment_id UUID NOT NULL,
  tracking_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- dispatched | recalled (cancelled after dispatch) | cancelled (tombstone:
-- the saga gave up before shipping ran, so a late request must not ship).
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'dispatched';
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

async function handle(event: Event, delivery: Delivery): Promise<void> {
  await withEventSpan(`shipping ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "shipping.cancel") {
        // Compensation for a timed-out or cancelled order. Recall the
        // shipment if one went out; otherwise leave a tombstone.
        const recalled = await client.query(
          "UPDATE shipments SET status = 'recalled' WHERE order_id = $1 AND status = 'dispatched'",
          [event.orderId]
        );
        if (!recalled.rowCount) {
          await client.query(
            `INSERT INTO shipments (order_id, shipment_id, tracking_number, status)
             VALUES ($1, $2, '', 'cancelled') ON CONFLICT (order_id) DO NOTHING`,
            [event.orderId, randomUUID()]
          );
        }
        return;
      }
      if (event.name !== "payment.completed") return;
      const { faults } = event.payload as { faults?: Faults };

      if (faults?.crash === "shipping" && !delivery.replayed) {
        // Demo/test fault: a bug. Fails every attempt, so the message is
        // retried and then parked in the dead-letter queue; a replay succeeds.
        throw new Error("simulated bug in the shipping handler (fault injection)");
      }
      if (faults?.stall === "shipping") {
        // Demo/test fault: a carrier API that never answers.
        console.log(`[shipping] stalling on order ${event.orderId} (fault injection)`);
        return;
      }
      const prior = await client.query<{ status: string }>(
        "SELECT status FROM shipments WHERE order_id = $1",
        [event.orderId]
      );
      if (prior.rows[0]?.status === "cancelled") {
        await enqueue(client, "shipping.failed", event.orderId, { reason: "order cancelled" });
        return;
      }

      // Fails if the global FAIL_SHIPPING flag is set OR this order requested
      // a shipping fault. A shipping failure is the most interesting path:
      // it triggers the FULL compensation chain (refund payment + release
      // stock), since both prior steps had already succeeded.
      if (env.failShipping || faults?.shipping) {
        await enqueue(client, "shipping.failed", event.orderId, {
          reason: "no carrier capacity",
        });
        return;
      }

      const shipmentId = randomUUID();
      const trackingNumber = `TRK-${shipmentId.slice(0, 8).toUpperCase()}`;
      await client.query(
        `INSERT INTO shipments (order_id, shipment_id, tracking_number)
         VALUES ($1, $2, $3) ON CONFLICT (order_id) DO NOTHING`,
        [event.orderId, shipmentId, trackingNumber]
      );
      await enqueue(client, "shipping.dispatched", event.orderId, { shipmentId, trackingNumber });
    });
  });
}

async function main() {
  await pool.query(DDL);
  startOutboxRelay(pool);
  await subscribe("shipping", ["payment.completed", "shipping.cancel"], handle);
  console.log(`[shipping] listening (failShipping=${env.failShipping})`);
}

main().catch((err) => {
  console.error("[shipping] fatal:", err);
  process.exit(1);
});
