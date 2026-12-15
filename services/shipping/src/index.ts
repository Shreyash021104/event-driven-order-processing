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
import { SHIPMENTS_DDL, dispatch, recall } from "./shipments.js";

initTracing("shipping-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "shipping";

const DDL = `
${SHIPMENTS_DDL}
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

async function handle(event: Event, delivery: Delivery): Promise<void> {
  await withEventSpan(`shipping ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "shipping.cancel") {
        // Compensation for a timed-out or cancelled order. Recall the
        // shipment if one went out; otherwise leave a tombstone (shipments.ts).
        await recall(client, event.orderId);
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

      // dispatch() refuses when a cancel tombstone is already there: the saga
      // gave up on this order before shipping ran, so it must not ship.
      const shipment = await dispatch(client, event.orderId);
      if (shipment.kind === "refused") {
        await enqueue(client, "shipping.failed", event.orderId, { reason: "order cancelled" });
        return;
      }
      await enqueue(client, "shipping.dispatched", event.orderId, {
        shipmentId: shipment.shipmentId,
        trackingNumber: shipment.trackingNumber,
      });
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
