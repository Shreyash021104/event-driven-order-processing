import pg from "pg";
import { OUTBOX_DDL, enqueue, type Event } from "@shared/core";
import { PROJECTION_VERSION, canRequestCancel, foldOrder, normalizeEmail, type JournalEvent, type OrderView } from "./projection.js";

// Storage for the tracking read model:
//   tracking_journal  every event received, once (primary key = event id)
//   order_view        one folded row per order, what the API serves
//   projection_state  which fold version built order_view, and when
//   outbox            commands this service sends (customer cancel requests)
//
// Rebuilds are blue/green: a fresh table is built from the journal while the
// live one keeps answering, then swapped in by rename inside one short
// transaction that first blocks journal inserts and folds in whatever arrived
// during the build. Nobody ever sees an empty or half-built view.

const VIEW_COLUMNS = `
  order_id UUID NOT NULL,
  customer_email TEXT,
  customer_email_norm TEXT,
  status TEXT NOT NULL,
  view JSONB NOT NULL,
  placed_at TIMESTAMPTZ,
  last_event_at TIMESTAMPTZ NOT NULL,
  events_applied INTEGER NOT NULL,
  projected_at TIMESTAMPTZ NOT NULL DEFAULT now()`;

/** DDL for a view table. Constraint and index names follow the table name, so a renamed table can take the live names. */
export function viewTableDDL(table: "order_view" | "order_view_next"): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (${VIEW_COLUMNS},
  CONSTRAINT ${table}_pkey PRIMARY KEY (order_id)
);
CREATE INDEX IF NOT EXISTS ${table}_email_idx ON ${table} (customer_email_norm, placed_at DESC);`;
}

export const TRACKING_DDL = `
CREATE TABLE IF NOT EXISTS tracking_journal (
  seq BIGSERIAL UNIQUE,
  event_id TEXT PRIMARY KEY,
  order_id UUID NOT NULL,
  name TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tracking_journal_order_idx ON tracking_journal (order_id, seq);
CREATE INDEX IF NOT EXISTS tracking_journal_received_idx ON tracking_journal (received_at);
${viewTableDDL("order_view")}
CREATE TABLE IF NOT EXISTS projection_state (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  rebuilt_at TIMESTAMPTZ,
  rebuild_ms INTEGER,
  rebuild_orders INTEGER,
  rebuild_events INTEGER
);
${OUTBOX_DDL}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Lock id for "one rebuild at a time" (pg advisory locks take a bigint). */
const REBUILD_LOCK = 4_100_001;

type Queryable = Pick<pg.PoolClient, "query">;

interface JournalRow {
  seq: string;
  event_id: string;
  order_id: string;
  name: string;
  occurred_at: Date;
  payload: Record<string, unknown>;
}

const toJournal = (r: JournalRow): JournalEvent => ({
  seq: Number(r.seq),
  id: r.event_id,
  name: r.name,
  occurredAt: r.occurred_at,
  payload: r.payload ?? {},
});

/**
 * Create the service's database if it does not exist yet. Existing Docker
 * volumes were initialized before this service existed, so the init script
 * never created `tracking_svc` there.
 */
export async function ensureDatabase(databaseUrl: string): Promise<void> {
  const probe = new pg.Client({ connectionString: databaseUrl });
  try {
    await probe.connect();
    await probe.end();
    return;
  } catch (err) {
    await probe.end().catch(() => {});
    if ((err as { code?: string }).code !== "3D000") throw err; // 3D000 = database does not exist
  }
  const url = new URL(databaseUrl);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`refusing to create database with unusual name ${JSON.stringify(name)}`);
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`); // name checked against a strict pattern above
    console.log(`[tracking] created database ${name}`);
  } catch (err) {
    if ((err as { code?: string }).code !== "42P04") throw err; // created by another replica meanwhile
  } finally {
    await admin.end();
  }
}

async function upsertView(db: Queryable, table: "order_view" | "order_view_next", v: OrderView): Promise<void> {
  await db.query(
    `INSERT INTO ${table} (order_id, customer_email, customer_email_norm, status, view, placed_at, last_event_at, events_applied, projected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (order_id) DO UPDATE SET
       customer_email = EXCLUDED.customer_email,
       customer_email_norm = EXCLUDED.customer_email_norm,
       status = EXCLUDED.status,
       view = EXCLUDED.view,
       placed_at = EXCLUDED.placed_at,
       last_event_at = EXCLUDED.last_event_at,
       events_applied = EXCLUDED.events_applied,
       projected_at = now()`,
    [
      v.orderId,
      v.customerEmail,
      v.customerEmail ? normalizeEmail(v.customerEmail) : null,
      v.status,
      JSON.stringify(v),
      v.placedAt,
      v.lastEventAt,
      v.eventsApplied,
    ]
  );
}

async function journalFor(db: Queryable, orderId: string): Promise<JournalEvent[]> {
  const { rows } = await db.query<JournalRow>(
    "SELECT seq, event_id, order_id, name, occurred_at, payload FROM tracking_journal WHERE order_id = $1 ORDER BY seq",
    [orderId]
  );
  return rows.map(toJournal);
}

/** Can this bus event go into the journal? (Ignores anything not tied to an order.) */
export function isJournalable(event: Event): boolean {
  return (
    typeof event.id === "string" &&
    event.id.length > 0 &&
    event.id.length <= 100 &&
    typeof event.orderId === "string" &&
    UUID.test(event.orderId) &&
    typeof event.name === "string" &&
    !Number.isNaN(new Date(event.occurredAt).getTime())
  );
}

/**
 * Apply one event: journal it (a duplicate id is a no-op) and re-fold its
 * order, in one transaction. Returns false for a duplicate.
 *
 * The per-order advisory lock serializes two events for the same order that
 * arrive at once (prefetch lets several handlers run concurrently); without
 * it, each transaction could fold a journal missing the other's event and the
 * last writer would leave a stale row.
 */
export async function applyEvent(pool: pg.Pool, event: Event): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO tracking_journal (event_id, order_id, name, occurred_at, payload)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.orderId, event.name, event.occurredAt, JSON.stringify(event.payload ?? {})]
    );
    if (ins.rowCount === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [event.orderId]);
    const view = foldOrder(event.orderId, await journalFor(client, event.orderId));
    if (view) await upsertView(client, "order_view", view);
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface RebuildResult {
  version: number;
  orders: number;
  events: number;
  /** Events that arrived while the new table was being built and were folded in at the swap. */
  caughtUp: number;
  ms: number;
}

/**
 * Rebuild order_view from the journal, blue/green. Returns "busy" if another
 * rebuild holds the lock (another request, or another replica starting up).
 */
export async function rebuild(pool: pg.Pool, opts: { pageSize?: number } = {}): Promise<RebuildResult | "busy"> {
  const pageSize = opts.pageSize ?? 500;
  const started = Date.now();
  const lock = await pool.connect();
  try {
    const { rows: got } = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [REBUILD_LOCK]);
    if (!got[0].ok) return "busy";
    try {
      // 1. A fresh, empty table beside the live one.
      await pool.query(`DROP TABLE IF EXISTS order_view_next; ${viewTableDDL("order_view_next")}`);

      // 2. Fold every order in the journal as of now (seq <= upTo) into it,
      //    a page of orders at a time so memory stays flat.
      const { rows: hi } = await pool.query<{ upto: string | null }>("SELECT max(seq)::text AS upto FROM tracking_journal");
      const upTo = Number(hi[0].upto ?? 0);
      let orders = 0;
      let events = 0;
      let after = "00000000-0000-0000-0000-000000000000";
      for (;;) {
        const { rows: ids } = await pool.query<{ order_id: string }>(
          `SELECT DISTINCT order_id FROM tracking_journal WHERE seq <= $1 AND order_id > $2 ORDER BY order_id LIMIT $3`,
          [upTo, after, pageSize]
        );
        if (ids.length === 0) break;
        const { rows } = await pool.query<JournalRow>(
          `SELECT seq, event_id, order_id, name, occurred_at, payload FROM tracking_journal
           WHERE seq <= $1 AND order_id = ANY($2::uuid[]) ORDER BY order_id, seq`,
          [upTo, ids.map((r) => r.order_id)]
        );
        const byOrder = new Map<string, JournalEvent[]>();
        for (const r of rows) {
          const list = byOrder.get(r.order_id) ?? [];
          list.push(toJournal(r));
          byOrder.set(r.order_id, list);
        }
        for (const [orderId, journal] of byOrder) {
          const view = foldOrder(orderId, journal);
          if (view) await upsertView(pool, "order_view_next", view);
          orders++;
          events += journal.length;
        }
        after = ids[ids.length - 1].order_id;
      }

      // 3. Swap. Block new journal inserts (reads still work), fold in the
      //    orders that got events during step 2, then rename. Live handlers
      //    wait a few milliseconds on the journal insert and then write to
      //    the new table, because table names are resolved per statement.
      const client = await pool.connect();
      let caughtUp = 0;
      try {
        await client.query("BEGIN");
        await client.query("LOCK TABLE tracking_journal IN SHARE ROW EXCLUSIVE MODE");
        const { rows: late } = await client.query<{ order_id: string; n: string }>(
          "SELECT order_id, count(*)::text AS n FROM tracking_journal WHERE seq > $1 GROUP BY order_id",
          [upTo]
        );
        for (const r of late) {
          const view = foldOrder(r.order_id, await journalFor(client, r.order_id));
          if (view) await upsertView(client, "order_view_next", view);
          caughtUp += Number(r.n);
        }
        await client.query(`
          DROP TABLE order_view;
          ALTER TABLE order_view_next RENAME TO order_view;
          ALTER TABLE order_view RENAME CONSTRAINT order_view_next_pkey TO order_view_pkey;
          ALTER INDEX order_view_next_email_idx RENAME TO order_view_email_idx;`);
        const { rows: counts } = await client.query<{ orders: string; events: string }>(
          "SELECT (SELECT count(*) FROM order_view)::text AS orders, (SELECT count(*) FROM tracking_journal)::text AS events"
        );
        orders = Number(counts[0].orders);
        events = Number(counts[0].events);
        await client.query(
          `INSERT INTO projection_state (name, version, rebuilt_at, rebuild_ms, rebuild_orders, rebuild_events)
           VALUES ('order_view', $1, now(), $2, $3, $4)
           ON CONFLICT (name) DO UPDATE SET version = $1, rebuilt_at = now(), rebuild_ms = $2, rebuild_orders = $3, rebuild_events = $4`,
          [PROJECTION_VERSION, Date.now() - started, orders, events]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      return { version: PROJECTION_VERSION, orders, events, caughtUp, ms: Date.now() - started };
    } finally {
      await lock.query("SELECT pg_advisory_unlock($1)", [REBUILD_LOCK]).catch(() => {});
    }
  } finally {
    lock.release();
  }
}

/** On start: create tables, and rebuild if the stored view was built by a different fold version. */
export async function initStore(pool: pg.Pool): Promise<{ rebuilt: RebuildResult | "busy" | null }> {
  await pool.query(TRACKING_DDL);
  const { rows } = await pool.query<{ version: number }>("SELECT version FROM projection_state WHERE name = 'order_view'");
  if (rows[0]?.version === PROJECTION_VERSION) return { rebuilt: null };
  return { rebuilt: await rebuild(pool) };
}

export type CancelRequestResult =
  | { kind: "not_found" }
  | { kind: "not_cancellable"; view: OrderView }
  | { kind: "already_pending"; view: OrderView }
  | { kind: "requested"; view: OrderView };

/**
 * A customer asks to cancel their order. This service does not own the
 * order, so it cannot cancel it; it sends `order.cancel_requested` to the
 * order service, which decides.
 *
 * In ONE transaction: check the order belongs to this email and can still be
 * cancelled, put the command in this service's outbox, and record the same
 * event in the journal so the page shows "cancellation requested" at once.
 * When the relay publishes it and the bus delivers it back here, the journal
 * already has that event id, so it is skipped as a duplicate.
 *
 * The per-order advisory lock (the same one applyEvent takes) makes two
 * clicks at once produce one request, not two.
 */
export async function requestCancel(
  pool: pg.Pool,
  orderId: string,
  email: string,
  reason: string
): Promise<CancelRequestResult> {
  if (!UUID.test(orderId)) return { kind: "not_found" };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [orderId]);
    const { rows } = await client.query<{ view: OrderView; customer_email: string }>(
      "SELECT view, customer_email FROM order_view WHERE order_id = $1 AND customer_email_norm = $2",
      [orderId, normalizeEmail(email)]
    );
    const found = rows[0];
    if (!found) {
      await client.query("ROLLBACK");
      return { kind: "not_found" };
    }
    if (!canRequestCancel(found.view)) {
      await client.query("ROLLBACK");
      return found.view.cancelRequest?.state === "pending"
        ? { kind: "already_pending", view: found.view }
        : { kind: "not_cancellable", view: found.view };
    }
    // Send the email exactly as the order was placed with, so the order
    // service compares like with like.
    const event = await enqueue(client, "order.cancel_requested", orderId, {
      customerEmail: found.customer_email,
      reason,
    });
    await client.query(
      `INSERT INTO tracking_journal (event_id, order_id, name, occurred_at, payload)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING`,
      [event.id, orderId, event.name, event.occurredAt, JSON.stringify(event.payload)]
    );
    const view = foldOrder(orderId, await journalFor(client, orderId));
    if (!view) throw new Error("order vanished from the journal");
    await upsertView(client, "order_view", view);
    await client.query("COMMIT");
    return { kind: "requested", view };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The view for one order, only if the email matches (same answer for "no such order" and "wrong email"). */
export async function findForCustomer(pool: pg.Pool, orderId: string, email: string): Promise<OrderView | null> {
  if (!UUID.test(orderId)) return null;
  const { rows } = await pool.query<{ view: OrderView }>(
    "SELECT view FROM order_view WHERE order_id = $1 AND customer_email_norm = $2",
    [orderId, normalizeEmail(email)]
  );
  return rows[0]?.view ?? null;
}

export async function ordersForEmail(pool: pg.Pool, email: string, limit: number): Promise<OrderView[]> {
  const { rows } = await pool.query<{ view: OrderView }>(
    "SELECT view FROM order_view WHERE customer_email_norm = $1 ORDER BY placed_at DESC NULLS LAST LIMIT $2",
    [normalizeEmail(email), limit]
  );
  return rows.map((r) => r.view);
}

export interface ProjectionStatus {
  version: { code: number; built: number | null; rebuildNeeded: boolean };
  orders: number;
  journalEvents: number;
  lastEventAt: string | null;
  /** How far the read model trails the services: received_at - occurred_at, last 5 minutes. */
  lagMs: { samples: number; p50: number | null; p95: number | null; max: number | null };
  lastRebuild: { at: string; ms: number; orders: number; events: number } | null;
}

export async function projectionStatus(pool: pg.Pool): Promise<ProjectionStatus> {
  const [counts, lag, state] = await Promise.all([
    pool.query<{ orders: string; events: string; last: Date | null }>(
      `SELECT (SELECT count(*) FROM order_view)::text AS orders,
              (SELECT count(*) FROM tracking_journal)::text AS events,
              (SELECT max(occurred_at) FROM tracking_journal) AS last`
    ),
    pool.query<{ n: string; p50: number | null; p95: number | null; max: number | null }>(
      `SELECT count(*)::text AS n,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
              max(ms) AS max
       FROM (SELECT GREATEST(0, EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000) AS ms
             FROM tracking_journal WHERE received_at > now() - interval '5 minutes') t`
    ),
    pool.query<{ version: number; rebuilt_at: Date | null; rebuild_ms: number | null; rebuild_orders: number | null; rebuild_events: number | null }>(
      "SELECT version, rebuilt_at, rebuild_ms, rebuild_orders, rebuild_events FROM projection_state WHERE name = 'order_view'"
    ),
  ]);
  const s = state.rows[0];
  const round = (v: number | null) => (v === null ? null : Math.round(Number(v)));
  return {
    version: { code: PROJECTION_VERSION, built: s?.version ?? null, rebuildNeeded: s?.version !== PROJECTION_VERSION },
    orders: Number(counts.rows[0].orders),
    journalEvents: Number(counts.rows[0].events),
    lastEventAt: counts.rows[0].last?.toISOString() ?? null,
    lagMs: { samples: Number(lag.rows[0].n), p50: round(lag.rows[0].p50), p95: round(lag.rows[0].p95), max: round(lag.rows[0].max) },
    lastRebuild:
      s?.rebuilt_at != null
        ? { at: s.rebuilt_at.toISOString(), ms: s.rebuild_ms ?? 0, orders: s.rebuild_orders ?? 0, events: s.rebuild_events ?? 0 }
        : null,
  };
}
