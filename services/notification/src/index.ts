import {
  PROCESSED_EVENTS_DDL,
  createPool,
  initTracing,
  subscribe,
  withEventSpan,
  withIdempotency,
  type Event,
} from "@shared/core";

initTracing("notification-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "notification";

// Notification has no business state of its own — but it still needs the
// dedup table, because "the customer got two 'order shipped!' emails" is the
// textbook symptom of a non-idempotent consumer under at-least-once
// delivery. Idempotency isn't only for services that write business data.
const DDL = PROCESSED_EVENTS_DDL;

async function handle(event: Event): Promise<void> {
  await withEventSpan(`notification ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async () => {
      if (event.name === "order.completed") {
        console.log(`📧 [notification] Order ${event.orderId}: "Your order has shipped!"`);
      } else if (event.name === "order.failed") {
        const { reason, failedStep } = event.payload as { reason: string; failedStep: string };
        console.log(
          `📧 [notification] Order ${event.orderId}: "We couldn't complete your order (${failedStep}: ${reason})."`
        );
      } else if (event.name === "order.cancelled") {
        const { reason } = event.payload as { reason: string };
        console.log(
          `📧 [notification] Order ${event.orderId}: "Your order was cancelled (${reason}). Any charge has been refunded."`
        );
      }
    });
  });
}

async function main() {
  await pool.query(DDL);
  await subscribe("notification", ["order.completed", "order.failed", "order.cancelled"], handle);
  console.log("[notification] listening");
}

main().catch((err) => {
  console.error("[notification] fatal:", err);
  process.exit(1);
});
