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
export async function enqueue<K extends EventName>(
  client: pg.PoolClient,
  name: K,
  orderId: string,
  payload: EventPayloads[K]
): Promise<void> {
  const event = makeEvent(name, orderId, payload);
  await client.query("INSERT INTO outbox (event) VALUES ($1)", [JSON.stringify(event)]);
}

// Poll the outbox and publish unsent events. Run one of these per service.
export function startOutboxRelay(pool: pg.Pool, intervalMs = 250): () => void {
  let stopped = false;

  async function tick(): Promise<void> {
    if (stopped) return;
    // FOR UPDATE SKIP LOCKED only excludes other transactions from the
    // locked rows for as long as ITS OWN transaction is open. pool.query()
    // runs each statement as its own implicit transaction, so the earlier
    // version's SELECT released its lock the instant the SELECT returned --
    // before this tick had published anything, let alone marked rows sent.
    // A second replica's tick, running concurrently, saw those "locked" rows
    // as free and selected the very same batch. With N service replicas
    // every outbox event was published N times.
    //
    // Checking out one client and holding BEGIN...COMMIT around the whole
    // select-publish-update sequence keeps the lock held for as long as the
    // comment always claimed it was: until this tick finishes with these
    // rows, one way or another.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ id: string; event: Event }>(
        `SELECT id, event FROM outbox
         WHERE sent_at IS NULL
         ORDER BY id
         FOR UPDATE SKIP LOCKED
         LIMIT 50`
      );
      if (rows.length > 0) {
        await connect();
        for (const row of rows) {
          publishEvent(row.event);
        }
        await client.query(
          "UPDATE outbox SET sent_at = now() WHERE id = ANY($1)",
          [rows.map((r) => r.id)]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[outbox relay] error:", err);
    } finally {
      client.release();
      if (!stopped) setTimeout(tick, intervalMs);
    }
  }

  void tick();
  return () => {
    stopped = true;
  };
}
