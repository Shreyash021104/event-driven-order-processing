import type pg from "pg";

export interface SagaStats {
  windowHours: number;
  orders: number;
  byStatus: Record<string, number>;
  inFlight: number;
  completion: { count: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
  /** How long each forward step took: from the event that starts it to the one that ends it. */
  steps: Record<StepName, StepLatency>;
  failuresByStep: Record<string, number>;
  compensationsTriggered: number;
  timeouts: number;
  lateAnswersIgnored: number;
}

export type StepName = "inventory" | "payment" | "shipping";
export interface StepLatency {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
}
const STEP_NAMES: StepName[] = ["inventory", "payment", "shipping"];

const STATUSES = ["pending", "stock_reserved", "paid", "completed", "failed", "cancelled"];

/** Parse `?hours=`; 24 by default, 1..720 (30 days). null when invalid. */
export function parseWindowHours(raw: unknown): number | null {
  if (raw === undefined || raw === "") return 24;
  if (typeof raw !== "string" || !/^\d{1,3}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 720 ? n : null;
}

/**
 * Saga health for orders placed in the last `windowHours`: how many are in
 * each state, how long completed sagas took end to end (p50/p95/max, from
 * order placed to shipping confirmed), where failures happen, and how often
 * the saga had to compensate, and how long each step takes (inventory:
 * order.created to stock.reserved, payment: to payment.completed, shipping:
 * to shipping.dispatched), which shows WHERE the time goes. All computed in
 * Postgres in four queries.
 */
export async function sagaStats(pool: pg.Pool, windowHours: number): Promise<SagaStats> {
  const window = [windowHours];
  const [statusRes, completionRes, logRes, stepRes] = await Promise.all([
    pool.query<{ status: string; failed_step: string | null; n: string }>(
      `SELECT status, failed_step, count(*)::text AS n FROM orders
       WHERE created_at > now() - ($1::int * interval '1 hour')
       GROUP BY status, failed_step`,
      window
    ),
    pool.query<{ count: string; p50: number | null; p95: number | null; max: number | null }>(
      `SELECT count(*)::text AS count,
              percentile_cont(0.5)  WITHIN GROUP (ORDER BY ms) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
              max(ms) AS max
       FROM (SELECT EXTRACT(EPOCH FROM (updated_at - created_at)) * 1000 AS ms FROM orders
             WHERE status = 'completed' AND created_at > now() - ($1::int * interval '1 hour')) t`,
      window
    ),
    pool.query<{ compensations: string; timeouts: string; late: string }>(
      `SELECT count(*) FILTER (WHERE l.note LIKE '%compensating%')::text AS compensations,
              count(*) FILTER (WHERE l.event_name = 'saga.timeout')::text AS timeouts,
              count(*) FILTER (WHERE l.note LIKE 'late %')::text AS late
       FROM saga_log l JOIN orders o ON o.id = l.order_id
       WHERE o.created_at > now() - ($1::int * interval '1 hour')`,
      window
    ),
    pool.query<{ step: StepName; count: string; p50: number | null; p95: number | null }>(
      `WITH firsts AS (
         SELECT l.order_id,
                min(l.at) FILTER (WHERE l.event_name = 'order.created') AS created,
                min(l.at) FILTER (WHERE l.event_name = 'stock.reserved') AS reserved,
                min(l.at) FILTER (WHERE l.event_name = 'payment.completed') AS paid,
                min(l.at) FILTER (WHERE l.event_name = 'shipping.dispatched') AS shipped
         FROM saga_log l JOIN orders o ON o.id = l.order_id
         WHERE o.created_at > now() - ($1::int * interval '1 hour')
           AND l.event_name IN ('order.created', 'stock.reserved', 'payment.completed', 'shipping.dispatched')
         GROUP BY l.order_id
       ), durations AS (
         SELECT 'inventory' AS step, EXTRACT(EPOCH FROM (reserved - created)) * 1000 AS ms FROM firsts WHERE reserved >= created
         UNION ALL
         SELECT 'payment', EXTRACT(EPOCH FROM (paid - reserved)) * 1000 FROM firsts WHERE paid >= reserved
         UNION ALL
         SELECT 'shipping', EXTRACT(EPOCH FROM (shipped - paid)) * 1000 FROM firsts WHERE shipped >= paid
       )
       SELECT step, count(*)::text AS count,
              percentile_cont(0.5)  WITHIN GROUP (ORDER BY ms) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
       FROM durations GROUP BY step`,
      window
    ),
  ]);

  const byStatus: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const failuresByStep: Record<string, number> = {};
  let orders = 0;
  for (const row of statusRes.rows) {
    const n = Number(row.n);
    orders += n;
    byStatus[row.status] = (byStatus[row.status] ?? 0) + n;
    if (row.status === "failed") {
      const step = row.failed_step ?? "unknown";
      failuresByStep[step] = (failuresByStep[step] ?? 0) + n;
    }
  }
  const c = completionRes.rows[0];
  const round = (v: number | null) => (v === null ? null : Math.round(Number(v)));
  const l = logRes.rows[0];
  const steps = Object.fromEntries(STEP_NAMES.map((n) => [n, { count: 0, p50Ms: null, p95Ms: null }])) as Record<StepName, StepLatency>;
  for (const r of stepRes.rows) {
    if (STEP_NAMES.includes(r.step)) steps[r.step] = { count: Number(r.count), p50Ms: round(r.p50), p95Ms: round(r.p95) };
  }
  return {
    windowHours,
    orders,
    byStatus,
    inFlight: byStatus.pending + byStatus.stock_reserved + byStatus.paid,
    completion: { count: Number(c.count), p50Ms: round(c.p50), p95Ms: round(c.p95), maxMs: round(c.max) },
    steps,
    failuresByStep,
    compensationsTriggered: Number(l.compensations),
    timeouts: Number(l.timeouts),
    lateAnswersIgnored: Number(l.late),
  };
}
