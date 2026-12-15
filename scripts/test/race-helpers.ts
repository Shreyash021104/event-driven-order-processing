// Helpers for the Postgres race tests (npm run test:db). Each test file gets
// a throwaway schema, and these helpers force one exact interleaving of two
// transactions by waiting until the second one is blocked on a lock.

import { afterEach } from "node:test";
import pg from "pg";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RaceDb {
  pool: pg.Pool;
  /** BEGIN on a dedicated connection; returns it with its backend pid. */
  begin(): Promise<{ c: pg.PoolClient; pid: number }>;
  commit(c: pg.PoolClient): Promise<void>;
  /** Resolves once the backend `pid` is waiting on a lock; throws after ~2s. */
  untilBlocked(pid: number): Promise<void>;
  setup(ddl: string): Promise<void>;
  teardown(): Promise<void>;
}

export function raceDb(url: string, name: string): RaceDb {
  const schema = `${name}_${process.pid}`;
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
  // Transactions still open when a test fails are rolled back afterwards, so
  // a failed assertion cannot leave locks behind that hang the whole run.
  const open = new Set<pg.PoolClient>();
  afterEach(async () => {
    for (const c of open) {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
    open.clear();
  });

  return {
    pool,
    async begin() {
      const c = await pool.connect();
      open.add(c);
      await c.query("BEGIN");
      const pid = (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      return { c, pid };
    },
    async commit(c) {
      await c.query("COMMIT");
      open.delete(c);
      c.release();
    },
    async untilBlocked(pid) {
      for (let i = 0; i < 100; i++) {
        const { rows } = await pool.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [pid]);
        if (rows[0]?.wait_event_type === "Lock") return;
        await sleep(20);
      }
      throw new Error("the second transaction never blocked, so the interleaving was not forced");
    },
    async setup(ddl) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema};`);
      await pool.query(ddl);
    },
    async teardown() {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    },
  };
}

/** The database the race tests use: the service's own, as npm run migrate creates it. */
export function dbUrl(name: string): string {
  return process.env[`DB_${name.toUpperCase()}`] ?? `postgres://localhost:5432/${name}`;
}
