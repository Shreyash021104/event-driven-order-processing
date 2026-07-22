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
  type Event,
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

async function reserve(client: pg.PoolClient, orderId: string, lines: OrderLine[]): Promise<boolean> {
  // Atomically decrement each SKU only if enough is available. If any line
  // can't be satisfied, the whole reservation fails (and the transaction
  // rolls back, so partial decrements never persist).
  for (const line of lines) {
    const res = await client.query(
      `UPDATE stock SET available = available - $2
       WHERE sku = $1 AND available >= $2`,
      [line.sku, line.quantity]
    );
    if (res.rowCount === 0) return false; // insufficient stock (or unknown SKU)
  }
  await client.query(
    "INSERT INTO reservations (order_id, lines) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING",
    [orderId, JSON.stringify(lines)]
  );
  return true;
}

async function handle(event: Event): Promise<void> {
  await withEventSpan(`inventory ${event.name}`, event, async () => {
    await withIdempotency(pool, CONSUMER, event, async (client) => {
      if (event.name === "order.created") {
        const { items, totalCents, faults } = event.payload as {
          items: OrderLine[];
          totalCents: number;
          faults?: { payment?: boolean; shipping?: boolean };
        };
        const ok = await reserve(client, event.orderId, items);
        if (ok) {
          await enqueue(client, "stock.reserved", event.orderId, {
            reservationId: event.orderId,
            amountCents: totalCents,
            faults,
          });
        } else {
          await enqueue(client, "stock.failed", event.orderId, { reason: "insufficient stock" });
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
