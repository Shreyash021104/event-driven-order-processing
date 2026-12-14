import express from "express";
import {
  DeadLetterOps,
  MAX_SCAN,
  SERVICE_QUEUES,
  isServiceQueue,
  createPool,
  enqueue,
  env,
  initTracing,
  isUuid,
  startOutboxRelay,
  subscribe,
  getTracer,
  validateOrderRequest,
} from "@shared/core";
import { context, trace } from "@opentelemetry/api";
import { ORDER_DDL } from "./schema.js";
import { abortSaga, lockOrder, makeSagaHandler } from "./saga.js";
import { isTerminal } from "./state.js";
import { startDeadlineWatchdog } from "./watchdog.js";
import { buildTimeline, cursorMax, parseCursor } from "./feed.js";
import { LiveFeed, fetchFeedAfter, fetchFeedLatest } from "./live.js";
import { parseWindowHours, sagaStats } from "./stats.js";
import { fileURLToPath } from "node:url";

const STATUSES = ["pending", "stock_reserved", "paid", "completed", "failed", "cancelled"];

initTracing("order-service");
const pool = createPool(process.env.DATABASE_URL);
// The dashboard is a demo and operator tool: it shows customer emails, can
// place and cancel orders, and can replay or discard dead letters. On by
// default for local use; set DASHBOARD_ENABLED=false wherever the order
// service is reachable by strangers (this also turns off /dead-letters).
const dashboardEnabled = process.env.DASHBOARD_ENABLED !== "false";
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));

async function main() {
  await pool.query(ORDER_DDL);
  startOutboxRelay(pool);
  startDeadlineWatchdog(pool);
  const feed = new LiveFeed(pool, { maxClients: Number(process.env.FEED_MAX_CLIENTS ?? 100) || 100 });
  await feed.start();

  // The order service tracks saga state + orchestrates compensation. It
  // listens to every event that affects an order's lifecycle.
  await subscribe(
    "order-saga",
    [
      "stock.reserved",
      "stock.failed",
      "payment.completed",
      "payment.failed",
      "shipping.dispatched",
      "shipping.failed",
    ],
    makeSagaHandler(pool)
  );

  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) =>
    res.json({ ok: true, service: "order", liveFeed: feed.isListening, feedClients: feed.clientCount })
  );

  // --- Live saga dashboard -------------------------------------------------
  // Static files only (no inline script), served with a strict CSP so any
  // customer-supplied text the page shows (emails, cancel reasons) can never
  // run as code even if a rendering bug slipped in.
  if (dashboardEnabled) {
    app.get("/", (_req, res) => res.redirect(302, "/dashboard/"));
    app.use(
      "/dashboard",
      (_req, res, next) => {
        res.set({
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        next();
      },
      express.static(PUBLIC_DIR, { index: "dashboard.html", fallthrough: false })
    );
  }

  // --- Dead-letter queues ---------------------------------------------------
  // Messages a service failed MAX_ATTEMPTS times wait in <queue>.dead. These
  // endpoints show how many, what they are and why they failed, and let an
  // operator replay them (after fixing the cause) or discard them.
  if (dashboardEnabled) {
    const deadLetters = new DeadLetterOps();
    // Record operator actions in each affected order's saga log, so the
    // timeline and live feed show that a message was replayed or discarded.
    // Messages for orders this service does not know about are skipped.
    const logOperatorAction = async (
      action: "replayed" | "discarded",
      queue: string,
      messages: Array<{ eventName: string | null; orderId: string | null }>
    ) => {
      for (const m of messages) {
        if (!m.orderId || !isUuid(m.orderId)) continue;
        await pool
          .query(
            `INSERT INTO saga_log (order_id, event_name, note)
             SELECT id, $2, $3 FROM orders WHERE id = $1`,
            [
              m.orderId,
              `dead_letter.${action}`,
              action === "replayed"
                ? `${m.eventName ?? "message"} replayed to ${queue} by an operator`
                : `${m.eventName ?? "message"} discarded from ${queue}.dead by an operator`,
            ]
          )
          .catch((err) => console.error("[order] could not log dead-letter action:", err));
      }
    };
    const unknownQueue = (res: express.Response) =>
      res.status(404).json({ error: `unknown queue; expected one of: ${SERVICE_QUEUES.join(", ")}` });

    app.get("/dead-letters", async (_req, res) => {
      try {
        const queues = await deadLetters.summary();
        res.json({ queues, total: queues.reduce((n, q) => n + (q.count ?? 0), 0) });
      } catch (err) {
        console.error("[order] dead-letter summary failed:", err);
        res.status(503).json({ error: "message broker unavailable" });
      }
    });

    app.get("/dead-letters/:queue", async (req, res) => {
      if (!isServiceQueue(req.params.queue)) return void unknownQueue(res);
      const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.status(400).json({ error: "limit must be an integer from 1 to 100" });
        return;
      }
      try {
        res.json({ queue: req.params.queue, ...(await deadLetters.peek(req.params.queue, limit)) });
      } catch (err) {
        console.error("[order] dead-letter peek failed:", err);
        res.status(503).json({ error: "message broker unavailable" });
      }
    });

    // Body: { "messageIds": ["<id>", ...] } or { "all": true } (replay only).
    const parseSelection = (body: unknown, allowAll: boolean): string[] | "all" | string => {
      const b = (body ?? {}) as Record<string, unknown>;
      if (allowAll && b.all === true && b.messageIds === undefined) return "all";
      const ids = b.messageIds;
      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > 100 ||
        !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 100)
      ) {
        return allowAll
          ? 'send {"messageIds": [1 to 100 message ids]} or {"all": true}'
          : 'send {"messageIds": [1 to 100 message ids]}';
      }
      return ids as string[];
    };

    app.post("/dead-letters/:queue/replay", async (req, res) => {
      if (!isServiceQueue(req.params.queue)) return void unknownQueue(res);
      const sel = parseSelection(req.body, true);
      if (typeof sel === "string" && sel !== "all") {
        res.status(400).json({ error: sel });
        return;
      }
      try {
        const result = await deadLetters.replay(req.params.queue, sel);
        console.log(`[order] replayed ${result.replayed.length} dead letter(s) to ${req.params.queue}`);
        await logOperatorAction("replayed", req.params.queue, result.messages);
        res.json({ queue: req.params.queue, ...result, maxPerRequest: MAX_SCAN });
      } catch (err) {
        console.error("[order] dead-letter replay failed:", err);
        res.status(503).json({ error: "replay failed; nothing was removed from the dead-letter queue" });
      }
    });

    app.post("/dead-letters/:queue/discard", async (req, res) => {
      if (!isServiceQueue(req.params.queue)) return void unknownQueue(res);
      const sel = parseSelection(req.body, false);
      if (typeof sel === "string") {
        res.status(400).json({ error: sel });
        return;
      }
      try {
        const result = await deadLetters.discard(req.params.queue, sel);
        console.log(`[order] discarded ${result.discarded.length} dead letter(s) from ${req.params.queue}`);
        await logOperatorAction("discarded", req.params.queue, result.messages);
        res.json({ queue: req.params.queue, ...result });
      } catch (err) {
        console.error("[order] dead-letter discard failed:", err);
        res.status(503).json({ error: "message broker unavailable" });
      }
    });
  }

  // Saga transitions as a pollable JSON feed: GET /events?after=<id>&limit=<n>,
  // or GET /events?latest=<n> for the newest n. `next` is the cursor to pass
  // as `after` (or to /events/stream) to continue from there.
  app.get("/events", async (req, res) => {
    if (req.query.latest !== undefined) {
      const latest = Number(req.query.latest);
      if (!Number.isInteger(latest) || latest < 1 || latest > 500) {
        res.status(400).json({ error: "latest must be an integer from 1 to 500" });
        return;
      }
      const events = await fetchFeedLatest(pool, latest);
      res.json({ events, next: events.reduce((acc, e) => cursorMax(acc, e.id), "0") });
      return;
    }
    const cursor = parseCursor(req.query.after);
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (cursor === null || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      res.status(400).json({ error: "after must be a non-negative integer id and limit an integer from 1 to 500" });
      return;
    }
    const events = await fetchFeedAfter(pool, cursor, limit);
    const next = events.reduce((acc, e) => cursorMax(acc, e.id), cursor);
    res.json({ events, next });
  });

  // The same feed pushed live as Server-Sent Events. Browsers reconnect on
  // their own and send Last-Event-ID, so they get what they missed.
  app.get("/events/stream", async (req, res) => {
    const cursor = parseCursor(req.get("Last-Event-ID") ?? req.query.after);
    if (cursor === null) {
      res.status(400).json({ error: "Last-Event-ID / after must be a non-negative integer id" });
      return;
    }
    try {
      if ((await feed.attach(res, cursor)) === "full") {
        res.status(503).set("Retry-After", "10").json({ error: "too many live feed connections, try again shortly" });
      }
    } catch (err) {
      console.error("[order] live feed attach failed:", err);
      if (!res.headersSent) res.status(500).json({ error: "live feed unavailable" });
      else res.end();
    }
  });

  // Saga health: state counts, end-to-end completion p50/p95, failures by step,
  // compensations, timeouts and late answers. GET /stats?hours=24
  app.get("/stats", async (req, res) => {
    const hours = parseWindowHours(req.query.hours);
    if (hours === null) {
      res.status(400).json({ error: "hours must be an integer from 1 to 720" });
      return;
    }
    res.json(await sagaStats(pool, hours));
  });

  // Place an order: persist it and enqueue order.created in ONE transaction
  // (outbox), so the order and its kickoff event commit atomically.
  app.post("/orders", async (req, res) => {
    const result = validateOrderRequest(req.body);
    if (!result.ok) {
      res.status(400).json({ error: "invalid order", details: result.errors });
      return;
    }
    const { items: lines, customerEmail, totalCents, faults } = result.value;

    // Start a root span for the whole order so every downstream service's
    // work stitches under one trace.
    const span = getTracer().startSpan("create-order");
    await context.with(trace.setSpan(context.active(), span), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query<{ id: string; deadline_at: Date }>(
          `INSERT INTO orders (customer_email, items, total_cents, status, deadline_at)
           VALUES ($1, $2, $3, 'pending', now() + ($4::int * interval '1 millisecond'))
           RETURNING id, deadline_at`,
          [customerEmail, JSON.stringify(lines), totalCents, env.sagaStepTimeoutMs]
        );
        const orderId = rows[0].id;
        span.setAttribute("order.id", orderId);
        await client.query(
          "INSERT INTO saga_log (order_id, event_name, note) VALUES ($1, 'order.created', 'order placed')",
          [orderId]
        );
        await enqueue(client, "order.created", orderId, {
          items: lines,
          customerEmail,
          totalCents,
          faults,
        });
        await client.query("COMMIT");
        res.status(201).json({ id: orderId, status: "pending", totalCents, deadlineAt: rows[0].deadline_at });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        res.status(500).json({ error: "failed to create order" });
        span.recordException(err as Error);
      } finally {
        client.release();
      }
    });
    span.end();
  });

  app.get("/orders/:id", async (req, res) => {
    if (!isUuid(req.params.id)) {
      res.status(404).json({ error: "order not found" });
      return;
    }
    const { rows } = await pool.query(
      "SELECT id, customer_email, items, total_cents, status, failed_step, failure_reason, deadline_at, created_at, updated_at FROM orders WHERE id = $1",
      [req.params.id]
    );
    if (rows.length === 0) {
      res.status(404).json({ error: "order not found" });
      return;
    }
    const log = await pool.query(
      "SELECT event_name, note, at FROM saga_log WHERE order_id = $1 ORDER BY at",
      [req.params.id]
    );
    res.json({ order: rows[0], sagaLog: log.rows, timeline: buildTimeline(log.rows) });
  });

  // Cancel an in-flight order. Works at any point before it completes: the
  // saga marks it cancelled and sends every compensation (cancel shipping,
  // refund, release stock); each participant undoes what it did, or refuses
  // the step if it hasn't run yet. 409 if the order already finished.
  app.post("/orders/:id/cancel", async (req, res) => {
    if (!isUuid(req.params.id)) {
      res.status(404).json({ error: "order not found" });
      return;
    }
    const rawReason = (req.body ?? {}).reason;
    if (rawReason !== undefined && (typeof rawReason !== "string" || rawReason.length > 200)) {
      res.status(400).json({ error: "reason must be a string of at most 200 characters" });
      return;
    }
    const reason = rawReason?.trim() || "customer request";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const status = await lockOrder(client, req.params.id);
      if (status === null) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "order not found" });
        return;
      }
      if (isTerminal(status)) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: `order is already ${status} and can no longer be cancelled`, status });
        return;
      }
      await abortSaga(client, req.params.id, status, { kind: "cancel", reason });
      await client.query("COMMIT");
      res.status(202).json({ id: req.params.id, status: "cancelled", previousStatus: status });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[order] cancel failed:", err);
      res.status(500).json({ error: "failed to cancel order" });
    } finally {
      client.release();
    }
  });

  app.get("/orders", async (req, res) => {
    const status = req.query.status;
    if (status !== undefined && (typeof status !== "string" || !STATUSES.includes(status))) {
      res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
      return;
    }
    const { rows } = await pool.query(
      `SELECT id, customer_email, total_cents, status, failed_step, deadline_at, created_at FROM orders
       WHERE ($1::text IS NULL OR status = $1)
       ORDER BY created_at DESC LIMIT 50`,
      [status ?? null]
    );
    res.json({ orders: rows });
  });

  const port = Number(process.env.PORT ?? 4000);
  app.listen(port, () =>
    console.log(`[order] HTTP + saga on :${port} (step timeout ${env.sagaStepTimeoutMs}ms)`)
  );
}

main().catch((err) => {
  console.error("[order] fatal:", err);
  process.exit(1);
});
