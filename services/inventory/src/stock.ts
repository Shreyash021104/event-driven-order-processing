import type pg from "pg";
import type { OrderLine } from "@shared/core";

/**
 * Stock reservation and its compensation, kept apart from the message
 * handling so the race between them can be tested against real Postgres
 * (services/inventory/test/stock.test.ts).
 *
 * The race: a customer cancels while order.created is still on its way, so
 * inventory.release and order.created are processed AT THE SAME TIME in two
 * transactions. The earlier version checked "is there a reservation row?"
 * with a plain SELECT, decremented stock, then wrote its row with
 * ON CONFLICT DO NOTHING. If the release's tombstone committed between the
 * SELECT and the INSERT, the INSERT silently did nothing: stock was taken,
 * no reservation recorded it, and nothing would ever give it back. The bench
 * (npm run bench, cancel scenario) found this: 1 unit leaked in 200 orders.
 *
 * The fix makes the reservation row the lock. Both sides INSERT first and
 * let the primary key decide who was first:
 *   - reserve claims the row BEFORE touching stock; if a tombstone is
 *     already there (or appears and commits while we wait on the key), the
 *     insert returns nothing and we refuse without touching stock.
 *   - release, finding no row, inserts a tombstone; if a reservation won the
 *     key while we waited, the insert returns nothing and we read the row
 *     again (now committed) and release it.
 */

export const STOCK_DDL = `
CREATE TABLE IF NOT EXISTS stock (
  sku TEXT PRIMARY KEY,
  available INTEGER NOT NULL
);
-- One row per successful reservation, so we can release exactly what was
-- reserved (compensation) and never release more than once. A row with
-- released = true and no lines is a tombstone: the saga gave up before
-- the reservation was made, so a late order.created must be refused.
CREATE TABLE IF NOT EXISTS reservations (
  order_id UUID PRIMARY KEY,
  lines JSONB NOT NULL,
  released BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export type ReserveResult = "reserved" | "insufficient" | "cancelled";

/** Reserve every line of an order, or none of them. Call inside a transaction. */
export async function reserve(client: pg.PoolClient, orderId: string, lines: OrderLine[]): Promise<ReserveResult> {
  // The savepoint matters: returning "insufficient" doesn't throw, so the
  // outer transaction still COMMITs (it must, to record the dedupe row and
  // the stock.failed event). Rolling back to it undoes the claimed row and
  // any decrements already made for earlier lines.
  await client.query("SAVEPOINT reserve_lines");
  const claimed = await client.query(
    "INSERT INTO reservations (order_id, lines) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING RETURNING order_id",
    [orderId, JSON.stringify(lines)]
  );
  if (claimed.rowCount === 0) {
    // A row already exists: the saga gave up on this order (timeout or
    // cancel) and its release got here first. Never hold stock for it.
    await client.query("RELEASE SAVEPOINT reserve_lines");
    return "cancelled";
  }
  for (const line of lines) {
    const res = await client.query("UPDATE stock SET available = available - $2 WHERE sku = $1 AND available >= $2", [
      line.sku,
      line.quantity,
    ]);
    if (res.rowCount === 0) {
      await client.query("ROLLBACK TO SAVEPOINT reserve_lines");
      await client.query("RELEASE SAVEPOINT reserve_lines");
      return "insufficient"; // insufficient stock (or unknown SKU)
    }
  }
  await client.query("RELEASE SAVEPOINT reserve_lines");
  return "reserved";
}

export type ReleaseResult = "released" | "already-released" | "tombstoned";

/** Compensation: put an order's reserved stock back exactly once. Call inside a transaction. */
export async function release(client: pg.PoolClient, orderId: string): Promise<ReleaseResult> {
  // Two passes at most: the second runs only if a concurrent reservation
  // committed while our tombstone insert was waiting on the same key.
  for (let pass = 0; pass < 2; pass++) {
    const { rows } = await client.query<{ lines: OrderLine[]; released: boolean }>(
      "SELECT lines, released FROM reservations WHERE order_id = $1 FOR UPDATE",
      [orderId]
    );
    const reservation = rows[0];
    if (reservation) {
      if (reservation.released) return "already-released";
      for (const line of reservation.lines) {
        await client.query("UPDATE stock SET available = available + $2 WHERE sku = $1", [line.sku, line.quantity]);
      }
      await client.query("UPDATE reservations SET released = true WHERE order_id = $1", [orderId]);
      return "released";
    }
    // Nothing reserved (yet). Leave a released tombstone so a late or
    // concurrent order.created is refused instead of leaking stock.
    const tomb = await client.query(
      "INSERT INTO reservations (order_id, lines, released) VALUES ($1, '[]', true) ON CONFLICT (order_id) DO NOTHING RETURNING order_id",
      [orderId]
    );
    if (tomb.rowCount) return "tombstoned";
  }
  throw new Error(`could not release or tombstone order ${orderId}`);
}
