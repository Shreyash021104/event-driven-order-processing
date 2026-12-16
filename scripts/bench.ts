// Load test + correctness check for a running system: `npm run bench`.
//
// 1. Seeds a SKU that belongs to this run only, so stock accounting is exact.
// 2. Places a mix of orders (happy, card declined, shipping fails, customer
//    cancels mid-saga) at a chosen client concurrency, and re-delivers some
//    order.created events a second time (same event id) to prove idempotency
//    under load.
// 3. Waits until every saga has finished, then measures throughput and
//    end-to-end and per-step latency from the services' own timestamps.
// 4. Checks the saga invariants across all five databases (scripts/bench/lib.ts)
//    until they hold or the timeout passes, and exits 1 if any is broken.
//    If the tracking service is running (TRACKING_URL, default
//    http://localhost:4100), also checks that its event-built read model tells
//    customers the same story as the services' own databases.
//
// Needs the services running (npm run dev or docker compose) and direct
// access to their databases, like npm run test:saga. It writes only its own
// rows: one stock row for its SKU, plus the orders it places.

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { connect as pgConnect } from "./_pg.js";
import { authFetch as fetch } from "./_auth.js";
import { connect as busConnect, closeBus, publishEvent, type Event } from "@shared/core";
import {
  USAGE,
  checkInvariants,
  checkTrackingView,
  faultsFor,
  parseArgs,
  planOrders,
  renderMarkdown,
  stepLatencies,
  summarize,
  type BenchOptions,
  type BenchResult,
  type InvariantResult,
  type Kind,
  type OrderFacts,
  type PlannedOrder,
  type TrackingFacts,
} from "./bench/lib.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNIT_PRICE_CENTS = 1000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

interface Placed {
  plan: PlannedOrder;
  id: string;
  cancelStatus: number | null;
}

async function main(): Promise<number> {
  let opts: BenchOptions | "help";
  try {
    opts = parseArgs(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`bench: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (opts === "help") {
    console.log(USAGE);
    return 0;
  }
  const o = opts;

  const health = await fetch(`${o.orderUrl}/health`).catch(() => null);
  if (!health?.ok) {
    console.error(`bench: the order service is not answering at ${o.orderUrl}/health. Start it with npm run dev (or docker compose up).`);
    return 2;
  }

  const db = {
    orders: pgConnect("orders_svc"),
    inventory: pgConnect("inventory_svc"),
    payment: pgConnect("payment_svc"),
    shipping: pgConnect("shipping_svc"),
  };
  const trackingUrl = process.env.TRACKING_URL ?? "http://localhost:4100";
  const trackingUp = (await fetch(`${trackingUrl}/health`).catch(() => null))?.ok === true;
  const tracking = trackingUp ? pgConnect("tracking_svc") : null;
  if (!trackingUp) console.error(`bench: tracking service not answering at ${trackingUrl}/health; skipping the read model check`);
  try {
    return await run(o, db, tracking);
  } finally {
    await Promise.all([...Object.values(db), ...(tracking ? [tracking] : [])].map((p) => p.end().catch(() => {})));
    await closeBus();
  }
}

async function run(
  o: BenchOptions,
  db: Record<"orders" | "inventory" | "payment" | "shipping", ReturnType<typeof pgConnect>>,
  tracking: ReturnType<typeof pgConnect> | null
): Promise<number> {
  const runId = randomBytes(4).toString("hex");
  const sku = `BENCH-${runId}`;
  const email = `bench+${runId}@example.com`;
  const startedAt = new Date().toISOString();
  const plan = planOrders(o);
  const stockLimited = o.stock < o.orders * o.quantity;

  await db.inventory.query("INSERT INTO stock (sku, available) VALUES ($1, $2)", [sku, o.stock]);
  if (plan.some((p) => p.duplicate)) await busConnect();

  console.error(
    `bench ${runId}: placing ${o.orders} orders at concurrency ${o.concurrency} against ${o.orderUrl}` +
      (stockLimited ? ` (only ${o.stock} unit(s) for ${o.orders * o.quantity} wanted: oversell test)` : "")
  );

  // ---- place ----
  const placed: Placed[] = [];
  let rejected = 0;
  let duplicatesSent = 0;
  let nextIndex = 0;
  const placeStart = Date.now();

  async function placeOne(p: PlannedOrder): Promise<void> {
    const body: Record<string, unknown> = {
      customerEmail: email,
      items: [{ sku, quantity: o.quantity, unitPriceCents: UNIT_PRICE_CENTS }],
    };
    const faults = faultsFor(p.kind);
    if (faults) body.faults = faults;
    const res = await fetch(`${o.orderUrl}/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!res || res.status !== 201) {
      rejected++;
      return;
    }
    const { id } = (await res.json()) as { id: string };
    const entry: Placed = { plan: p, id, cancelStatus: null };
    placed.push(entry);

    if (p.duplicate) {
      // Deliver the very same order.created (same event id) a second time,
      // straight from the order service's outbox: the inventory consumer must
      // reserve stock once, not twice.
      const { rows } = await db.orders.query<{ event: Event }>(
        "SELECT event FROM outbox WHERE event->>'orderId' = $1 AND event->>'name' = 'order.created' LIMIT 1",
        [id]
      );
      if (rows[0]) {
        publishEvent(rows[0].event);
        duplicatesSent++;
      }
    }

    if (p.kind === "cancel") {
      await sleep(p.cancelAfterMs);
      const c = await fetch(`${o.orderUrl}/orders/${id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: `bench ${runId}` }),
      }).catch(() => null);
      entry.cancelStatus = c ? c.status : null;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(o.concurrency, plan.length) }, async () => {
      while (nextIndex < plan.length) await placeOne(plan[nextIndex++]);
    })
  );
  const placeMs = Date.now() - placeStart;
  const ids = placed.map((p) => p.id);
  const kindOf = new Map(placed.map((p) => [p.id, p]));
  console.error(`bench ${runId}: placed ${placed.length} in ${placeMs} ms${rejected ? `, ${rejected} rejected` : ""}; waiting for sagas to finish`);

  // ---- wait for every saga to finish ----
  const deadline = Date.now() + o.timeoutSeconds * 1000;
  type OrderRow = { id: string; status: string; failed_step: string | null; failure_reason: string | null; total_cents: number; created_at: Date; updated_at: Date };
  let rows: OrderRow[] = [];
  for (;;) {
    rows = (
      await db.orders.query<OrderRow>(
        "SELECT id, status, failed_step, failure_reason, total_cents, created_at, updated_at FROM orders WHERE id = ANY($1::uuid[])",
        [ids]
      )
    ).rows;
    const open = rows.filter((r) => !TERMINAL.has(r.status)).length;
    if (open === 0 || Date.now() > deadline) break;
    await sleep(200);
  }
  const allFinishedAt = Date.now();

  // ---- settle: compensations are asynchronous, so re-check until they hold ----
  let invariants: InvariantResult[] = [];
  let settleMs: number | null = null;
  let facts: OrderFacts[] = [];
  for (;;) {
    facts = await gatherFacts(db, ids, kindOf, o.quantity);
    const { rows: s } = await db.inventory.query<{ available: number }>("SELECT available FROM stock WHERE sku = $1", [sku]);
    invariants = checkInvariants(facts, { seeded: o.stock, available: s[0]?.available ?? Number.NaN }, stockLimited);
    if (tracking) invariants.push(checkTrackingView(facts, await trackingViews(tracking, ids)));
    const consistent = invariants.filter((i) => i.kind === "consistency").every((i) => i.ok);
    if (consistent) {
      settleMs = Date.now() - allFinishedAt;
      break;
    }
    if (Date.now() > deadline) break;
    await sleep(250);
  }

  // ---- measure ----
  const finished = rows.filter((r) => TERMINAL.has(r.status));
  const e2e = finished.map((r) => r.updated_at.getTime() - r.created_at.getTime());
  const e2eCompleted = finished.filter((r) => r.status === "completed").map((r) => r.updated_at.getTime() - r.created_at.getTime());
  const firstCreated = Math.min(...rows.map((r) => r.created_at.getTime()));
  const lastUpdated = Math.max(...finished.map((r) => r.updated_at.getTime()));
  const runWallMs = finished.length ? lastUpdated - firstCreated : 0;
  const { rows: log } = await db.orders.query<{ order_id: string; event_name: string; at: Date }>(
    "SELECT order_id, event_name, at FROM saga_log WHERE order_id = ANY($1::uuid[]) ORDER BY id",
    [ids]
  );

  const outcomes: Record<string, number> = {};
  for (const f of facts) {
    const key = `${f.kind}: ${f.status === "failed" ? `failed@${f.failedStep}` : f.status}`;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }

  const { json: _j, markdown: _m, ...shown } = o;
  const result: BenchResult = {
    startedAt,
    runId,
    sku,
    options: shown,
    placement: { placed: placed.length, rejected, wallMs: placeMs, perSecond: placed.length / Math.max(placeMs / 1000, 0.001) },
    run: { wallMs: runWallMs, finishedPerSecond: finished.length / Math.max(runWallMs / 1000, 0.001) },
    endToEnd: summarize(e2e),
    endToEndCompleted: summarize(e2eCompleted),
    steps: stepLatencies(log.map((l) => ({ orderId: l.order_id, event: l.event_name, atMs: l.at.getTime() }))),
    outcomes,
    duplicatesSent,
    settleMs,
    invariants,
    passed: rejected === 0 && invariants.every((i) => i.ok),
  };
  if (rejected > 0) {
    result.invariants.push({ name: "every order was accepted", kind: "outcome", ok: false, detail: `${rejected} POST /orders request(s) failed`, examples: [] });
  }

  const md = renderMarkdown(result);
  console.log(md);
  if (o.json) await writeFile(o.json, JSON.stringify(result, null, 2) + "\n");
  if (o.markdown) await writeFile(o.markdown, md);
  console.error(result.passed ? `bench ${runId}: all invariants held` : `bench ${runId}: INVARIANTS BROKEN (see table above)`);
  return result.passed ? 0 : 1;
}

/** What the tracking read model shows for each bench order. */
async function trackingViews(tracking: ReturnType<typeof pgConnect>, ids: string[]): Promise<Map<string, TrackingFacts>> {
  const { rows } = await tracking.query<{ order_id: string; view: TrackingFacts }>(
    "SELECT order_id, view FROM order_view WHERE order_id = ANY($1::uuid[])",
    [ids]
  );
  return new Map(rows.map((r) => [r.order_id, r.view]));
}

/** Read each bench order's state from all four databases that hold part of it. */
async function gatherFacts(
  db: Record<"orders" | "inventory" | "payment" | "shipping", ReturnType<typeof pgConnect>>,
  ids: string[],
  placed: Map<string, Placed>,
  quantity: number
): Promise<OrderFacts[]> {
  const [orders, reservations, payments, shipments] = await Promise.all([
    db.orders.query<{ id: string; status: string; failed_step: string | null; failure_reason: string | null; total_cents: number }>(
      "SELECT id, status, failed_step, failure_reason, total_cents FROM orders WHERE id = ANY($1::uuid[])",
      [ids]
    ),
    db.inventory.query<{ order_id: string; released: boolean; units: string }>(
      `SELECT order_id, released, COALESCE((SELECT sum((l->>'quantity')::int) FROM jsonb_array_elements(lines) l), 0)::text AS units
       FROM reservations WHERE order_id = ANY($1::uuid[])`,
      [ids]
    ),
    db.payment.query<{ order_id: string; status: string; amount_cents: number }>(
      "SELECT order_id, status, amount_cents FROM payments WHERE order_id = ANY($1::uuid[])",
      [ids]
    ),
    db.shipping.query<{ order_id: string; status: string }>("SELECT order_id, status FROM shipments WHERE order_id = ANY($1::uuid[])", [ids]),
  ]);
  const res = new Map(reservations.rows.map((r) => [r.order_id, { released: r.released, units: Number(r.units) }]));
  const pay = new Map(payments.rows.map((r) => [r.order_id, { status: r.status, amountCents: r.amount_cents }]));
  const ship = new Map(shipments.rows.map((r) => [r.order_id, r.status]));
  return orders.rows.map((r) => {
    const p = placed.get(r.id)!;
    return {
      id: r.id,
      kind: p.plan.kind as Kind,
      cancelStatus: p.cancelStatus,
      status: r.status,
      failedStep: r.failed_step,
      failureReason: r.failure_reason,
      totalCents: r.total_cents,
      quantity,
      reservation: res.get(r.id) ?? null,
      payment: pay.get(r.id) ?? null,
      shipment: ship.get(r.id) ?? null,
    };
  });
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("bench: failed:", err);
    process.exit(2);
  }
);
