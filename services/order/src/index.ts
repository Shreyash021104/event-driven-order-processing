import express from "express";
import {
  createPool,
  enqueue,
  initTracing,
  startOutboxRelay,
  subscribe,
  getTracer,
  type OrderLine,
} from "@shared/core";
import { context, trace } from "@opentelemetry/api";
import { ORDER_DDL } from "./schema.js";
import { makeSagaHandler } from "./saga.js";

initTracing("order-service");
const pool = createPool(process.env.DATABASE_URL);

async function main() {
  await pool.query(ORDER_DDL);
  startOutboxRelay(pool);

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
    const { items, customerEmail, faults } = req.body ?? {};
    if (!Array.isArray(items) || items.length === 0 || typeof customerEmail !== "string") {
      res.status(400).json({ error: "items[] and customerEmail are required" });
      return;
    }
    const lines = items as OrderLine[];
    const totalCents = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);

    // Start a root span for the whole order so every downstream service's
    // work stitches under one trace.
    const span = getTracer().startSpan("create-order");
    await context.with(trace.setSpan(context.active(), span), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO orders (customer_email, items, total_cents, status)
           VALUES ($1, $2, $3, 'pending') RETURNING id`,
          [customerEmail, JSON.stringify(lines), totalCents]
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
          faults: faults && typeof faults === "object" ? faults : undefined,
        });
        await client.query("COMMIT");
        res.status(201).json({ id: orderId, status: "pending", totalCents });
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
    const { rows } = await pool.query(
      "SELECT id, customer_email, items, total_cents, status, failed_step, failure_reason, created_at, updated_at FROM orders WHERE id = $1",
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

  app.get("/orders", async (_req, res) => {
    const { rows } = await pool.query(
      "SELECT id, customer_email, total_cents, status, failed_step, created_at FROM orders ORDER BY created_at DESC LIMIT 50"
    );
    res.json({ orders: rows });
  });

  const port = Number(process.env.PORT ?? 4000);
  app.listen(port, () => console.log(`[order] HTTP + saga on :${port}`));
}

main().catch((err) => {
  console.error("[order] fatal:", err);
  process.exit(1);
});
