import type pg from "pg";
import { enqueue, withEventSpan, withIdempotency, type Event } from "@shared/core";

const CONSUMER = "order-saga";

async function logTransition(
  client: pg.PoolClient,
  orderId: string,
  eventName: string,
  note: string
): Promise<void> {
  await client.query(
    "INSERT INTO saga_log (order_id, event_name, note) VALUES ($1, $2, $3)",
    [orderId, eventName, note]
  );
}

async function setStatus(
  client: pg.PoolClient,
  orderId: string,
  status: string,
  extra: { failedStep?: string; reason?: string } = {}
): Promise<void> {
  await client.query(
    `UPDATE orders
     SET status = $2, failed_step = $3, failure_reason = $4, updated_at = now()
     WHERE id = $1`,
    [orderId, status, extra.failedStep ?? null, extra.reason ?? null]
  );
}

/**
 * The saga orchestrator. It doesn't drive the forward path (services chain
 * off each other's events — inventory reacts to order.created, payment to
 * stock.reserved, shipping to payment.completed). Its job is to (a) track
 * the order's saga state as those events arrive, and (b) orchestrate
 * *compensation* when a step fails — undoing the steps that already
 * succeeded, in reverse.
 *
 * Which compensations a failure needs depends on how far the saga got:
 *   stock.failed    -> nothing to undo yet          -> order failed
 *   payment.failed  -> release the reserved stock    -> order failed
 *   shipping.failed -> refund payment + release stock -> order failed
 */
export function makeSagaHandler(pool: pg.Pool) {
  return async (event: Event): Promise<void> => {
    await withEventSpan(`order-saga ${event.name}`, event, async () => {
      await withIdempotency(pool, CONSUMER, event, async (client) => {
        const { orderId } = event;
        switch (event.name) {
          case "stock.reserved":
            await setStatus(client, orderId, "stock_reserved");
            await logTransition(client, orderId, event.name, "stock reserved");
            break;

          case "payment.completed":
            await setStatus(client, orderId, "paid");
            await logTransition(client, orderId, event.name, "payment captured");
            break;

          case "shipping.dispatched":
            await setStatus(client, orderId, "completed");
            await logTransition(client, orderId, event.name, "shipped — order complete");
            await enqueue(client, "order.completed", orderId, {});
            break;

          case "stock.failed": {
            const reason = (event.payload as { reason: string }).reason;
            await setStatus(client, orderId, "failed", { failedStep: "inventory", reason });
            await logTransition(client, orderId, event.name, `inventory failed: ${reason}`);
            await enqueue(client, "order.failed", orderId, { reason, failedStep: "inventory" });
            break;
          }

          case "payment.failed": {
            const reason = (event.payload as { reason: string }).reason;
            await setStatus(client, orderId, "failed", { failedStep: "payment", reason });
            await logTransition(client, orderId, event.name, `payment failed: ${reason} — compensating: release stock`);
            // Compensation: stock was reserved, so release it.
            await enqueue(client, "inventory.release", orderId, { reason: "payment failed" });
            await enqueue(client, "order.failed", orderId, { reason, failedStep: "payment" });
            break;
          }

          case "shipping.failed": {
            const reason = (event.payload as { reason: string }).reason;
            await setStatus(client, orderId, "failed", { failedStep: "shipping", reason });
            await logTransition(client, orderId, event.name, `shipping failed: ${reason} — compensating: refund + release stock`);
            // Compensation: payment captured AND stock reserved, undo both.
            await enqueue(client, "payment.refund", orderId, { reason: "shipping failed" });
            await enqueue(client, "inventory.release", orderId, { reason: "shipping failed" });
            await enqueue(client, "order.failed", orderId, { reason, failedStep: "shipping" });
            break;
          }

          default:
            break;
        }
      });
    });
  };
}
