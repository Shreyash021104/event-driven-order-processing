import type pg from "pg";
import { randomUUID } from "node:crypto";

/**
 * Charging and refunding, kept apart from message handling so the race
 * between them can be tested against real Postgres (test/ledger.test.ts).
 *
 * The race (found by `npm run bench`): a customer cancels while the charge
 * is being made, so stock.reserved (charge) and payment.refund are handled
 * at the same time. The earlier refund ran `UPDATE ... WHERE status =
 * 'captured'`, which cannot see an uncommitted charge, then inserted a
 * tombstone with ON CONFLICT DO NOTHING. That insert waited for the charge
 * to commit and then did nothing: the customer stayed charged for a
 * cancelled order. Both sides now insert first and let the primary key
 * decide; the loser re-reads the committed row and acts on it.
 */

export const PAYMENTS_DDL = `
CREATE TABLE IF NOT EXISTS payments (
  order_id UUID PRIMARY KEY,
  payment_id UUID NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,        -- captured | refunded | cancelled (tombstone)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export type ChargeResult = { kind: "captured"; paymentId: string } | { kind: "refused" };

/** Record a captured charge, unless the saga already gave up on the order. Call inside a transaction. */
export async function capture(client: pg.PoolClient, orderId: string, amountCents: number): Promise<ChargeResult> {
  const paymentId = randomUUID();
  const res = await client.query(
    `INSERT INTO payments (order_id, payment_id, amount_cents, status)
     VALUES ($1, $2, $3, 'captured') ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
    [orderId, paymentId, amountCents]
  );
  // A row already there is a tombstone (or a refund): the refund overtook
  // this charge, so never take the money.
  return res.rowCount ? { kind: "captured", paymentId } : { kind: "refused" };
}

export type RefundResult = "refunded" | "tombstoned" | "nothing-to-do";

/** Compensation: refund a captured charge exactly once, or tombstone the order. Call inside a transaction. */
export async function refund(client: pg.PoolClient, orderId: string): Promise<RefundResult> {
  // Second pass only when a concurrent charge committed while our tombstone
  // insert waited on its key: the UPDATE then sees and refunds it.
  for (let pass = 0; pass < 2; pass++) {
    const refunded = await client.query(
      "UPDATE payments SET status = 'refunded' WHERE order_id = $1 AND status = 'captured'",
      [orderId]
    );
    if (refunded.rowCount) return "refunded";
    const tomb = await client.query(
      `INSERT INTO payments (order_id, payment_id, amount_cents, status)
       VALUES ($1, $2, 0, 'cancelled') ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
      [orderId, randomUUID()]
    );
    if (tomb.rowCount) return "tombstoned";
  }
  return "nothing-to-do"; // already refunded or tombstoned
}
