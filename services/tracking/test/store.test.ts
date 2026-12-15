// Postgres tests for the tracking read model (run by `npm run test:db`).
// They use a throwaway database, tracking_test, created on the fly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Event, EventName } from "@shared/core";
import { applyEvent, ensureDatabase, findForCustomer, initStore, ordersForEmail, projectionStatus, rebuild } from "../src/store.js";

const ADMIN = process.env.ADMIN_DATABASE_URL ?? "postgres://localhost:5432/postgres";
const url = new URL(ADMIN);
url.pathname = "/tracking_test";
const TEST_URL = url.toString();
let pool: pg.Pool;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS tracking_test WITH (FORCE)");
  await admin.end();
  await ensureDatabase(TEST_URL); // also tests: creates a missing database
  pool = new pg.Pool({ connectionString: TEST_URL, max: 20 });
  await initStore(pool);
});

after(async () => {
  await pool?.end();
});

let clock = Date.parse("2026-12-15T10:00:00Z");
function event<K extends EventName>(name: K, orderId: string, payload: Record<string, unknown> = {}): Event {
  clock += 10;
  return { id: randomUUID(), name, orderId, occurredAt: new Date(clock).toISOString(), payload } as unknown as Event;
}
const created = (orderId: string, email = "ana@example.com") =>
  event("order.created", orderId, { customerEmail: email, totalCents: 1000, items: [{ sku: "W", quantity: 1, unitPriceCents: 1000 }] });

test("ensureDatabase is a no-op when the database exists", async () => {
  await ensureDatabase(TEST_URL);
});

test("a duplicate delivery is journaled once", async () => {
  const id = randomUUID();
  const e = created(id);
  assert.equal(await applyEvent(pool, e), true);
  assert.equal(await applyEvent(pool, e), false);
  const v = await findForCustomer(pool, id, "ana@example.com");
  assert.equal(v?.eventsApplied, 1);
});

test("lookup needs the matching email (case and spaces ignored) and a valid id", async () => {
  const id = randomUUID();
  await applyEvent(pool, created(id, "Bo@Example.com"));
  assert.equal((await findForCustomer(pool, id, "  bo@example.COM "))?.orderId, id);
  assert.equal(await findForCustomer(pool, id, "someone@else.com"), null);
  assert.equal(await findForCustomer(pool, "not-a-uuid", "bo@example.com"), null);
  assert.equal(await findForCustomer(pool, randomUUID(), "bo@example.com"), null);
});

test("events for one order applied concurrently all land in the view", async () => {
  const id = randomUUID();
  const evs = [
    created(id),
    event("stock.reserved", id),
    event("payment.completed", id, { amountCents: 1000 }),
    event("shipping.dispatched", id, { trackingNumber: "TRK-C" }),
    event("order.completed", id),
  ];
  // Run the same race many times: without the per-order lock, a transaction
  // folds a journal missing another's event and leaves a stale row.
  for (let round = 0; round < 10; round++) {
    const oid = randomUUID();
    const copy = evs.map((e) => ({ ...e, id: randomUUID(), orderId: oid }));
    await Promise.all(copy.map((e) => applyEvent(pool, e)));
    const v = await findForCustomer(pool, oid, "ana@example.com");
    assert.equal(v?.eventsApplied, 5, `round ${round}`);
    assert.equal(v?.status, "completed");
    assert.equal(v?.trackingNumber, "TRK-C");
  }
});

test("orders for a customer are listed newest first", async () => {
  const email = `list-${randomUUID()}@example.com`;
  const a = randomUUID();
  const b = randomUUID();
  await applyEvent(pool, created(a, email));
  await applyEvent(pool, created(b, email));
  const list = await ordersForEmail(pool, email.toUpperCase(), 10);
  assert.deepEqual(list.map((v) => v.orderId), [b, a]);
});

test("rebuild reproduces the live view exactly", async () => {
  const { rows: beforeRows } = await pool.query("SELECT order_id, view FROM order_view ORDER BY order_id");
  const r = await rebuild(pool);
  assert.notEqual(r, "busy");
  const { rows: afterRows } = await pool.query("SELECT order_id, view FROM order_view ORDER BY order_id");
  assert.deepEqual(afterRows, beforeRows);
  const s = await projectionStatus(pool);
  assert.equal(s.version.rebuildNeeded, false);
  assert.equal(s.orders, afterRows.length);
  assert.ok(s.lastRebuild && s.lastRebuild.orders === afterRows.length);
});

test("rebuild fixes a corrupted row", async () => {
  const id = randomUUID();
  await applyEvent(pool, created(id));
  await applyEvent(pool, event("order.cancelled", id, { reason: "x" }));
  await pool.query("UPDATE order_view SET status = 'completed', view = jsonb_set(view, '{status}', '\"completed\"') WHERE order_id = $1", [id]);
  await rebuild(pool);
  assert.equal((await findForCustomer(pool, id, "ana@example.com"))?.status, "cancelled");
});

test("events applied while a rebuild runs are not lost at the swap", async () => {
  // Seed enough orders that the build takes a little while.
  const seed = Array.from({ length: 300 }, () => randomUUID());
  for (const id of seed) await applyEvent(pool, created(id));
  const during = Array.from({ length: 40 }, () => randomUUID());
  const rebuilding = rebuild(pool, { pageSize: 25 });
  const live = (async () => {
    for (const id of during) {
      await applyEvent(pool, created(id));
      await applyEvent(pool, event("order.completed", id));
    }
  })();
  const [r] = await Promise.all([rebuilding, live]);
  assert.notEqual(r, "busy");
  for (const id of during) {
    const v = await findForCustomer(pool, id, "ana@example.com");
    assert.equal(v?.status, "completed", `order ${id} lost during rebuild`);
    assert.equal(v?.eventsApplied, 2);
  }
});

test("only one rebuild runs at a time", async () => {
  const results = await Promise.all([rebuild(pool, { pageSize: 10 }), rebuild(pool, { pageSize: 10 })]);
  assert.equal(results.filter((r) => r === "busy").length, 1);
  // The swap renames constraints and indexes back, so a third rebuild still works.
  assert.notEqual(await rebuild(pool), "busy");
});

test("a new fold version triggers a rebuild on start", async () => {
  await pool.query("UPDATE projection_state SET version = 0");
  const { rebuilt } = await initStore(pool);
  assert.ok(rebuilt && rebuilt !== "busy");
  assert.equal((await projectionStatus(pool)).version.rebuildNeeded, false);
  assert.equal((await initStore(pool)).rebuilt, null);
});
