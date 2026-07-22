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
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

async function handle(event: Event): Promise<void> {
  await withEventSpan(`shipping ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name !== "payment.completed") return;
      const { faults } = event.payload as { faults?: { shipping?: boolean } };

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
  await subscribe("shipping", ["payment.completed"], handle);
  console.log(`[shipping] listening (failShipping=${env.failShipping})`);
}

main().catch((err) => {
  console.error("[shipping] fatal:", err);
  process.exit(1);
});
