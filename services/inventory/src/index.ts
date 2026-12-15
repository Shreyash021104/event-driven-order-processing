import {
  PROCESSED_EVENTS_DDL,
  OUTBOX_DDL,
  createPool,
  enqueue,
  initTracing,
  startOutboxRelay,
  subscribe,
  withEventSpan,
  withIdempotency,
  type Delivery,
  type Event,
  type Faults,
  type OrderLine,
} from "@shared/core";
import { STOCK_DDL, release, reserve } from "./stock.js";

initTracing("inventory-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "inventory";

const DDL = `
${STOCK_DDL}
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

async function seedStock(): Promise<void> {
  // Seed a few SKUs; SKU "OUT" is intentionally near-empty to demo failures.
  // "BURST" is for the dashboard's load burst, so bursts never use up the
  // demo SKUs (npm run bench seeds its own SKU per run instead).
  await pool.query(`
    INSERT INTO stock (sku, available) VALUES
      ('WIDGET', 1000), ('GADGET', 500), ('GIZMO', 50), ('OUT', 0), ('BURST', 1000000000)
    ON CONFLICT (sku) DO NOTHING
  `);
}

async function handle(event: Event, delivery: Delivery): Promise<void> {
  await withEventSpan(`inventory ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "order.created") {
        const { items, totalCents, faults } = event.payload as {
          items: OrderLine[];
          totalCents: number;
          faults?: Faults;
        };
        if (faults?.crash === "inventory" && !delivery.replayed) {
          // Demo/test fault: a bug. Fails every attempt, so the message is
          // retried and then parked in the dead-letter queue; a replay succeeds.
          throw new Error("simulated bug in the inventory handler (fault injection)");
        }
        if (faults?.stall === "inventory") {
          // Demo/test fault: behave like a hung service. Consume the event
          // and answer nothing; only the saga deadline can rescue the order.
          console.log(`[inventory] stalling on order ${event.orderId} (fault injection)`);
          return;
        }
        const outcome = await reserve(client, event.orderId, items);
        if (outcome === "reserved") {
          await enqueue(client, "stock.reserved", event.orderId, {
            reservationId: event.orderId,
            amountCents: totalCents,
            faults,
          });
        } else {
          await enqueue(client, "stock.failed", event.orderId, {
            reason: outcome === "cancelled" ? "order cancelled" : "insufficient stock",
          });
        }
      } else if (event.name === "inventory.release") {
        // Compensation: put the reserved quantities back exactly once, or
        // leave a tombstone if nothing is reserved yet (see stock.ts).
        await release(client, event.orderId);
      }
    });
  });
}

async function main() {
  await pool.query(DDL);
  await seedStock();
  startOutboxRelay(pool);
  await subscribe("inventory", ["order.created", "inventory.release"], handle);
  console.log("[inventory] listening");
}

main().catch((err) => {
  console.error("[inventory] fatal:", err);
  process.exit(1);
});
