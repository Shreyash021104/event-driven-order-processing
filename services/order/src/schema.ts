import { PROCESSED_EVENTS_DDL, OUTBOX_DDL } from "@shared/core";

export const ORDER_DDL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_email TEXT NOT NULL,
  items JSONB NOT NULL,
  total_cents INTEGER NOT NULL,
  -- Saga state: the order walks through these as events arrive.
  --   pending -> stock_reserved -> paid -> completed
  --   any step can go -> failed (with compensations run)
  --   any non-terminal state can go -> cancelled (customer cancelled)
  status TEXT NOT NULL DEFAULT 'pending',
  failed_step TEXT,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- An append-only log of every saga transition for one order, so the whole
-- lifecycle is inspectable (and drives the dashboard timeline).
CREATE TABLE IF NOT EXISTS saga_log (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL,
  note TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_saga_log_order ON saga_log(order_id, at);

-- Saga step deadline (added after v1; ALTER keeps existing databases working).
-- Set when the order is placed and pushed forward every time a step answers.
-- The watchdog fails + compensates any non-terminal order whose deadline has
-- passed, so a hung participant can no longer leave an order pending forever.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS deadline_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_orders_open_deadline ON orders (deadline_at)
  WHERE status IN ('pending', 'stock_reserved', 'paid');

${PROCESSED_EVENTS_DDL}
${OUTBOX_DDL}
`;
