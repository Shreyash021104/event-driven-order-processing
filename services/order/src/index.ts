import express from "express";
import {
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

const STATUSES = ["pending", "stock_reserved", "paid", "completed", "failed", "cancelled"];

initTracing("order-service");
const pool = createPool(process.env.DATABASE_URL);

async function main() {
  await pool.query(ORDER_DDL);
  startOutboxRelay(pool);
  startDeadlineWatchdog(pool);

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

  app.get("/health", (_req, res) => res.json({ ok: true, service: "order" }));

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
    res.json({ order: rows[0], sagaLog: log.rows });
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
