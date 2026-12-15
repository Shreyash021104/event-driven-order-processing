import type pg from "pg";
import { randomUUID } from "node:crypto";

/**
 * Dispatching and recalling shipments, kept apart from message handling so
 * the race between them can be tested against real Postgres
 * (test/shipments.test.ts).
 *
 * The race (found by `npm run bench`): a customer cancels while the
 * shipment is being created, so payment.completed (dispatch) and
 * shipping.cancel are handled at the same time. The earlier cancel ran
 * `UPDATE ... WHERE status = 'dispatched'`, which cannot see an
 * uncommitted dispatch, then inserted a tombstone with ON CONFLICT DO
 * NOTHING that waited for the dispatch to commit and then did nothing: the
 * parcel shipped for a cancelled order. Both sides now insert first and let
 * the primary key decide; the loser re-reads the committed row.
 */

export const SHIPMENTS_DDL = `
CREATE TABLE IF NOT EXISTS shipments (
  order_id UUID PRIMARY KEY,
  shipment_id UUID NOT NULL,
  tracking_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- dispatched | recalled (cancelled after dispatch) | cancelled (tombstone:
-- the saga gave up before shipping ran, so a late request must not ship).
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'dispatched';
`;

export type DispatchResult = { kind: "dispatched"; shipmentId: string; trackingNumber: string } | { kind: "refused" };

/** Create the shipment, unless the saga already gave up on the order. Call inside a transaction. */
export async function dispatch(client: pg.PoolClient, orderId: string): Promise<DispatchResult> {
  const shipmentId = randomUUID();
  const trackingNumber = `TRK-${shipmentId.slice(0, 8).toUpperCase()}`;
  const res = await client.query(
    `INSERT INTO shipments (order_id, shipment_id, tracking_number, status)
     VALUES ($1, $2, $3, 'dispatched') ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
    [orderId, shipmentId, trackingNumber]
  );
  return res.rowCount ? { kind: "dispatched", shipmentId, trackingNumber } : { kind: "refused" };
}

export type RecallResult = "recalled" | "tombstoned" | "nothing-to-do";

/** Compensation: recall a dispatched shipment, or tombstone the order. Call inside a transaction. */
export async function recall(client: pg.PoolClient, orderId: string): Promise<RecallResult> {
  for (let pass = 0; pass < 2; pass++) {
    const recalled = await client.query(
      "UPDATE shipments SET status = 'recalled' WHERE order_id = $1 AND status = 'dispatched'",
      [orderId]
    );
    if (recalled.rowCount) return "recalled";
    const tomb = await client.query(
      `INSERT INTO shipments (order_id, shipment_id, tracking_number, status)
       VALUES ($1, $2, '', 'cancelled') ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
      [orderId, randomUUID()]
    );
    if (tomb.rowCount) return "tombstoned";
  }
  return "nothing-to-do"; // already recalled or tombstoned
}
