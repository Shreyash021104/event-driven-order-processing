// Race tests for stock reservation vs. its compensation, against a real
// Postgres (row locks and unique-key waits cannot be faked). Each race test
// forces one exact interleaving of two transactions, so it is deterministic.
// Run with: npm run test:db (after npm run migrate).

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { STOCK_DDL, release, reserve } from "../src/stock.js";
import { dbUrl, raceDb } from "../../../scripts/test/race-helpers.js";

const db = raceDb(dbUrl("inventory_svc"), "stock_test");
const LINE = [{ sku: "RACE", quantity: 3, unitPriceCents: 100 }];

async function available(): Promise<number> {
  return (await db.pool.query<{ available: number }>("SELECT available FROM stock WHERE sku = 'RACE'")).rows[0].available;
}
async function reservationOf(orderId: string) {
  return (await db.pool.query("SELECT lines, released FROM reservations WHERE order_id = $1", [orderId])).rows[0] ?? null;
}

before(() => db.setup(STOCK_DDL));
beforeEach(async () => {
  await db.pool.query("TRUNCATE reservations; DELETE FROM stock; INSERT INTO stock (sku, available) VALUES ('RACE', 10)");
});
after(() => db.teardown());

describe("stock reservation", () => {
  it("reserves every line and records what it took", async () => {
    const id = randomUUID();
    const { c } = await db.begin();
    assert.equal(await reserve(c, id, LINE), "reserved");
    await db.commit(c);
    assert.equal(await available(), 7);
    assert.equal((await reservationOf(id)).released, false);
  });

  it("insufficient stock takes nothing and leaves no reservation", async () => {
    const id = randomUUID();
    const { c } = await db.begin();
    assert.equal(await reserve(c, id, [...LINE, { sku: "NOPE", quantity: 1, unitPriceCents: 1 }]), "insufficient");
    await db.commit(c);
    assert.equal(await available(), 10);
    assert.equal(await reservationOf(id), null);
  });

  it("release puts stock back exactly once", async () => {
    const id = randomUUID();
    let t = await db.begin();
    await reserve(t.c, id, LINE);
    await db.commit(t.c);
    for (const expected of ["released", "already-released"]) {
      t = await db.begin();
      assert.equal(await release(t.c, id), expected);
      await db.commit(t.c);
    }
    assert.equal(await available(), 10);
  });

  it("a release that arrives first leaves a tombstone, so a later reservation is refused", async () => {
    const id = randomUUID();
    const a = await db.begin();
    assert.equal(await release(a.c, id), "tombstoned");
    await db.commit(a.c);
    const b = await db.begin();
    assert.equal(await reserve(b.c, id, LINE), "cancelled");
    await db.commit(b.c);
    assert.equal(await available(), 10);
  });

  it("race: release commits while a reservation is in flight, and no stock leaks", async () => {
    // The bug the bench found: release inserts its tombstone (uncommitted),
    // reserve starts, then release commits. Before the fix, reserve took
    // stock and its reservation insert silently did nothing.
    const id = randomUUID();
    const rel = await db.begin();
    assert.equal(await release(rel.c, id), "tombstoned");
    const res = await db.begin();
    const reserving = reserve(res.c, id, LINE);
    await db.untilBlocked(res.pid); // reserve waits on the tombstone's key
    await db.commit(rel.c);
    assert.equal(await reserving, "cancelled");
    await db.commit(res.c);
    assert.equal(await available(), 10, "no stock may be held for a cancelled order");
  });

  it("race: a reservation commits while a release is in flight, and the release still returns the stock", async () => {
    const id = randomUUID();
    const res = await db.begin();
    assert.equal(await reserve(res.c, id, LINE), "reserved");
    const rel = await db.begin();
    const releasing = release(rel.c, id);
    await db.untilBlocked(rel.pid); // the tombstone insert waits on the reservation's key
    await db.commit(res.c);
    assert.equal(await releasing, "released");
    await db.commit(rel.c);
    assert.equal(await available(), 10, "the reservation that won the race must still be compensated");
    assert.equal((await reservationOf(id)).released, true);
  });
});
