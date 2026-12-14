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
import type pg from "pg";

initTracing("inventory-service");
const pool = createPool(process.env.DATABASE_URL);
const CONSUMER = "inventory";

const DDL = `
CREATE TABLE IF NOT EXISTS stock (
  sku TEXT PRIMARY KEY,
  available INTEGER NOT NULL
);
-- One row per successful reservation, so we can release exactly what was
-- reserved (compensation) and never release more than once.
CREATE TABLE IF NOT EXISTS reservations (
  order_id UUID PRIMARY KEY,
  lines JSONB NOT NULL,
  released BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;

async function seedStock(): Promise<void> {
  // Seed a few SKUs; SKU "OUT" is intentionally near-empty to demo failures.
  await pool.query(`
    INSERT INTO stock (sku, available) VALUES
      ('WIDGET', 1000), ('GADGET', 500), ('GIZMO', 50), ('OUT', 0)
    ON CONFLICT (sku) DO NOTHING
  `);
}

type ReserveResult = "reserved" | "insufficient" | "cancelled";

async function reserve(client: pg.PoolClient, orderId: string, lines: OrderLine[]): Promise<ReserveResult> {
  // A row may already exist for this order only as a tombstone: the saga
  // gave up (timeout or customer cancel) and its release arrived BEFORE this
  // order.created did. Reserving now would hold stock for a dead order.
  const existing = await client.query("SELECT 1 FROM reservations WHERE order_id = $1", [orderId]);
  if (existing.rowCount) return "cancelled";
  // Atomically decrement each SKU only if enough is available. If any line
  // can't be satisfied, the whole reservation fails. The savepoint matters:
  // returning "insufficient" doesn't throw, so the outer transaction still
  // COMMITs (it must, to record the dedupe row and the stock.failed event).
  // Without rolling back to the savepoint, the earlier lines' decrements
  // committed too and leaked stock on every partially-available order.
  await client.query("SAVEPOINT reserve_lines");
  for (const line of lines) {
    const res = await client.query(
      `UPDATE stock SET available = available - $2
       WHERE sku = $1 AND available >= $2`,
      [line.sku, line.quantity]
    );
    if (res.rowCount === 0) {
      await client.query("ROLLBACK TO SAVEPOINT reserve_lines");
      return "insufficient"; // insufficient stock (or unknown SKU)
    }
  }
  await client.query("RELEASE SAVEPOINT reserve_lines");
  await client.query(
    "INSERT INTO reservations (order_id, lines) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING",
    [orderId, JSON.stringify(lines)]
  );
  return "reserved";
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
        // Compensation: put the reserved quantities back, exactly once.
        const { rows } = await client.query<{ lines: OrderLine[]; released: boolean }>(
          "SELECT lines, released FROM reservations WHERE order_id = $1 FOR UPDATE",
          [event.orderId]
        );
        const reservation = rows[0];
        if (reservation && !reservation.released) {
          for (const line of reservation.lines) {
            await client.query("UPDATE stock SET available = available + $2 WHERE sku = $1", [
              line.sku,
              line.quantity,
            ]);
          }
          await client.query("UPDATE reservations SET released = true WHERE order_id = $1", [
            event.orderId,
          ]);
        } else if (!reservation) {
          // Nothing reserved (yet). Record a released tombstone so that if
          // the order.created is still on its way (a slow or retried
          // delivery), reserve() refuses it instead of leaking stock.
          await client.query(
            "INSERT INTO reservations (order_id, lines, released) VALUES ($1, '[]', true) ON CONFLICT (order_id) DO NOTHING",
            [event.orderId]
          );
        }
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
