// Unit test for the outbox relay's locking, driven against a real Postgres
// (the same dependency the relay itself has) — no RabbitMQ, no services.
//
// Regression: startOutboxRelay used to run its SELECT ... FOR UPDATE SKIP
// LOCKED through pool.query(), which executes as its own implicit
// transaction. The row lock was released the instant the SELECT returned —
// before the tick had published anything, let alone marked rows sent. A
// second service replica's tick, running concurrently, saw the same rows as
// free and selected the identical batch. With N replicas, every outbox
// event was published N times.
//
// publishEvent() needs a live broker connection, so this test exercises the
// locking directly rather than going through startOutboxRelay end to end:
// it reproduces the exact SELECT ... FOR UPDATE SKIP LOCKED sequence the
// relay runs, once with the old unheld-lock pattern and once with the fixed
// held-transaction pattern, and asserts what each one actually protects.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/orders_svc";
const pool = new pg.Pool({ connectionString: DATABASE_URL });

before(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS outbox_lock_test (
      id BIGSERIAL PRIMARY KEY,
      sent_at TIMESTAMPTZ
    );
  `);
});

beforeEach(async () => {
  await pool.query("TRUNCATE outbox_lock_test RESTART IDENTITY");
  await pool.query(
    "INSERT INTO outbox_lock_test (id) SELECT g FROM generate_series(1, 10) g"
  );
});

after(async () => {
  await pool.query("DROP TABLE IF EXISTS outbox_lock_test");
  await pool.end();
});

/** The buggy pattern: SELECT ... FOR UPDATE SKIP LOCKED via pool.query(),
 * with no surrounding transaction to hold the lock across. */
async function selectWithoutHoldingTransaction(): Promise<number[]> {
  const { rows } = await pool.query<{ id: number }>(
    "SELECT id FROM outbox_lock_test WHERE sent_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 50"
  );
  return rows.map((r) => r.id);
}

/** The fix: one client, one transaction held across select + mark-sent. */
async function selectAndClaim(): Promise<number[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: number }>(
      "SELECT id FROM outbox_lock_test WHERE sent_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 50"
    );
    await new Promise((resolve) => setTimeout(resolve, 100)); // simulate publish latency
    if (rows.length > 0) {
      await client.query(
        "UPDATE outbox_lock_test SET sent_at = now() WHERE id = ANY($1)",
        [rows.map((r) => r.id)]
      );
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

describe("outbox relay row locking under concurrent replicas", () => {
  it("regression: an unheld lock lets two replicas claim the same rows", async () => {
    const [a, b] = await Promise.all([
      selectWithoutHoldingTransaction(),
      selectWithoutHoldingTransaction(),
    ]);
    const overlap = a.filter((id) => b.includes(id));
    assert.equal(
      overlap.length,
      10,
      "documents the bug: SELECT FOR UPDATE via pool.query() holds its lock " +
        "for zero time, so a concurrent replica sees every row as free"
    );
  });

  it("fix: a transaction held across select and mark-sent gives each row to exactly one replica", async () => {
    const [a, b] = await Promise.all([selectAndClaim(), selectAndClaim()]);
    const overlap = a.filter((id) => b.includes(id));
    assert.equal(overlap.length, 0, "the two replicas must not claim any row in common");
    assert.equal(
      new Set([...a, ...b]).size,
      10,
      "every row is claimed by exactly one replica, none left behind"
    );
  });

  it("a third replica arriving after the others finish sees nothing left", async () => {
    await Promise.all([selectAndClaim(), selectAndClaim()]);
    const late = await selectAndClaim();
    assert.deepEqual(late, []);
  });
});
