import type pg from "pg";
import { env } from "@shared/core";
import { abortSaga } from "./saga.js";

/**
 * The saga deadline watchdog.
 *
 * A failed step reports itself (payment.failed, shipping.failed...). A HUNG
 * step reports nothing: the service crashed mid-handler, its message landed
 * in a dead-letter queue, or it is simply wedged. Without a deadline the
 * order sits in `pending` / `paid` forever with stock and money held.
 *
 * Every non-terminal order carries `deadline_at`. This loop finds orders past
 * it and aborts them (fail + compensate). It locks rows with FOR UPDATE SKIP
 * LOCKED inside one transaction, so several order-service replicas can run
 * the watchdog at once without double-aborting an order, and a saga handler
 * that is updating the same order right now simply wins the row first.
 */
export async function expireOverdueOrders(pool: pg.Pool, batchSize = 50): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM orders
       WHERE status IN ('pending', 'stock_reserved', 'paid')
         -- orders placed before deadlines existed: fall back to last update
         AND COALESCE(deadline_at, updated_at + ($1::int * interval '1 millisecond')) < now()
       ORDER BY deadline_at NULLS FIRST
       FOR UPDATE SKIP LOCKED
       LIMIT $2`,
      [env.sagaStepTimeoutMs, batchSize]
    );
    for (const row of rows) {
      await abortSaga(client, row.id, row.status, { kind: "timeout" });
    }
    await client.query("COMMIT");
    return rows.map((r) => r.id);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function startDeadlineWatchdog(pool: pg.Pool, intervalMs = env.sagaWatchdogIntervalMs): () => void {
  let stopped = false;
  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      const expired = await expireOverdueOrders(pool);
      for (const id of expired) console.log(`[order] saga deadline passed, compensating order ${id}`);
    } catch (err) {
      console.error("[order] deadline watchdog error:", err);
    } finally {
      if (!stopped) setTimeout(tick, intervalMs);
    }
  }
  void tick();
  return () => {
    stopped = true;
  };
}
