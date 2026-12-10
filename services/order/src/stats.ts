import type pg from "pg";

export interface SagaStats {
  windowHours: number;
  orders: number;
  byStatus: Record<string, number>;
  inFlight: number;
  completion: { count: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
  failuresByStep: Record<string, number>;
  compensationsTriggered: number;
  timeouts: number;
  lateAnswersIgnored: number;
}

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
 * the saga had to compensate. All computed in Postgres in three queries.
 */
export async function sagaStats(pool: pg.Pool, windowHours: number): Promise<SagaStats> {
  const window = [windowHours];
  const [statusRes, completionRes, logRes] = await Promise.all([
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
  return {
    windowHours,
    orders,
    byStatus,
    inFlight: byStatus.pending + byStatus.stock_reserved + byStatus.paid,
    completion: { count: Number(c.count), p50Ms: round(c.p50), p95Ms: round(c.p95), maxMs: round(c.max) },
    failuresByStep,
    compensationsTriggered: Number(l.compensations),
    timeouts: Number(l.timeouts),
    lateAnswersIgnored: Number(l.late),
  };
}
