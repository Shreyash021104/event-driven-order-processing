// Race tests for charging vs. refunding, against a real Postgres.
// Run with: npm run test:db (after npm run migrate).

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { PAYMENTS_DDL, capture, refund } from "../src/ledger.js";
import { dbUrl, raceDb } from "../../../scripts/test/race-helpers.js";

const db = raceDb(dbUrl("payment_svc"), "ledger_test");
const statusOf = async (orderId: string) =>
  (await db.pool.query<{ status: string }>("SELECT status FROM payments WHERE order_id = $1", [orderId])).rows[0]?.status ?? null;

before(() => db.setup(PAYMENTS_DDL));
beforeEach(() => db.pool.query("TRUNCATE payments"));
after(() => db.teardown());

describe("payment ledger", () => {
  it("captures, then refunds exactly once", async () => {
    const id = randomUUID();
    let t = await db.begin();
    assert.equal((await capture(t.c, id, 500)).kind, "captured");
    await db.commit(t.c);
    for (const expected of ["refunded", "nothing-to-do"]) {
      t = await db.begin();
      assert.equal(await refund(t.c, id), expected);
      await db.commit(t.c);
    }
    assert.equal(await statusOf(id), "refunded");
  });

  it("a refund that arrives first leaves a tombstone, so a later charge is refused", async () => {
    const id = randomUUID();
    let t = await db.begin();
    assert.equal(await refund(t.c, id), "tombstoned");
    await db.commit(t.c);
    t = await db.begin();
    assert.equal((await capture(t.c, id, 500)).kind, "refused");
    await db.commit(t.c);
    assert.equal(await statusOf(id), "cancelled");
  });

  it("race: a charge commits while a refund is in flight, and the customer is still refunded", async () => {
    // Before the fix the refund's UPDATE missed the uncommitted charge and
    // its tombstone insert then did nothing: charged for a cancelled order.
    const id = randomUUID();
    const charge = await db.begin();
    assert.equal((await capture(charge.c, id, 500)).kind, "captured");
    const ref = await db.begin();
    const refunding = refund(ref.c, id);
    await db.untilBlocked(ref.pid);
    await db.commit(charge.c);
    assert.equal(await refunding, "refunded");
    await db.commit(ref.c);
    assert.equal(await statusOf(id), "refunded");
  });

  it("race: a refund commits while a charge is in flight, and nothing is captured", async () => {
    const id = randomUUID();
    const ref = await db.begin();
    assert.equal(await refund(ref.c, id), "tombstoned");
    const charge = await db.begin();
    const charging = capture(charge.c, id, 500);
    await db.untilBlocked(charge.pid);
    await db.commit(ref.c);
    assert.equal((await charging).kind, "refused");
    await db.commit(charge.c);
    assert.equal(await statusOf(id), "cancelled");
  });
});
