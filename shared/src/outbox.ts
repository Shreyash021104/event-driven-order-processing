import type pg from "pg";
import { makeEvent, publishEvent, connect } from "./bus.js";
import type { Event, EventName, EventPayloads } from "./events.js";

/**
 * Transactional outbox — the fix for the dual-write problem.
 *
 * A consumer often needs to BOTH change its database AND publish new events
 * as a result. Doing those as two separate operations (write DB, then
 * publish to RabbitMQ) is not atomic: a crash in between leaves them out of
 * sync — the state changed but the event was never sent (order stuck
 * forever), or the event was sent but the state didn't change.
 *
 * The outbox makes them atomic: inside the same DB transaction as the state
 * change, we INSERT the event-to-publish into an `outbox` table. Because
 * they commit together, either both happen or neither does. A separate relay
 * loop then reads unsent outbox rows and publishes them to RabbitMQ, marking
 * them sent. If the relay crashes after publishing but before marking sent,
 * it republishes on restart — but the event keeps its original id, so the
 * idempotent consumer dedupes the duplicate. At-least-once publish + at-
 * least-once delivery + idempotent consumers = exactly-once *effect*.
 */

export const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox (
  id BIGSERIAL PRIMARY KEY,
  event JSONB NOT NULL,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_unsent ON outbox (id) WHERE sent_at IS NULL;
`;

// Enqueue an event for publication as part of the caller's transaction.
// Returns the envelope (with its id) so the caller can also record it locally.
export async function enqueue<K extends EventName>(
  client: Pick<pg.PoolClient, "query">,
  name: K,
  orderId: string,
  payload: EventPayloads[K]
): Promise<Event<K>> {
  const event = makeEvent(name, orderId, payload);
  await client.query("INSERT INTO outbox (event) VALUES ($1)", [JSON.stringify(event)]);
  return event;
}

// Poll the outbox and publish unsent events. Run one of these per service.
export function startOutboxRelay(pool: pg.Pool, intervalMs = 250): () => void {
  let stopped = false;

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await connect();
      // SKIP LOCKED so multiple relay instances (or a restarted one) don't
      // grab the same rows; sent rows are marked, not deleted, for auditing.
      const { rows } = await pool.query<{ id: string; event: Event }>(
        `SELECT id, event FROM outbox
         WHERE sent_at IS NULL
         ORDER BY id
         FOR UPDATE SKIP LOCKED
         LIMIT 50`
      );
      for (const row of rows) {
        publishEvent(row.event);
        await pool.query("UPDATE outbox SET sent_at = now() WHERE id = $1", [row.id]);
      }
    } catch (err) {
      console.error("[outbox relay] error:", err);
    } finally {
      if (!stopped) setTimeout(tick, intervalMs);
    }
  }

  void tick();
  return () => {
    stopped = true;
  };
}
