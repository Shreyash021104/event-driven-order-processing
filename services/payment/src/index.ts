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
import { PAYMENTS_DDL, capture, refund } from "./ledger.js";

initTracing("payment-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "payment";

const DDL = `
${PAYMENTS_DDL}
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

// Mock "charge the card." Fails if either the global FAIL_PAYMENT flag is
// set OR this specific order requested a payment fault — so compensation can
// be demonstrated per-order without restarting the service.
function chargeSucceeds(faults?: { payment?: boolean }): boolean {
  return !env.failPayment && !faults?.payment;
}

async function handle(event: Event, delivery: Delivery): Promise<void> {
  await withEventSpan(`payment ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "stock.reserved") {
        // The amount rides on the event, so payment stays self-contained —
        // it never has to reach into another service's database.
        const { amountCents, faults } = event.payload as {
          amountCents: number;
          faults?: Faults;
        };
        if (faults?.crash === "payment" && !delivery.replayed) {
          // Demo/test fault: a bug. Fails every attempt, so the message is
          // retried and then parked in the dead-letter queue; a replay succeeds.
          throw new Error("simulated bug in the payment handler (fault injection)");
        }
        if (faults?.stall === "payment") {
          // Demo/test fault: a hung payment provider. Answer nothing.
          console.log(`[payment] stalling on order ${event.orderId} (fault injection)`);
          return;
        }
        if (!chargeSucceeds(faults)) {
          await enqueue(client, "payment.failed", event.orderId, { reason: "card declined" });
          return;
        }
        // capture() refuses when a refund tombstone is already there: the
        // saga gave up on this order and its refund overtook this charge.
        const charge = await capture(client, event.orderId, amountCents);
        if (charge.kind === "refused") {
          await enqueue(client, "payment.failed", event.orderId, { reason: "order cancelled" });
          return;
        }
        await enqueue(client, "payment.completed", event.orderId, {
          paymentId: charge.paymentId,
          amountCents,
          faults,
        });
      } else if (event.name === "payment.refund") {
        // Compensation: refund a captured payment exactly once, or leave a
        // tombstone so a late charge is refused (see ledger.ts).
        if ((await refund(client, event.orderId)) === "refunded") {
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
