import type pg from "pg";
import type { Response } from "express";
import { formatSse, toFeedEntry, type FeedEntry, type FeedRow } from "./feed.js";

/**
 * Live saga feed: pushes every saga transition to connected browsers.
 *
 * How it works:
 *  1. A trigger on saga_log runs `pg_notify('saga_log', NEW.id)` (see schema.ts).
 *     Postgres only delivers a NOTIFY when the transaction COMMITS, so a
 *     transition that rolls back is never shown.
 *  2. This hub holds ONE dedicated Postgres connection that LISTENs on that
 *     channel, no matter how many browsers are watching.
 *  3. Notified ids are batched for a few ms, fetched in one query (joined with
 *     the order's current status) and written to every SSE client.
 *
 * Why fetch the notified ids instead of "everything after the last id I saw":
 * BIGSERIAL ids are handed out when a row is INSERTED, not when it commits.
 * Transaction A can take id 10, transaction B id 11, and B can commit first.
 * A cursor would jump to 11 and silently skip 10 forever. Fetching exactly the
 * ids Postgres told us about cannot skip a committed row.
 *
 * Because every replica of the order service listens on the same channel,
 * a browser connected to any replica sees transitions made by all of them.
 */

const CHANNEL = "saga_log";
const FEED_SQL = `
  SELECT l.id::text AS id, l.order_id, l.event_name, l.note, l.at, o.status
  FROM saga_log l JOIN orders o ON o.id = l.order_id`;

export async function fetchFeedAfter(pool: pg.Pool, cursor: string, limit: number): Promise<FeedEntry[]> {
  const { rows } = await pool.query<FeedRow>(`${FEED_SQL} WHERE l.id > $1::bigint ORDER BY l.id LIMIT $2`, [cursor, limit]);
  return rows.map(toFeedEntry);
}

/** The newest `limit` entries, oldest first (for a page's initial view). */
export async function fetchFeedLatest(pool: pg.Pool, limit: number): Promise<FeedEntry[]> {
  const { rows } = await pool.query<FeedRow>(`${FEED_SQL} ORDER BY l.id DESC LIMIT $1`, [limit]);
  return rows.reverse().map(toFeedEntry);
}

async function fetchFeedIds(pool: pg.Pool, ids: string[]): Promise<FeedEntry[]> {
  const { rows } = await pool.query<FeedRow>(`${FEED_SQL} WHERE l.id = ANY($1::bigint[]) ORDER BY l.id`, [ids]);
  return rows.map(toFeedEntry);
}

export interface LiveFeedOptions {
  maxClients?: number; // cap open streams so one tab-happy user can't exhaust sockets
  heartbeatMs?: number; // comment frame that keeps proxies from closing idle streams
  batchMs?: number;
  reconnectMs?: number;
}

export class LiveFeed {
  private clients = new Set<Response>();
  private listener: pg.PoolClient | null = null;
  private pending = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly maxClients: number;
  private readonly heartbeatMs: number;
  private readonly batchMs: number;
  private readonly reconnectMs: number;

  constructor(private pool: pg.Pool, opts: LiveFeedOptions = {}) {
    this.maxClients = opts.maxClients ?? 100;
    this.heartbeatMs = opts.heartbeatMs ?? 15_000;
    this.batchMs = opts.batchMs ?? 25;
    this.reconnectMs = opts.reconnectMs ?? 1_000;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get isListening(): boolean {
    return this.listener !== null;
  }

  async start(): Promise<void> {
    await this.listen();
    this.heartbeat = setInterval(() => this.broadcastRaw(": keep-alive\n\n"), this.heartbeatMs);
    this.heartbeat.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const res of this.clients) res.end();
    this.clients.clear();
    this.listener?.release();
    this.listener = null;
  }

  private async listen(): Promise<void> {
    const client = await this.pool.connect();
    client.on("notification", (msg) => {
      if (msg.channel === CHANNEL && msg.payload) this.queue(msg.payload);
    });
    client.on("error", (err) => {
      console.error("[order] live feed listener lost its connection:", err.message);
      this.reconnect(client);
    });
    await client.query(`LISTEN ${CHANNEL}`);
    this.listener = client;
  }

  private reconnect(dead: pg.PoolClient): void {
    if (this.listener !== dead) return;
    this.listener = null;
    dead.release(true); // destroy, don't return a broken connection to the pool
    if (this.stopped) return;
    const retry = () => {
      if (this.stopped) return;
      this.listen()
        .then(() => {
          // Anything committed while we were deaf was not notified to us.
          // Tell browsers to resync from their own cursor.
          this.broadcastRaw(formatSse({ event: "resync", data: { reason: "feed reconnected" } }));
        })
        .catch(() => setTimeout(retry, this.reconnectMs).unref());
    };
    setTimeout(retry, this.reconnectMs).unref();
  }

  private queue(id: string): void {
    if (!/^\d+$/.test(id)) return;
    this.pending.add(id);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => void this.flush(), this.batchMs);
  }

  private async flush(): Promise<void> {
    this.flushTimer = null;
    const ids = [...this.pending];
    this.pending.clear();
    if (ids.length === 0 || this.clients.size === 0) return;
    try {
      const entries = await fetchFeedIds(this.pool, ids);
      for (const entry of entries) {
        this.broadcastRaw(formatSse({ id: entry.id, event: "saga", data: entry }));
      }
    } catch (err) {
      console.error("[order] live feed fetch failed:", (err as Error).message);
    }
  }

  private broadcastRaw(frame: string): void {
    for (const res of this.clients) res.write(frame);
  }

  /**
   * Attach an SSE client. Order matters: the client is registered BEFORE the
   * backlog query runs, so a transition that commits during the backlog query
   * is still delivered live. The browser drops duplicate ids, so the overlap
   * between backlog and live is harmless.
   */
  async attach(res: Response, cursor: string, backlogLimit = 200): Promise<"ok" | "full"> {
    if (this.clients.size >= this.maxClients) return "full";
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // nginx: don't buffer the stream
    });
    res.flushHeaders();
    res.write(formatSse({ event: "hello", data: { listening: this.isListening }, retryMs: 2_000 }));
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));

    const backlog = await fetchFeedAfter(this.pool, cursor, backlogLimit);
    for (const entry of backlog) res.write(formatSse({ id: entry.id, event: "saga", data: entry }));
    return "ok";
  }
}
