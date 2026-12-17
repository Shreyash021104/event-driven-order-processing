// Integration test for the whole event-driven system. Assumes the five
// services are running (npm run dev) and RabbitMQ + the per-service
// databases are up. Exercises, against ONE running system:
//   1. Happy path        — order reaches 'completed'
//   2. Payment failure    — compensation releases reserved stock
//   3. Shipping failure   — compensation refunds payment AND releases stock
//   4. Idempotency        — a duplicated order.created reserves stock ONCE
//   5. Step deadline      — a hung payment service times out; stock released
//   6. Late answer        — a payment arriving after the timeout is ignored,
//                           and shipping refuses to dispatch it
//   7. Customer cancel    — cancelling a paid order refunds + releases
//   8. Cancel race        — a cancel that overtakes order.created leaves a
//                           tombstone, so the late reservation is refused
//   9. Cancel rules       — cancelling a finished order is a 409
//  10. Input validation   — bad orders are rejected with 400 before the bus
//  11. Partial stock      — a multi-line order with one unavailable line
//                           doesn't leak the other lines' stock
//  12. Live dashboard     — the SSE feed pushes a saga as it runs, resumes
//                           from Last-Event-ID, /stats and timelines agree,
//                           and /dashboard/ is served with a strict CSP
//  13. Dead letters       — a crashing handler parks the message in ITS OWN
//                           dead-letter queue only; it can be inspected,
//                           replayed (processed exactly once) or discarded,
//                           and a replay after the saga gave up is refused
//  14. Order tracking     — the customer read model (tracking service) shows
//                           each order's status, charge, refund and tracking
//                           number from events alone; lookups need the right
//                           email; a rebuild reproduces it exactly
//  15. Operator access    — with OPERATOR_TOKEN set (CI sets it): operator
//                           endpoints on both services refuse anonymous and
//                           wrong-token requests, the dashboard redirects to
//                           sign-in, a session cookie works, a cross-site write
//                           with that cookie is refused, faults are
//                           operator-only, and customer endpoints stay public
//  16. Self-service cancel — a customer cancels their own order from the
//                           tracking page: the tracking service sends
//                           order.cancel_requested, the order service checks
//                           the email and cancels (refund + stock release),
//                           and the page shows the outcome; shipped orders
//                           are refused with a reason
//  17. Alerts + metrics  — a dead letter makes the order service fire a
//                           critical alert, /metrics shows it in Prometheus
//                           format, the signed webhook receives "firing", and
//                           discarding the message resolves it ("resolved")
//
// Scenarios 5-8 need a short step timeout: start the services with
// SAGA_STEP_TIMEOUT_MS=4000 (CI does). With the 30s default they still pass,
// just slowly.
//
// Usage: npm run test:saga

import { connect as pgConnect } from "./_pg.js";
import { authFetch as fetch, operatorToken } from "./_auth.js";
import { connect as busConnect, publishEvent, makeEvent, closeBus, EXCHANGE } from "@shared/core";
import { createServer, type Server } from "node:http";
import { verifySignature } from "../services/order/src/alerts.js";

const ORDER_URL = process.env.ORDER_URL ?? "http://localhost:4000";
const TRACKING_URL = process.env.TRACKING_URL ?? "http://localhost:4100";
const STEP_TIMEOUT_MS = Number(process.env.SAGA_STEP_TIMEOUT_MS ?? 30000);
const TERMINAL = ["completed", "failed", "cancelled"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Alert webhook receiver for scenario 17. When the services were started with
// ALERT_WEBHOOK_URL=http://localhost:<port>/... (CI does), this script listens
// on that port for the whole run, so every alert the suite causes is received.
const HOOK_URL = process.env.ALERT_WEBHOOK_URL ? new URL(process.env.ALERT_WEBHOOK_URL) : null;
const HOOK_SECRET = process.env.ALERT_WEBHOOK_SECRET ?? "";
const hooks: Array<{ at: number; body: any; raw: string; ts?: string; sig?: string }> = [];
function startHookReceiver(): Server | null {
  if (!HOOK_URL || !["localhost", "127.0.0.1"].includes(HOOK_URL.hostname)) return null;
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        /* recorded as null */
      }
      hooks.push({ at: Date.now(), body, raw, ts: req.headers["x-alert-timestamp"] as string, sig: req.headers["x-alert-signature"] as string });
      res.statusCode = 204;
      res.end();
    });
  });
  srv.on("error", (err) => {
    console.error(`cannot start the alert webhook receiver on ${HOOK_URL.host} (${(err as NodeJS.ErrnoException).code}); is something else listening there?`);
    process.exit(1);
  });
  srv.listen(Number(HOOK_URL.port || 80));
  return srv;
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await probe();
    if (v) return v;
    await sleep(250);
  }
  return null;
}

async function json(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(`${ORDER_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function track(body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${TRACKING_URL}/track`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Poll the tracking read model until the order shows `status` (it trails the services slightly). */
async function waitForTracked(orderId: string, email: string, status: string, timeoutMs = 10000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const r = await track({ orderId, email });
    last = r.body;
    if (r.status === 200 && r.body.status === status) return r.body;
    await sleep(200);
  }
  throw new Error(`tracking never showed ${orderId} as ${status} (last: ${JSON.stringify(last)?.slice(0, 200)})`);
}

async function deadCount(queue: string): Promise<number> {
  const { body } = await json("/dead-letters");
  return body.queues.find((q: any) => q.queue === queue).count;
}

/** Wait until a message with this id is parked in <queue>.dead; returns its description. */
async function waitForDeadLetter(queue: string, messageId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { body } = await json(`/dead-letters/${queue}?limit=100`);
    const hit = body?.messages?.find((m: any) => m.messageId === messageId);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error(`message ${messageId} never reached ${queue}.dead`);
}

async function placeOrder(body: unknown): Promise<string> {
  const res = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`create order failed: ${res.status}`);
  return (await res.json()).id;
}

async function getOrder(orderId: string): Promise<{ order: Record<string, any>; sagaLog: Array<{ event_name: string; note: string }> }> {
  const res = await fetch(`${ORDER_URL}/orders/${orderId}`);
  if (!res.ok) throw new Error(`get order failed: ${res.status}`);
  return res.json();
}

async function waitForStatus(orderId: string, timeoutMs = 20000, wanted: string[] = TERMINAL): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let status = "unknown";
  while (Date.now() < deadline) {
    const res = await fetch(`${ORDER_URL}/orders/${orderId}`);
    if (res.ok) {
      status = (await res.json()).order.status as string;
      if (wanted.includes(status)) return status;
    }
    await sleep(300);
  }
  throw new Error(`order ${orderId} never reached ${wanted.join("/")} (last status: ${status})`);
}

async function cancel(orderId: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${ORDER_URL}/orders/${orderId}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "changed my mind" }),
  });
  return { status: res.status, body: await res.json() };
}

type SseFrame = { id?: string; event?: string; data: any };

/** Read Server-Sent Events frames until `until` returns true or timeoutMs passes. */
async function readSse(
  path: string,
  headers: Record<string, string>,
  until: (frames: SseFrame[]) => boolean,
  timeoutMs = 15000,
  onOpen?: () => Promise<void>
): Promise<SseFrame[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const frames: SseFrame[] = [];
  try {
    const res = await fetch(`${ORDER_URL}${path}`, { headers, signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`stream failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let opened = false;
    while (!until(frames)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (raw.startsWith(":")) continue; // heartbeat comment
        const f: SseFrame = { data: null };
        for (const line of raw.split("\n")) {
          if (line.startsWith("id: ")) f.id = line.slice(4);
          else if (line.startsWith("event: ")) f.event = line.slice(7);
          else if (line.startsWith("data: ")) f.data = JSON.parse(line.slice(6));
        }
        frames.push(f);
        if (!opened && f.event === "hello" && onOpen) {
          opened = true;
          await onOpen();
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== "AbortError") throw err;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return frames;
}

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  PASS: ${name}`);
  else {
    console.error(`  FAIL: ${name} ${detail}`);
    failures++;
  }
}

async function main() {
  const hookServer = startHookReceiver();
  const inventory = pgConnect("inventory_svc");
  const payment = pgConnect("payment_svc");
  const shipping = pgConnect("shipping_svc");

  async function stock(sku: string): Promise<number> {
    return Number((await inventory.query("SELECT available FROM stock WHERE sku=$1", [sku])).rows[0].available);
  }

  // --- 1. Happy path ---
  console.log("\n[1] Happy path");
  const before1 = await stock("WIDGET");
  const o1 = await placeOrder({
    customerEmail: "happy@example.com",
    items: [{ sku: "WIDGET", quantity: 3, unitPriceCents: 1000 }],
  });
  check("order completes", (await waitForStatus(o1)) === "completed");
  check("stock decremented by 3", (await stock("WIDGET")) === before1 - 3);

  // --- 2. Payment failure → stock released ---
  console.log("\n[2] Payment failure (compensation: release stock)");
  const before2 = await stock("WIDGET");
  const o2 = await placeOrder({
    customerEmail: "payfail@example.com",
    items: [{ sku: "WIDGET", quantity: 4, unitPriceCents: 1000 }],
    faults: { payment: true },
  });
  check("order fails", (await waitForStatus(o2)) === "failed");
  await new Promise((r) => setTimeout(r, 1500)); // let compensation land
  check("stock restored (net zero change)", (await stock("WIDGET")) === before2, `got ${await stock("WIDGET")}, expected ${before2}`);

  // --- 3. Shipping failure → refund + release ---
  console.log("\n[3] Shipping failure (compensation: refund + release stock)");
  const before3 = await stock("WIDGET");
  const o3 = await placeOrder({
    customerEmail: "shipfail@example.com",
    items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1000 }],
    faults: { shipping: true },
  });
  check("order fails", (await waitForStatus(o3)) === "failed");
  await new Promise((r) => setTimeout(r, 1500));
  check("stock restored", (await stock("WIDGET")) === before3);
  const payRow = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o3]);
  check("payment refunded", payRow.rows[0]?.status === "refunded", `got ${payRow.rows[0]?.status}`);

  // --- 4. Idempotency: duplicate delivery reserves stock only once ---
  console.log("\n[4] Idempotency (duplicate event processed once)");
  await busConnect();
  const before4 = await stock("GADGET");
  // Craft an order.created event and publish it TWICE with the SAME id, as a
  // broker redelivery would. The inventory consumer must dedupe the second.
  const evt = makeEvent("order.created", crypto.randomUUID(), {
    items: [{ sku: "GADGET", quantity: 5, unitPriceCents: 1000 }],
    customerEmail: "dupe@example.com",
    totalCents: 5000,
  });
  publishEvent(evt);
  publishEvent(evt); // duplicate delivery, identical id
  await new Promise((r) => setTimeout(r, 2500));
  check(
    "stock decremented exactly once (not twice)",
    (await stock("GADGET")) === before4 - 5,
    `got ${await stock("GADGET")}, expected ${before4 - 5}`
  );

  // --- 5. Step deadline: a hung payment service ---
  console.log(`\n[5] Step deadline (payment hangs; saga times out after ${STEP_TIMEOUT_MS}ms and compensates)`);
  const before5 = await stock("WIDGET");
  const o5 = await placeOrder({
    customerEmail: "hang@example.com",
    items: [{ sku: "WIDGET", quantity: 6, unitPriceCents: 1000 }],
    faults: { stall: "payment" },
  });
  check("order fails instead of hanging forever", (await waitForStatus(o5, STEP_TIMEOUT_MS + 15000)) === "failed");
  const d5 = await getOrder(o5);
  check("failed_step is payment", d5.order.failed_step === "payment", `got ${d5.order.failed_step}`);
  check("saga log records the timeout", d5.sagaLog.some((l) => l.event_name === "saga.timeout"));
  check("deadline cleared once terminal", d5.order.deadline_at === null);
  await sleep(1500);
  check("stock released", (await stock("WIDGET")) === before5, `got ${await stock("WIDGET")}, expected ${before5}`);
  const pay5 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o5]);
  check("payment tombstoned (a late charge will be refused)", pay5.rows[0]?.status === "cancelled", `got ${pay5.rows[0]?.status}`);

  // --- 6. Late answer after the deadline ---
  console.log("\n[6] Late answer (payment.completed arrives after the timeout)");
  publishEvent(makeEvent("payment.completed", o5, { paymentId: crypto.randomUUID(), amountCents: 6000 }));
  await sleep(2000);
  const d6 = await getOrder(o5);
  check("order stays failed", d6.order.status === "failed", `got ${d6.order.status}`);
  check("saga logs the late payment as ignored", d6.sagaLog.some((l) => l.note.startsWith("late payment ignored")));
  const ship6 = await shipping.query("SELECT status FROM shipments WHERE order_id=$1", [o5]);
  check("shipping refused to dispatch it", ship6.rows[0]?.status === "cancelled", `got ${ship6.rows[0]?.status}`);

  // --- 7. Customer cancels a paid order (shipping hung) ---
  console.log("\n[7] Customer cancel (order is paid, shipping has not answered)");
  const before7 = await stock("GADGET");
  const o7 = await placeOrder({
    customerEmail: "cancel@example.com",
    items: [{ sku: "GADGET", quantity: 2, unitPriceCents: 2500 }],
    faults: { stall: "shipping" },
  });
  await waitForStatus(o7, 10000, ["paid"]);
  const c7 = await cancel(o7);
  check("cancel accepted (202)", c7.status === 202, `got ${c7.status}`);
  check("cancel reports the state it interrupted", c7.body.previousStatus === "paid", `got ${c7.body.previousStatus}`);
  check("order is cancelled", (await getOrder(o7)).order.status === "cancelled");
  await sleep(1500);
  check("stock released", (await stock("GADGET")) === before7, `got ${await stock("GADGET")}, expected ${before7}`);
  const pay7 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o7]);
  check("payment refunded", pay7.rows[0]?.status === "refunded", `got ${pay7.rows[0]?.status}`);
  check("second cancel is a 409", (await cancel(o7)).status === 409);

  // --- 8. Cancel overtakes order.created (tombstone) ---
  console.log("\n[8] Cancel race (cancel lands before inventory handles the order)");
  const before8 = await stock("GIZMO");
  const o8 = await placeOrder({
    customerEmail: "race@example.com",
    items: [{ sku: "GIZMO", quantity: 3, unitPriceCents: 700 }],
    faults: { stall: "inventory" },
  });
  check("cancel accepted", (await cancel(o8)).status === 202);
  await sleep(1500);
  // Simulate the original order.created being redelivered late (new
  // delivery, new event id, no stall fault this time).
  publishEvent(makeEvent("order.created", o8, {
    items: [{ sku: "GIZMO", quantity: 3, unitPriceCents: 700 }],
    customerEmail: "race@example.com",
    totalCents: 2100,
  }));
  await sleep(2000);
  check("late reservation refused (stock untouched)", (await stock("GIZMO")) === before8, `got ${await stock("GIZMO")}, expected ${before8}`);
  check("order stays cancelled", (await getOrder(o8)).order.status === "cancelled");

  // --- 9. Cancel rules ---
  console.log("\n[9] Cancel rules");
  check("cancelling a completed order is a 409", (await cancel(o1)).status === 409);
  check("cancelling an unknown order is a 404", (await cancel(crypto.randomUUID())).status === 404);

  // --- 10. Input validation ---
  console.log("\n[10] Input validation at the edge");
  const beforeGizmo = await stock("GIZMO");
  const bad = await fetch(`${ORDER_URL}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ customerEmail: "x@example.com", items: [{ sku: "GIZMO", quantity: -500, unitPriceCents: 100 }] }),
  });
  check("negative quantity rejected with 400", bad.status === 400, `got ${bad.status}`);
  check("error lists the bad field", JSON.stringify(await bad.json()).includes("quantity"));
  await sleep(500);
  check("stock not minted", (await stock("GIZMO")) === beforeGizmo);
  check("malformed order id is a 404, not a 500", (await fetch(`${ORDER_URL}/orders/not-a-uuid`)).status === 404);
  check("unknown status filter is a 400", (await fetch(`${ORDER_URL}/orders?status=bogus`)).status === 400);
  const failedList = await (await fetch(`${ORDER_URL}/orders?status=cancelled`)).json();
  check("status filter returns only matching orders", failedList.orders.length >= 2 && failedList.orders.every((o: any) => o.status === "cancelled"));

  // --- 11. Partial availability doesn't leak stock ---
  console.log("\n[11] Multi-line order with one unavailable line");
  const before11 = await stock("WIDGET");
  const o11 = await placeOrder({
    customerEmail: "partial@example.com",
    items: [
      { sku: "WIDGET", quantity: 7, unitPriceCents: 100 },
      { sku: "OUT", quantity: 1, unitPriceCents: 100 },
    ],
  });
  check("order fails at inventory", (await waitForStatus(o11)) === "failed");
  check("available lines were not decremented", (await stock("WIDGET")) === before11, `got ${await stock("WIDGET")}, expected ${before11}`);

  // --- 12. Live dashboard: SSE feed, resume, stats, timeline ---
  console.log("\n[12] Live saga feed, stats and dashboard");
  const head = await (await fetch(`${ORDER_URL}/events?latest=1`)).json();
  let o12 = "";
  const live = await readSse(
    `/events/stream?after=${head.next}`,
    {},
    (fs) => fs.some((f) => f.data?.orderId === o12 && f.data?.event === "payment.failed"),
    20000,
    async () => {
      o12 = await placeOrder({
        customerEmail: "live@example.com",
        items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 100 }],
        faults: { payment: true },
      });
    }
  );
  const mine = live.filter((f) => f.event === "saga" && f.data.orderId === o12);
  check("stream opens with a hello frame", live[0]?.event === "hello");
  check(
    "stream pushes the saga as it runs",
    JSON.stringify(mine.map((f) => f.data.event)) === JSON.stringify(["order.created", "stock.reserved", "payment.failed"]),
    JSON.stringify(mine.map((f) => f.data.event))
  );
  check("each frame's SSE id is its saga_log id", mine.every((f) => f.id === f.data.id));
  check("last frame carries the order's failed status", mine[mine.length - 1]?.data.status === "failed");

  const resumed = await readSse(
    "/events/stream",
    { "Last-Event-ID": mine[0]?.id ?? "0" },
    (fs) => fs.filter((f) => f.event === "saga" && f.data.orderId === o12).length >= 2,
    5000
  );
  check(
    "reconnecting with Last-Event-ID replays only what was missed",
    JSON.stringify(resumed.filter((f) => f.event === "saga" && f.data.orderId === o12).map((f) => f.data.event)) ===
      JSON.stringify(["stock.reserved", "payment.failed"])
  );
  check("malformed Last-Event-ID is a 400", (await fetch(`${ORDER_URL}/events/stream`, { headers: { "Last-Event-ID": "abc" } })).status === 400);

  const page = await (await fetch(`${ORDER_URL}/events?after=${head.next}&limit=500`)).json();
  check("JSON feed returns the same transitions", page.events.filter((e: any) => e.orderId === o12).length === 3);
  check("JSON feed next cursor moves forward", BigInt(page.next) >= BigInt(mine[mine.length - 1]?.id ?? "0"));

  const detail12 = await getOrder(o12);
  const timeline = (detail12 as any).timeline as Array<{ event: string; kind: string; sincePlacedMs: number }>;
  check("order detail includes a timeline", Array.isArray(timeline) && timeline.length === 3);
  check("timeline marks the compensating failure", timeline?.[2]?.kind === "compensation");
  check("timeline durations never go backwards", timeline.every((t, i) => i === 0 || t.sincePlacedMs >= timeline[i - 1].sincePlacedMs));

  const stats = await (await fetch(`${ORDER_URL}/stats`)).json();
  const statusSum = Object.values(stats.byStatus as Record<string, number>).reduce((a, b) => a + b, 0);
  check("stats status counts add up to the order total", statusSum === stats.orders && stats.orders > 0);
  check("stats has completion percentiles", stats.completion.count >= 1 && stats.completion.p95Ms >= stats.completion.p50Ms);
  check("stats counted the payment failures", (stats.failuresByStep.payment ?? 0) >= 2);
  check("stats counted the step timeout", stats.timeouts >= 1);
  check("bad stats window is a 400", (await fetch(`${ORDER_URL}/stats?hours=0`)).status === 400);

  const dash = await fetch(`${ORDER_URL}/dashboard/`);
  const csp = dash.headers.get("content-security-policy") ?? "";
  check("dashboard is served", dash.status === 200 && (await dash.text()).includes("Saga dashboard"));
  check("dashboard has a strict CSP (no inline script)", csp.includes("script-src 'self'") && !csp.includes("unsafe-inline"));
  check("dashboard script is served", (await fetch(`${ORDER_URL}/dashboard/dashboard.js`)).status === 200);

  // --- 13. Dead letters: park, inspect, replay, discard ---
  console.log("\n[13] Dead-letter queues (crash, inspect, replay, discard)");
  const sagaDeadBefore = await deadCount("order-saga");

  // a) A bug in inventory (for an event with no order row, so no deadline
  //    interferes): retried, then parked in inventory.dead. Stock untouched.
  const before13 = await stock("GADGET");
  const crashEvt = makeEvent("order.created", crypto.randomUUID(), {
    items: [{ sku: "GADGET", quantity: 2, unitPriceCents: 1000 }],
    customerEmail: "dlq@example.com",
    totalCents: 2000,
    faults: { crash: "inventory" },
  });
  publishEvent(crashEvt);
  const parked = await waitForDeadLetter("inventory", crashEvt.id);
  check("crashing message is parked in inventory.dead", parked.eventName === "order.created" && parked.orderId === crashEvt.orderId);
  check("dead letter says why it failed", /simulated bug in the inventory handler/.test(parked.reason), parked.reason);
  check("dead letter shows it was tried 5 times", parked.attempts === 5, `got ${parked.attempts}`);
  check("a parked message has no effect yet", (await stock("GADGET")) === before13);

  const replay = await json("/dead-letters/inventory/replay", {
    method: "POST",
    body: JSON.stringify({ messageIds: [crashEvt.id] }),
  });
  check("replay accepted", replay.status === 200 && replay.body.replayed.includes(crashEvt.id), JSON.stringify(replay.body));
  await sleep(1500);
  check("replayed message is processed (stock reserved once)", (await stock("GADGET")) === before13 - 2, `got ${await stock("GADGET")}, expected ${before13 - 2}`);
  const after = await json("/dead-letters/inventory?limit=100");
  check("replayed message left the dead-letter queue", !after.body.messages.some((m: any) => m.messageId === crashEvt.id));
  const again = await json("/dead-letters/inventory/replay", { method: "POST", body: JSON.stringify({ messageIds: [crashEvt.id] }) });
  check("replaying it again reports it as not found", again.body.notFound.includes(crashEvt.id) && again.body.replayed.length === 0);

  // b) A real order whose payment handler crashes: the failure lands ONLY in
  //    payment.dead (not in order-saga.dead, which also listens to
  //    stock.reserved), the saga deadline fails the order, and a late replay
  //    is refused by payment's tombstone, so the customer is never charged.
  const o13 = await placeOrder({
    customerEmail: "crash@example.com",
    items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1500 }],
    faults: { crash: "payment" },
  });
  const parkedPayment = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      const { body } = await json("/dead-letters/payment?limit=100");
      const m = body.messages.find((x: any) => x.orderId === o13);
      if (m) return m;
      await sleep(250);
    }
    return null;
  })();
  check("payment's failure is parked in payment.dead", parkedPayment?.eventName === "stock.reserved");
  check("and NOT copied into order-saga.dead", (await deadCount("order-saga")) === sagaDeadBefore, `order-saga.dead went from ${sagaDeadBefore} to ${await deadCount("order-saga")}`);
  check("saga deadline fails the order meanwhile", (await waitForStatus(o13, STEP_TIMEOUT_MS + 15000)) === "failed");
  await sleep(1000);
  const lateReplay = await json("/dead-letters/payment/replay", { method: "POST", body: JSON.stringify({ messageIds: [parkedPayment?.messageId] }) });
  check("late replay accepted by the API", lateReplay.status === 200 && lateReplay.body.replayed.length === 1);
  await sleep(1500);
  const pay13 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o13]);
  check("payment refuses to charge an order the saga gave up on", pay13.rows[0]?.status === "cancelled", `got ${pay13.rows[0]?.status}`);
  const d13 = await getOrder(o13);
  check("order stays failed", d13.order.status === "failed");
  const tl13 = (d13 as any).timeline as Array<{ event: string; kind: string }>;
  check("timeline records the operator's replay", tl13.some((t) => t.event === "dead_letter.replayed" && t.kind === "operator"));

  // c) Discard: an unparseable message and another crashing one are dropped for good.
  const ch = await busConnect();
  ch.publish(EXCHANGE, "inventory.release", Buffer.from("{this is not json"), { messageId: "garbage-" + crypto.randomUUID() });
  const junk = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      const { body } = await json("/dead-letters/inventory?limit=100");
      const m = body.messages.find((x: any) => x.messageId.startsWith("garbage-"));
      if (m) return m;
      await sleep(250);
    }
    return null;
  })();
  check("unparseable message is parked straight away", junk !== null && /^unparseable message/.test(junk.reason) && junk.attempts === 1);
  check("its body is returned as text", junk?.body === "{this is not json" && junk?.event === null);
  // The tracking service also consumes inventory.release, so it parks its own
  // copy in tracking.dead (each queue dead-letters independently). Found by
  // the dead-letter alert (scenario 17); discard that copy too.
  const junkTracking = await waitFor(async () => {
    const { body } = await json("/dead-letters/tracking?limit=100");
    return body.messages.find((x: any) => x.messageId === junk?.messageId);
  }, 10000);
  check("the tracking service's copy is parked in tracking.dead too", junkTracking !== null);
  await json("/dead-letters/tracking/discard", { method: "POST", body: JSON.stringify({ messageIds: [junk?.messageId] }) });
  const disc = await json("/dead-letters/inventory/discard", { method: "POST", body: JSON.stringify({ messageIds: [junk?.messageId] }) });
  check("discard removes it", disc.status === 200 && disc.body.discarded.includes(junk?.messageId));
  const afterDiscard = await json("/dead-letters/inventory?limit=100");
  check("discarded message is gone", !afterDiscard.body.messages.some((m: any) => m.messageId === junk?.messageId));

  // d) Input rules
  check("unknown queue is a 404", (await json("/dead-letters/amq.rabbitmq.log")).status === 404);
  check("replay into an unknown queue is a 404", (await json("/dead-letters/nope/replay", { method: "POST", body: "{}" })).status === 404);
  check("replay without ids is a 400", (await json("/dead-letters/payment/replay", { method: "POST", body: "{}" })).status === 400);
  check("discard does not accept all=true", (await json("/dead-letters/payment/discard", { method: "POST", body: JSON.stringify({ all: true }) })).status === 400);
  check("bad limit is a 400", (await json("/dead-letters/payment?limit=0")).status === 400);

  // --- 14. Order tracking read model ---
  console.log("\n[14] Order tracking (CQRS read model built from events)");
  const email14 = `track-${Date.now()}@example.com`;
  const o14 = await placeOrder({ customerEmail: email14, items: [{ sku: "WIDGET", quantity: 2, unitPriceCents: 1250 }] });
  check("order completes", (await waitForStatus(o14)) === "completed");
  const v14 = await waitForTracked(o14, email14.toUpperCase(), "completed");
  const ship14 = await shipping.query("SELECT tracking_number FROM shipments WHERE order_id=$1", [o14]);
  check("tracking shows the charge payment took", v14.chargedCents === 2500 && v14.money === "$25.00 charged", `got ${v14.chargedCents} / ${v14.money}`);
  check("tracking shows shipping's tracking number", v14.trackingNumber === ship14.rows[0]?.tracking_number, `got ${v14.trackingNumber}`);
  check("tracking lists the items and a five-step history", v14.items[0]?.sku === "WIDGET" && v14.history.length === 5, `got ${v14.history.length}`);
  check("tracking marks it final", v14.final === true && typeof v14.asOf === "string");

  const wrongEmail = await track({ orderId: o14, email: "someone-else@example.com" });
  const unknown = await track({ orderId: crypto.randomUUID(), email: email14 });
  check("wrong email is a 404", wrongEmail.status === 404);
  check("unknown order gives the identical 404", unknown.status === 404 && unknown.body.error === wrongEmail.body.error);
  check("missing email is a 400", (await track({ orderId: o14 })).status === 400);

  const o14c = await placeOrder({
    customerEmail: email14,
    items: [{ sku: "GADGET", quantity: 1, unitPriceCents: 4000 }],
    faults: { stall: "shipping" },
  });
  await waitForStatus(o14c, 10000, ["paid"]);
  check("cancel accepted", (await cancel(o14c)).status === 202);
  const v14c = await waitForTracked(o14c, email14, "cancelled");
  // The refund request can trail the cancel event by a moment.
  const deadlineC = Date.now() + 5000;
  let money14c = v14c.money;
  while (money14c !== "$40.00 charged, refund issued" && Date.now() < deadlineC) {
    await sleep(200);
    money14c = (await track({ orderId: o14c, email: email14 })).body.money;
  }
  check("cancelled order shows the refund", money14c === "$40.00 charged, refund issued", `got ${money14c}`);
  check("cancelled order shows why", v14c.statusReason === "changed my mind", `got ${v14c.statusReason}`);

  const list14 = await fetch(`${TRACKING_URL}/customers/${encodeURIComponent(email14)}/orders`).then((r) => r.json());
  check("customer order list has both, newest first", list14.orders.map((v: any) => v.orderId).join() === [o14c, o14].join());

  const proj = await fetch(`${TRACKING_URL}/projection`).then((r) => r.json());
  check("projection reports version and lag", proj.version.rebuildNeeded === false && proj.lagMs.samples > 0 && proj.lagMs.p50 !== null, JSON.stringify(proj));
  const before14 = (await track({ orderId: o14, email: email14 })).body;
  const rb = await fetch(`${TRACKING_URL}/projection/rebuild`, { method: "POST" });
  const rbBody = await rb.json();
  check("rebuild succeeds", rb.status === 200 && rbBody.orders >= 2, `got ${rb.status} ${JSON.stringify(rbBody)}`);
  const after14 = (await track({ orderId: o14, email: email14 })).body;
  check("rebuild reproduces the view exactly", JSON.stringify(after14) === JSON.stringify(before14));

  const page14 = await fetch(`${TRACKING_URL}/track/`);
  const csp14 = page14.headers.get("content-security-policy") ?? "";
  check("customer page is served with a strict CSP", page14.status === 200 && csp14.includes("script-src 'self'") && !csp14.includes("unsafe"));

  // ---- 15. Operator access ----
  console.log("\n15. Operator access");
  const raw = globalThis.fetch;
  const session = await raw(`${ORDER_URL}/auth/session`).then((r) => r.json());
  if (!operatorToken) {
    check("without OPERATOR_TOKEN the services run open (and say so)", session.mode === "open" && session.authenticated === true, JSON.stringify(session));
    console.log("  (set OPERATOR_TOKEN on the services and this script to run the access checks)");
  } else {
    check("auth mode is token", session.mode === "token" && session.authenticated === false, JSON.stringify(session));
    const anon: Array<[string, string, string?]> = [
      ["GET", "/orders"],
      ["GET", `/orders/${o14}`],
      ["POST", `/orders/${o14}/cancel`, "{}"],
      ["GET", "/events?latest=1"],
      ["GET", "/events/stream"],
      ["GET", "/stats"],
      ["GET", "/dead-letters"],
      ["GET", "/alerts"],
      ["GET", "/metrics"],
      ["POST", "/dead-letters/payment/replay", '{"all":true}'],
    ];
    for (const [method, path, body] of anon) {
      const r = await raw(`${ORDER_URL}${path}`, { method, body, headers: { "Content-Type": "application/json" } });
      check(`anonymous ${method} ${path.replace(o14, ":id")} is 401`, r.status === 401 && (r.headers.get("www-authenticate") ?? "").startsWith("Bearer"), `got ${r.status}`);
      await r.body?.cancel();
    }
    const wrong = await raw(`${ORDER_URL}/stats`, { headers: { Authorization: "Bearer not-the-token-at-all" } });
    check("wrong Bearer token is 401", wrong.status === 401);
    const dash = await raw(`${ORDER_URL}/dashboard/`, { redirect: "manual" });
    check("anonymous dashboard redirects to /login/", dash.status === 302 && dash.headers.get("location") === "/login/", `got ${dash.status}`);
    const loginPage = await raw(`${ORDER_URL}/login/`);
    const loginCsp = loginPage.headers.get("content-security-policy") ?? "";
    check("sign-in page is public with a strict CSP", loginPage.status === 200 && loginCsp.includes("script-src 'self'") && !loginCsp.includes("unsafe"));

    // Customer endpoints stay public.
    const pub = await raw(`${ORDER_URL}/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "anon15@example.com", items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 100 }] }),
    });
    const pubBody = await pub.json();
    check("anonymous customer can still place an order", pub.status === 201 && typeof pubBody.id === "string", `got ${pub.status}`);
    const faulty = await raw(`${ORDER_URL}/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "anon15@example.com", items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 100 }], faults: { stall: "payment" } }),
    });
    check("anonymous fault injection is 403", faulty.status === 403, `got ${faulty.status}`);
    const t15 = await raw(`${TRACKING_URL}/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: o14, email: email14 }),
    });
    check("customer tracking lookup stays public", t15.status === 200, `got ${t15.status}`);

    // Browser sign-in: wrong token, then the right one -> session cookie.
    const badLogin = await raw(`${ORDER_URL}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "wrong-token-123456" }) });
    check("sign-in with a wrong token is 401", badLogin.status === 401);
    const login = await raw(`${ORDER_URL}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: operatorToken }) });
    const setCookie = login.headers.get("set-cookie") ?? "";
    check("sign-in sets an HttpOnly SameSite=Strict cookie", login.status === 200 && /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie), setCookie);
    const cookie = setCookie.split(";")[0];
    const withCookie = await raw(`${ORDER_URL}/stats`, { headers: { Cookie: cookie } });
    check("session cookie opens /stats", withCookie.status === 200);
    const dashCookie = await raw(`${ORDER_URL}/dashboard/`, { headers: { Cookie: cookie }, redirect: "manual" });
    check("session cookie opens the dashboard", dashCookie.status === 200);
    const me = await raw(`${ORDER_URL}/auth/session`, { headers: { Cookie: cookie } }).then((r) => r.json());
    check("/auth/session reports signed in", me.authenticated === true);

    const csrf = await raw(`${ORDER_URL}/orders/${pubBody.id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      body: "{}",
    });
    check("cross-site cancel riding on the cookie is 403", csrf.status === 403, `got ${csrf.status}`);
    const sameSite = await raw(`${ORDER_URL}/orders/${pubBody.id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORDER_URL, "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ reason: "operator cancel in test 15" }),
    });
    check("same-origin cancel with the cookie works", sameSite.status === 202 || sameSite.status === 409, `got ${sameSite.status}`);

    const tamperedCookie = cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    check("a tampered session cookie is 401", (await raw(`${ORDER_URL}/stats`, { headers: { Cookie: tamperedCookie } })).status === 401);
    const logout = await raw(`${ORDER_URL}/auth/logout`, { method: "POST", headers: { Cookie: cookie } });
    check("sign-out clears the cookie", logout.status === 200 && /Max-Age=0/.test(logout.headers.get("set-cookie") ?? ""));

    // Tracking operator endpoints use the same token.
    check("anonymous tracking /projection is 401", (await raw(`${TRACKING_URL}/projection`)).status === 401);
    check("anonymous tracking order history is 401", (await raw(`${TRACKING_URL}/customers/${encodeURIComponent(email14)}/orders`)).status === 401);
    check("anonymous rebuild is 401", (await raw(`${TRACKING_URL}/projection/rebuild`, { method: "POST" })).status === 401);
    check("Bearer token opens tracking /projection", (await fetch(`${TRACKING_URL}/projection`)).status === 200);
  }

  // --- 16. Customer self-service cancel from the tracking page ---
  console.log("\n[16] Customer self-service cancel (tracking page -> order service, over the bus)");
  {
    const customerCancel = async (body: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${TRACKING_URL}/track/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const email16 = "Self.Cancel@example.com";
    const before16 = await stock("GADGET");
    const o16 = await placeOrder({
      customerEmail: email16,
      items: [{ sku: "GADGET", quantity: 1, unitPriceCents: 4200 }],
      faults: { stall: "shipping" },
    });
    await waitForStatus(o16, 10000, ["paid"]);
    const paidView = await waitForTracked(o16, email16, "paid");
    check("tracking offers the cancel button for a paid, unshipped order", paidView.canCancel === true);

    check("cancel with the wrong email is 404", (await customerCancel({ orderId: o16, email: "someone@else.com" })).status === 404);
    check("cancel with a malformed body is 400", (await customerCancel({ orderId: o16, email: "nope" })).status === 400);
    check("cancel with a too-long reason is 400", (await customerCancel({ orderId: o16, email: email16, reason: "x".repeat(201) })).status === 400);
    const cross = await customerCancel({ orderId: o16, email: email16 }, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" });
    check("cross-site cancel request is 403", cross.status === 403, `got ${cross.status}`);

    const c16 = await customerCancel({ orderId: o16, email: "  self.cancel@EXAMPLE.com ", reason: "found it cheaper" });
    check("customer cancel accepted (202)", c16.status === 202 && c16.body?.requested === true, `got ${c16.status} ${JSON.stringify(c16.body)?.slice(0, 200)}`);
    check("page shows the request as pending at once", c16.body?.order?.cancelRequest?.state === "pending" && c16.body?.order?.canCancel === false);
    const again = await customerCancel({ orderId: o16, email: email16 });
    check("a second click is 202 without a new request", again.status === 202 && again.body?.requested === false);

    check("order service cancels the order", (await waitForStatus(o16, 10000, ["cancelled"])) === "cancelled");
    const detail16 = await getOrder(o16);
    check("order service logged the customer request", detail16.sagaLog.some((l) => l.event_name === "order.cancel_requested" && l.note.includes("found it cheaper")));
    check("cancel reason marks it as a customer cancel", String(detail16.order.failure_reason).startsWith("customer: found it cheaper"), String(detail16.order.failure_reason));
    const done16 = await waitForTracked(o16, email16, "cancelled");
    check("tracking shows the request as done", done16.cancelRequest?.state === "done" && done16.canCancel === false, JSON.stringify(done16.cancelRequest));
    await sleep(1500);
    check("stock released", (await stock("GADGET")) === before16, `got ${await stock("GADGET")}, expected ${before16}`);
    const pay16 = await payment.query("SELECT status FROM payments WHERE order_id=$1", [o16]);
    check("payment refunded", pay16.rows[0]?.status === "refunded", `got ${pay16.rows[0]?.status}`);
    const after16 = await track({ orderId: o16, email: email16 });
    check("page shows the refund", after16.body?.money?.includes("refund"), after16.body?.money);
    check("cancelling it again is 409", (await customerCancel({ orderId: o16, email: email16 })).status === 409);

    // Shipped (completed) orders are refused by the tracking service with a reason.
    const email16b = "shipped16@example.com";
    const o16b = await placeOrder({ customerEmail: email16b, items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 900 }] });
    await waitForStatus(o16b);
    await waitForTracked(o16b, email16b, "completed");
    const late = await customerCancel({ orderId: o16b, email: email16b });
    check("cancel of a shipped order is 409 with a reason", late.status === 409 && /shipped/.test(late.body?.error ?? ""), `got ${late.status} ${late.body?.error}`);

    // The order service is the authority: a request that reaches it after the
    // order shipped (the tracking copy was a moment behind) is refused, and
    // the refusal comes back to the customer's page.
    const reqEvent = makeEvent("order.cancel_requested", o16b, { customerEmail: email16b, reason: "raced the shipment" });
    publishEvent(reqEvent);
    let refused: any = null;
    for (let i = 0; i < 50 && refused?.cancelRequest?.state !== "refused"; i++) {
      await sleep(200);
      refused = (await track({ orderId: o16b, email: email16b })).body;
    }
    check("a late request is refused by the order service and shown on the page", refused?.cancelRequest?.state === "refused" && /shipped/.test(refused?.cancelRequest?.refusal ?? ""), JSON.stringify(refused?.cancelRequest));
    check("the shipped order stays completed", (await getOrder(o16b)).order.status === "completed");

    // A forged request with the wrong email never cancels anything.
    const o16c = await placeOrder({ customerEmail: "victim16@example.com", items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 900 }], faults: { stall: "shipping" } });
    await waitForStatus(o16c, 10000, ["paid"]);
    publishEvent(makeEvent("order.cancel_requested", o16c, { customerEmail: "attacker@example.com", reason: "forged" }));
    await sleep(1500);
    const forged = await getOrder(o16c);
    check("a request with the wrong email is refused by the order service", forged.order.status === "paid" && forged.sagaLog.some((l) => l.event_name === "order.cancel_rejected"), forged.order.status);
    await cancel(o16c); // clean up: release its stock
  }

  // --- 17. Alerts and Prometheus metrics ---
  console.log("\n[17] Alerts (dead letter fires, webhook, metrics, resolve)");
  const al17 = await json("/alerts");
  check("GET /alerts answers with rules and webhook status", al17.status === 200 && al17.body.enabled === true && typeof al17.body.rules?.intervalMs === "number", JSON.stringify(al17.body).slice(0, 200));
  const every17 = Number(al17.body.rules?.intervalMs ?? 15000);
  const waitAlert = every17 * 3 + 5000;
  const key17 = "dead_letters:inventory";
  const firingNow = async () => (await json("/alerts")).body.firing.find((a: any) => a.key === key17);

  // Start from an empty inventory.dead, so the alert's episode is ours.
  const leftover = await json("/dead-letters/inventory?limit=100");
  if (leftover.body.messages.length) {
    await json("/dead-letters/inventory/discard", { method: "POST", body: JSON.stringify({ messageIds: leftover.body.messages.map((m: any) => m.messageId) }) });
  }
  check("inventory.dead alert is clear before the test", (await waitFor(async () => !(await firingNow()), waitAlert)) === true);

  const t17 = Date.now();
  const crash17 = makeEvent("order.created", crypto.randomUUID(), {
    items: [{ sku: "GADGET", quantity: 1, unitPriceCents: 100 }],
    customerEmail: "alerts@example.com",
    totalCents: 100,
    faults: { crash: "inventory" },
  });
  publishEvent(crash17);
  await waitForDeadLetter("inventory", crash17.id);
  const fired17 = await waitFor(firingNow, waitAlert);
  check("a dead letter fires a critical alert", fired17?.severity === "critical" && /waiting in inventory\.dead/.test(fired17?.summary ?? ""), JSON.stringify(fired17));

  const m17 = await fetch(`${ORDER_URL}/metrics`);
  const text17 = await m17.text();
  check("GET /metrics is Prometheus text 0.0.4", m17.status === 200 && (m17.headers.get("content-type") ?? "").startsWith("text/plain; version=0.0.4"), `${m17.status} ${m17.headers.get("content-type")}`);
  const sample = (name: string) => Number((text17.match(new RegExp(`^${name.replace(/[{}"=]/g, (c) => "\\" + c)} (\\S+)$`, "m")) ?? [])[1]);
  check("metrics show the dead letter", sample('order_service_dead_letters{queue="inventory"}') >= 1, text17.split("\n").filter((l) => l.includes("dead_letters")).join(" | "));
  check("metrics show the firing alert", sample('order_service_alerts_firing{rule="dead_letters"}') >= 1);
  check("metrics show the broker is up", sample("order_service_broker_up") === 1);
  check("metrics show orders by status", sample('order_service_orders{status="completed"}') >= 1);

  if (hookServer) {
    const hookFor = (status: string) => async () => hooks.find((h) => h.at >= t17 && h.body?.status === status && h.body?.alert?.key === key17);
    const hf = await waitFor(hookFor("firing"), 20000);
    check("the webhook receives the firing alert as a Slack-style message", typeof hf?.body?.text === "string" && hf.body.text.startsWith("[FIRING critical] Dead letters:"), JSON.stringify(hf?.body));
    if (HOOK_SECRET) check("the webhook request is signed", !!hf && verifySignature(HOOK_SECRET, hf.ts, hf.raw, hf.sig));
  } else {
    console.log("  (set ALERT_WEBHOOK_URL=http://localhost:<port>/hook on the services and this script to check webhook delivery)");
  }

  const dead17 = await json("/dead-letters/inventory?limit=100");
  await json("/dead-letters/inventory/discard", { method: "POST", body: JSON.stringify({ messageIds: dead17.body.messages.map((m: any) => m.messageId) }) });
  check("discarding the dead letter resolves the alert", (await waitFor(async () => !(await firingNow()), waitAlert)) === true);
  const recent17 = (await json("/alerts")).body.recent as Array<{ key: string; status: string }>;
  check("the resolve is in the notification history", recent17.some((n) => n.key === key17 && n.status === "resolved"));
  if (hookServer) {
    const hr = await waitFor(async () => hooks.find((h) => h.at >= t17 && h.body?.status === "resolved" && h.body?.alert?.key === key17), 20000);
    check("the webhook receives the resolve", typeof hr?.body?.text === "string" && hr.body.text.startsWith("[RESOLVED] Dead letters"), JSON.stringify(hr?.body));
  }
  hookServer?.close();

  await inventory.end();
  await payment.end();
  await shipping.end();
  await closeBus();

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll saga + idempotency checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
