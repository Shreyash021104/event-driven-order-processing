import type pg from "pg";
import {
  evaluate,
  retryDelayMs,
  signBody,
  transition,
  webhookBody,
  type AlertRecord,
  type AlertRules,
  type HealthSnapshot,
  type Notification,
  type Observation,
} from "./alerts.js";

// The alert monitor: measure, evaluate, store, notify.
//
// Every check runs in ONE transaction that first takes a transaction-level
// advisory lock with pg_try_advisory_xact_lock. With several order-service
// replicas, only one of them evaluates at a time and the others skip that
// tick, so a problem produces one notification, not one per replica.
//
// Notifications are written to `alert_notifications` in the same transaction
// as the alert state change: the transactional outbox again, applied to
// webhooks. A separate loop delivers them, oldest first, with retries and
// backoff. If the webhook is down, the notice waits in the table instead of
// being lost; if the service crashes after sending but before marking it
// sent, the receiver may get it twice and can deduplicate on `id`.

export const ALERTS_DDL = `
CREATE TABLE IF NOT EXISTS alerts (
  key TEXT PRIMARY KEY,
  rule TEXT NOT NULL,
  severity TEXT NOT NULL,
  summary TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  threshold DOUBLE PRECISION NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'firing', 'resolved')),
  since TIMESTAMPTZ NOT NULL,
  fired_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS alert_notifications (
  id BIGSERIAL PRIMARY KEY,
  alert_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('firing', 'resolved')),
  alert JSONB NOT NULL,
  -- pending: waiting to be sent; delivered; failed: gave up after the last
  -- retry; off: no webhook configured (kept as history for the dashboard)
  delivery TEXT NOT NULL CHECK (delivery IN ('pending', 'delivered', 'failed', 'off')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alert_notifications_pending ON alert_notifications (id) WHERE delivery = 'pending';
`;

// Advisory locks are per database, so each lock is (id, hash of the schema):
// the Postgres tests run in their own schema of the same database without
// contending with a running order service.
const LOCK_SQL = "SELECT pg_try_advisory_xact_lock($1, hashtext(current_schema())) AS ok";
/** Advisory lock id for "one alert evaluator at a time". */
export const ALERT_LOCK = 4_000_002;
/** Advisory lock id for "one webhook sender at a time" (keeps delivery in order across replicas). */
export const DELIVERY_LOCK = 4_000_003;
/** History older than this is deleted on each check, so the tables stay small. */
const RETENTION_DAYS = 7;

type Queryable = Pick<pg.Pool, "query">;

interface AlertRow {
  key: string;
  rule: AlertRecord["rule"];
  severity: AlertRecord["severity"];
  summary: string;
  value: number;
  threshold: number;
  state: AlertRecord["state"];
  since: Date;
  fired_at: Date | null;
  resolved_at: Date | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const toRecord = (r: AlertRow): AlertRecord => ({
  key: r.key,
  rule: r.rule,
  severity: r.severity,
  summary: r.summary,
  value: Number(r.value),
  threshold: Number(r.threshold),
  state: r.state,
  since: r.since.toISOString(),
  firedAt: iso(r.fired_at),
  resolvedAt: iso(r.resolved_at),
});

/** Measure the order service's own tables. Dead letters come from the broker via `deadLetters`. */
export async function collectSnapshot(
  db: Queryable,
  deadLetters: () => Promise<Array<{ queue: string; count: number | null }>>,
  rules: AlertRules
): Promise<HealthSnapshot> {
  const [outbox, deadline, finished, dlq] = await Promise.all([
    db.query<{ unsent: string; oldest_ms: number | null }>(
      `SELECT count(*)::text AS unsent, EXTRACT(EPOCH FROM (now() - min(created_at))) * 1000 AS oldest_ms
       FROM outbox WHERE sent_at IS NULL`
    ),
    db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM orders
       WHERE status IN ('pending', 'stock_reserved', 'paid')
         AND deadline_at < now() - ($1::int * interval '1 millisecond')`,
      [rules.deadlineGraceMs]
    ),
    db.query<{ completed: string; failed: string }>(
      `SELECT count(*) FILTER (WHERE status = 'completed')::text AS completed,
              count(*) FILTER (WHERE status = 'failed')::text AS failed
       FROM orders WHERE status IN ('completed', 'failed') AND updated_at > now() - ($1::int * interval '1 minute')`,
      [rules.failureWindowMin]
    ),
    deadLetters().then(
      (queues) => ({ queues, error: undefined as string | undefined }),
      (err: unknown) => ({ queues: null, error: err instanceof Error ? err.message : String(err) })
    ),
  ]);
  const o = outbox.rows[0];
  return {
    deadLetters: dlq.queues,
    brokerError: dlq.error,
    outbox: { unsent: Number(o.unsent), oldestAgeMs: o.oldest_ms === null ? null : Math.round(Number(o.oldest_ms)) },
    pastDeadline: Number(deadline.rows[0].n),
    finished: { completed: Number(finished.rows[0].completed), failed: Number(finished.rows[0].failed) },
  };
}

/**
 * Store one check's result. Returns null when another replica holds the
 * evaluator lock right now (this replica skips the tick).
 */
export async function recordCheck(
  pool: pg.Pool,
  observed: Observation[],
  forMs: number,
  webhookOn: boolean
): Promise<{ records: AlertRecord[]; notifications: Notification[] } | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: lock } = await client.query<{ ok: boolean }>(LOCK_SQL, [ALERT_LOCK]);
    if (!lock[0].ok) {
      await client.query("ROLLBACK");
      return null;
    }
    // now() inside the transaction, so every replica uses the database clock.
    const { rows: clock } = await client.query<{ now: Date }>("SELECT now() AS now");
    const { rows } = await client.query<AlertRow>("SELECT * FROM alerts WHERE state <> 'resolved'");
    const result = transition(rows.map(toRecord), observed, clock[0].now, forMs);
    for (const r of result.records) {
      await client.query(
        `INSERT INTO alerts (key, rule, severity, summary, value, threshold, state, since, fired_at, resolved_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         ON CONFLICT (key) DO UPDATE SET
           rule = EXCLUDED.rule, severity = EXCLUDED.severity, summary = EXCLUDED.summary,
           value = EXCLUDED.value, threshold = EXCLUDED.threshold, state = EXCLUDED.state,
           since = EXCLUDED.since, fired_at = EXCLUDED.fired_at, resolved_at = EXCLUDED.resolved_at,
           updated_at = now()`,
        [r.key, r.rule, r.severity, r.summary, r.value, r.threshold, r.state, r.since, r.firedAt, r.resolvedAt]
      );
    }
    for (const n of result.notifications) {
      await client.query(
        "INSERT INTO alert_notifications (alert_key, status, alert, delivery) VALUES ($1, $2, $3, $4)",
        [n.alert.key, n.status, JSON.stringify(n.alert), webhookOn ? "pending" : "off"]
      );
    }
    await client.query(
      `DELETE FROM alert_notifications WHERE created_at < now() - ($1::int * interval '1 day') AND delivery <> 'pending'`,
      [RETENTION_DAYS]
    );
    await client.query(`DELETE FROM alerts WHERE state = 'resolved' AND resolved_at < now() - ($1::int * interval '1 day')`, [RETENTION_DAYS]);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Sends one notification. Resolves on a 2xx answer, rejects otherwise. */
export type Sender = (id: number, n: Notification) => Promise<void>;

export interface WebhookOptions {
  url: URL;
  secret?: string;
  timeoutMs?: number;
}

/** POST a notification as JSON. Redirects are not followed, and the URL never appears in errors (it is a secret). */
export function webhookSender(opts: WebhookOptions): Sender {
  return async (id, n) => {
    const body = webhookBody(id, n);
    const ts = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "event-driven-orders-alerts/1",
      "X-Alert-Id": String(id),
    };
    if (opts.secret) {
      headers["X-Alert-Timestamp"] = String(ts);
      headers["X-Alert-Signature"] = signBody(opts.secret, ts, body);
    }
    let res: Response;
    try {
      res = await fetch(opts.url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      throw new Error(name === "TimeoutError" ? "timed out" : "could not connect");
    }
    await res.body?.cancel().catch(() => {});
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  };
}

export type DeliveryOutcome = "idle" | "waiting" | "delivered" | "retry" | "gave_up";

/**
 * Deliver the OLDEST pending notification, if its retry time has come.
 * Strictly in order: a "resolved" never overtakes its own "firing", even
 * while the webhook is failing. One sender at a time across all replicas
 * (advisory lock), so two replicas never send the same notice, and never
 * send notice 2 while notice 1 is still in flight.
 */
export async function deliverNext(
  pool: pg.Pool,
  send: Sender,
  opts: { maxAttempts: number; retryCapMs: number }
): Promise<DeliveryOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: lock } = await client.query<{ ok: boolean }>(LOCK_SQL, [DELIVERY_LOCK]);
    if (!lock[0].ok) {
      await client.query("ROLLBACK");
      return "waiting";
    }
    const { rows } = await client.query<{ id: string; status: Notification["status"]; alert: AlertRecord; attempts: number; due: boolean }>(
      `SELECT id, status, alert, attempts, next_attempt_at <= now() AS due FROM alert_notifications
       WHERE delivery = 'pending' ORDER BY id LIMIT 1`
    );
    const row = rows[0];
    if (!row || !row.due) {
      await client.query("ROLLBACK");
      return row ? "waiting" : "idle";
    }
    const id = Number(row.id);
    const attempt = row.attempts + 1;
    let outcome: DeliveryOutcome;
    try {
      await send(id, { status: row.status, alert: row.alert });
      await client.query(
        "UPDATE alert_notifications SET delivery = 'delivered', attempts = $2, delivered_at = now(), last_error = NULL WHERE id = $1",
        [id, attempt]
      );
      outcome = "delivered";
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      const giveUp = attempt >= opts.maxAttempts;
      await client.query(
        `UPDATE alert_notifications SET attempts = $2, last_error = $3,
           delivery = CASE WHEN $4 THEN 'failed' ELSE 'pending' END,
           next_attempt_at = now() + ($5::int * interval '1 millisecond')
         WHERE id = $1`,
        [id, attempt, message, giveUp, retryDelayMs(attempt, opts.retryCapMs)]
      );
      outcome = giveUp ? "gave_up" : "retry";
    }
    await client.query("COMMIT");
    return outcome;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface AlertsOverview {
  firing: AlertRecord[];
  pending: AlertRecord[];
  /** Last 20 notifications, newest first, with how delivery went. */
  recent: Array<{
    id: number;
    status: "firing" | "resolved";
    key: string;
    rule: string;
    severity: string;
    summary: string;
    at: string;
    delivery: "pending" | "delivered" | "failed" | "off";
    attempts: number;
    lastError: string | null;
  }>;
  /** Notification counts by delivery state (all retained history). */
  deliveries: Record<"pending" | "delivered" | "failed" | "off", number>;
}

export async function alertsOverview(db: Queryable): Promise<AlertsOverview> {
  const [active, recent, counts] = await Promise.all([
    db.query<AlertRow>("SELECT * FROM alerts WHERE state <> 'resolved' ORDER BY since"),
    db.query<{
      id: string;
      status: "firing" | "resolved";
      alert_key: string;
      alert: AlertRecord;
      delivery: AlertsOverview["recent"][number]["delivery"];
      attempts: number;
      last_error: string | null;
      created_at: Date;
    }>("SELECT id, status, alert_key, alert, delivery, attempts, last_error, created_at FROM alert_notifications ORDER BY id DESC LIMIT 20"),
    db.query<{ delivery: string; n: string }>("SELECT delivery, count(*)::text AS n FROM alert_notifications GROUP BY delivery"),
  ]);
  const records = active.rows.map(toRecord);
  const deliveries = { pending: 0, delivered: 0, failed: 0, off: 0 };
  for (const r of counts.rows) if (r.delivery in deliveries) deliveries[r.delivery as keyof typeof deliveries] = Number(r.n);
  return {
    firing: records.filter((r) => r.state === "firing"),
    pending: records.filter((r) => r.state === "pending"),
    recent: recent.rows.map((r) => ({
      id: Number(r.id),
      status: r.status,
      key: r.alert_key,
      rule: r.alert.rule,
      severity: r.alert.severity,
      summary: r.alert.summary,
      at: r.created_at.toISOString(),
      delivery: r.delivery,
      attempts: r.attempts,
      lastError: r.last_error,
    })),
    deliveries,
  };
}

export interface MonitorOptions {
  rules: AlertRules;
  deadLetters: () => Promise<Array<{ queue: string; count: number | null }>>;
  send: Sender | null;
  maxAttempts: number;
  retryCapMs: number;
  log?: (msg: string) => void;
}

/** Start the check loop and (with a webhook) the delivery loop. Returns a stop function. */
export function startAlertMonitor(pool: pg.Pool, opts: MonitorOptions): () => void {
  let stopped = false;
  const log = opts.log ?? ((m: string) => console.log(m));

  async function check(): Promise<void> {
    if (stopped) return;
    try {
      const snap = await collectSnapshot(pool, opts.deadLetters, opts.rules);
      const result = await recordCheck(pool, evaluate(snap, opts.rules), opts.rules.forMs, opts.send !== null);
      for (const n of result?.notifications ?? []) log(`[alerts] ${n.status.toUpperCase()} ${n.alert.key}: ${n.alert.summary}`);
    } catch (err) {
      console.error("[alerts] check failed:", err);
    } finally {
      if (!stopped) setTimeout(check, opts.rules.intervalMs);
    }
  }

  async function deliver(): Promise<void> {
    if (stopped || !opts.send) return;
    let next = 1000;
    try {
      const outcome = await deliverNext(pool, opts.send, { maxAttempts: opts.maxAttempts, retryCapMs: opts.retryCapMs });
      if (outcome === "delivered") next = 0; // drain a backlog quickly
      if (outcome === "gave_up") log("[alerts] gave up on a webhook notification after the last retry");
    } catch (err) {
      console.error("[alerts] delivery loop error:", err);
    } finally {
      if (!stopped) setTimeout(deliver, next);
    }
  }

  // Webhook removed since the last run: notices still waiting would never be
  // sent, so mark them as history ("off") instead of leaving them pending.
  if (!opts.send) {
    pool
      .query("UPDATE alert_notifications SET delivery = 'off' WHERE delivery = 'pending'")
      .catch((err) => console.error("[alerts] could not retire pending notices:", err));
  }
  void check();
  void deliver();
  return () => {
    stopped = true;
  };
}
