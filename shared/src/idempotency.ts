import type pg from "pg";
import type { Event } from "./events.js";

/**
 * The single most-probed gotcha in event-driven systems: message brokers
 * guarantee *at-least-once* delivery, not exactly-once. A consumer WILL
 * occasionally see the same event twice (redelivery after a crash between
 * doing the work and acking, a network blip, a retry, etc.). If "reserve
 * stock" or "charge card" runs twice for one event, you double-charge or
 * double-decrement — silently corrupting state.
 *
 * The fix is idempotent consumers: record every processed event id in a
 * table, and make "check if already processed" and "do the work" happen in
 * the SAME database transaction. Because the dedupe row and the business
 * effect commit together atomically, a redelivery either sees the row
 * (skip) or doesn't (do it once) — there's no window where the work
 * happened but the dedupe record didn't.
 *
 * Each service owns its own processed_events table (this migration lives in
 * every service), so "have I seen this?" is answered against that service's
 * own database, not a shared one.
 */
export async function withIdempotency(
  pool: pg.Pool,
  consumerName: string,
  event: Event,
  work: (client: pg.PoolClient) => Promise<void>
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // INSERT ... ON CONFLICT DO NOTHING is the atomic dedupe: if this
    // (consumer, event) pair was already recorded, rowCount is 0 and we
    // skip the work entirely.
    const res = await client.query(
      `INSERT INTO processed_events (consumer, event_id, event_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (consumer, event_id) DO NOTHING`,
      [consumerName, event.id, event.name]
    );
    if (res.rowCount === 0) {
      await client.query("ROLLBACK");
      return; // already processed — this is a duplicate delivery, ignore it
    }
    await work(client); // business effect commits atomically with the dedupe row
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const PROCESSED_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS processed_events (
  consumer TEXT NOT NULL,
  event_id UUID NOT NULL,
  event_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
`;
