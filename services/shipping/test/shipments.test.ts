// Race tests for dispatching vs. recalling a shipment, against a real Postgres.
// Run with: npm run test:db (after npm run migrate).

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { SHIPMENTS_DDL, dispatch, recall } from "../src/shipments.js";
import { dbUrl, raceDb } from "../../../scripts/test/race-helpers.js";

const db = raceDb(dbUrl("shipping_svc"), "shipments_test");
const statusOf = async (orderId: string) =>
  (await db.pool.query<{ status: string }>("SELECT status FROM shipments WHERE order_id = $1", [orderId])).rows[0]?.status ?? null;

before(() => db.setup(SHIPMENTS_DDL));
beforeEach(() => db.pool.query("TRUNCATE shipments"));
after(() => db.teardown());

describe("shipments", () => {
  it("dispatches with a tracking number, then recalls exactly once", async () => {
    const id = randomUUID();
    let t = await db.begin();
    const d = await dispatch(t.c, id);
    assert.equal(d.kind, "dispatched");
    assert.match(d.kind === "dispatched" ? d.trackingNumber : "", /^TRK-[0-9A-F]{8}$/);
    await db.commit(t.c);
    for (const expected of ["recalled", "nothing-to-do"]) {
      t = await db.begin();
      assert.equal(await recall(t.c, id), expected);
      await db.commit(t.c);
    }
    assert.equal(await statusOf(id), "recalled");
  });

  it("a cancel that arrives first leaves a tombstone, so a later dispatch is refused", async () => {
    const id = randomUUID();
    let t = await db.begin();
    assert.equal(await recall(t.c, id), "tombstoned");
    await db.commit(t.c);
    t = await db.begin();
    assert.equal((await dispatch(t.c, id)).kind, "refused");
    await db.commit(t.c);
    assert.equal(await statusOf(id), "cancelled");
  });

  it("race: a dispatch commits while a cancel is in flight, and the shipment is still recalled", async () => {
    // The bug the bench found: a cancelled order whose parcel stayed dispatched.
    const id = randomUUID();
    const disp = await db.begin();
    assert.equal((await dispatch(disp.c, id)).kind, "dispatched");
    const cancel = await db.begin();
    const recalling = recall(cancel.c, id);
    await db.untilBlocked(cancel.pid);
    await db.commit(disp.c);
    assert.equal(await recalling, "recalled");
    await db.commit(cancel.c);
    assert.equal(await statusOf(id), "recalled");
  });

  it("race: a cancel commits while a dispatch is in flight, and nothing ships", async () => {
    const id = randomUUID();
    const cancel = await db.begin();
    assert.equal(await recall(cancel.c, id), "tombstoned");
    const disp = await db.begin();
    const dispatching = dispatch(disp.c, id);
    await db.untilBlocked(disp.pid);
    await db.commit(cancel.c);
    assert.equal((await dispatching).kind, "refused");
    await db.commit(disp.c);
    assert.equal(await statusOf(id), "cancelled");
  });
});
