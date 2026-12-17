import type pg from "pg";
import { enqueue, env, withEventSpan, withIdempotency, type Event } from "@shared/core";
import { canAdvance, compensationsForAbort, isTerminal, stepAwaited, type OrderStatus } from "./state.js";

const CONSUMER = "order-saga";

export async function logTransition(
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
  status: OrderStatus,
  extra: { failedStep?: string; reason?: string } = {}
): Promise<void> {
  // Moving forward restarts the step clock; a terminal state clears it.
  await client.query(
    `UPDATE orders
     SET status = $2, failed_step = $3, failure_reason = $4, updated_at = now(),
         deadline_at = CASE WHEN $5::boolean THEN NULL
                            ELSE now() + ($6::int * interval '1 millisecond') END
     WHERE id = $1`,
    [orderId, status, extra.failedStep ?? null, extra.reason ?? null, isTerminal(status), env.sagaStepTimeoutMs]
  );
}

/** Lock the order row and return its status (null if it doesn't exist). */
export async function lockOrder(client: pg.PoolClient, orderId: string): Promise<string | null> {
  const { rows } = await client.query<{ status: string }>(
    "SELECT status FROM orders WHERE id = $1 FOR UPDATE",
    [orderId]
  );
  return rows[0]?.status ?? null;
}

/**
 * Give up on an in-flight order whose downstream state is UNKNOWN: a step
 * missed its deadline, or the customer cancelled. Must be called inside a
 * transaction that already holds the order's row lock (see lockOrder).
 *
 * Unlike a reported failure (where the saga knows exactly which steps ran),
 * here a hung service may still act on its event later. So every
 * compensation is sent; each participant treats "nothing to undo" as a
 * tombstone that refuses the late forward step. Everything goes through the
 * outbox, so the status change and the compensations commit atomically.
 */
export async function abortSaga(
  client: pg.PoolClient,
  orderId: string,
  currentStatus: string,
  outcome:
    | { kind: "timeout" }
    | { kind: "cancel"; reason: string }
): Promise<void> {
  const compensations = compensationsForAbort(currentStatus);
  if (compensations.length === 0) return; // already terminal; nothing to do

  if (outcome.kind === "timeout") {
    const step = stepAwaited(currentStatus) ?? "unknown";
    const seconds = (env.sagaStepTimeoutMs / 1000).toString();
    const reason = `${step} did not respond within ${seconds}s`;
    await setStatus(client, orderId, "failed", { failedStep: step, reason });
    await logTransition(
      client,
      orderId,
      "saga.timeout",
      `${reason} — compensating: cancel shipping, refund payment, release stock`
    );
    for (const name of compensations) {
      await enqueue(client, name, orderId, { reason: `${step} timed out` });
    }
    await enqueue(client, "order.failed", orderId, { reason, failedStep: step });
  } else {
    await setStatus(client, orderId, "cancelled", { reason: outcome.reason });
    await logTransition(
      client,
      orderId,
      "order.cancelled",
      `cancelled by customer (${outcome.reason}) — compensating: cancel shipping, refund payment, release stock`
    );
    for (const name of compensations) {
      await enqueue(client, name, orderId, { reason: "order cancelled" });
    }
    await enqueue(client, "order.cancelled", orderId, { reason: outcome.reason });
  }
}

/**
 * A customer asked to cancel from the tracking page (the tracking service
 * sent `order.cancel_requested`). This service owns the order, so it makes
 * the decision, inside the caller's transaction and row lock:
 *
 *  - the email must match the one the order was placed with (the tracking
 *    service already checked its copy; this is the authoritative check)
 *  - the order must still be in progress; once it shipped (completed) or
 *    ended another way, the request is refused with the reason
 *  - otherwise it is cancelled exactly like an operator cancel: status
 *    cancelled, every compensation sent, order.cancelled published
 *
 * A refusal is published as `order.cancel_rejected` so the customer's page
 * can say why, instead of waiting forever.
 */
export async function handleCustomerCancel(
  client: pg.PoolClient,
  event: Event,
  current: string | null
): Promise<"cancelled" | "rejected"> {
  const { orderId } = event;
  const p = (event.payload ?? {}) as { customerEmail?: unknown; reason?: unknown };
  const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim().slice(0, 200) : "customer request";
  const reject = async (why: string, status: string) => {
    if (current !== null) {
      await logTransition(client, orderId, "order.cancel_rejected", `customer cancel request refused: ${why}`);
    }
    await enqueue(client, "order.cancel_rejected", orderId, { requestId: event.id, reason: why, status });
    return "rejected" as const;
  };

  if (current === null) return reject("order not found", "unknown");
  const { rows } = await client.query<{ customer_email: string }>("SELECT customer_email FROM orders WHERE id = $1", [orderId]);
  const norm = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");
  if (!norm(p.customerEmail) || norm(p.customerEmail) !== norm(rows[0]?.customer_email)) {
    // Do not say whose order it is; just refuse.
    return reject("the email does not match this order", current);
  }
  if (isTerminal(current)) {
    return reject(current === "completed" ? "the order has already shipped" : `the order is already ${current}`, current);
  }
  await logTransition(client, orderId, "order.cancel_requested", `customer asked to cancel from the tracking page (${reason})`);
  await abortSaga(client, orderId, current, { kind: "cancel", reason: `customer: ${reason}` });
  return "cancelled";
}

/**
 * The saga orchestrator. It doesn't drive the forward path (services chain
 * off each other's events — inventory reacts to order.created, payment to
 * stock.reserved, shipping to payment.completed). Its job is to (a) track
 * the order's saga state as those events arrive, (b) orchestrate
 * *compensation* when a step fails — undoing the steps that already
 * succeeded, in reverse — and (c) ignore answers that arrive after the order
 * already ended (timed out or cancelled).
 *
 * Which compensations a reported failure needs depends on how far the saga got:
 *   stock.failed    -> nothing to undo yet          -> order failed
 *   payment.failed  -> release the reserved stock    -> order failed
 *   shipping.failed -> refund payment + release stock -> order failed
 */
export function makeSagaHandler(pool: pg.Pool) {
  return async (event: Event): Promise<void> => {
    await withEventSpan(`order-saga ${event.name}`, event, async () => {
      await withIdempotency(pool, CONSUMER, event, async (client) => {
        const { orderId } = event;
        // Row lock serialises this handler with the deadline watchdog and the
        // cancel endpoint, so "check status, then change it" can't race.
        const current = await lockOrder(client, orderId);
        if (event.name === "order.cancel_requested") {
          await handleCustomerCancel(client, event, current);
          return;
        }
        if (current === null) return; // not an order this service placed

        const late = async (what: string) =>
          logTransition(client, orderId, event.name, `late ${what} ignored: order already ${current}`);

        switch (event.name) {
          case "stock.reserved":
            if (!canAdvance(current, "stock_reserved")) {
              if (isTerminal(current)) await late("stock reservation");
              break;
            }
            await setStatus(client, orderId, "stock_reserved");
            await logTransition(client, orderId, event.name, "stock reserved");
            break;

          case "payment.completed":
            if (!canAdvance(current, "paid")) {
              if (isTerminal(current)) await late("payment");
              break;
            }
            await setStatus(client, orderId, "paid");
            await logTransition(client, orderId, event.name, "payment captured");
            break;

          case "shipping.dispatched":
            if (!canAdvance(current, "completed")) {
              if (isTerminal(current)) await late("shipment");
              break;
            }
            await setStatus(client, orderId, "completed");
            await logTransition(client, orderId, event.name, "shipped — order complete");
            await enqueue(client, "order.completed", orderId, {});
            break;

          case "stock.failed": {
            if (isTerminal(current)) {
              await late("inventory failure");
              break;
            }
            const reason = (event.payload as { reason: string }).reason;
            await setStatus(client, orderId, "failed", { failedStep: "inventory", reason });
            await logTransition(client, orderId, event.name, `inventory failed: ${reason}`);
            await enqueue(client, "order.failed", orderId, { reason, failedStep: "inventory" });
            break;
          }

          case "payment.failed": {
            if (isTerminal(current)) {
              await late("payment failure");
              break;
            }
            const reason = (event.payload as { reason: string }).reason;
            await setStatus(client, orderId, "failed", { failedStep: "payment", reason });
            await logTransition(client, orderId, event.name, `payment failed: ${reason} — compensating: release stock`);
            // Compensation: stock was reserved, so release it.
            await enqueue(client, "inventory.release", orderId, { reason: "payment failed" });
            await enqueue(client, "order.failed", orderId, { reason, failedStep: "payment" });
            break;
          }

          case "shipping.failed": {
            if (isTerminal(current)) {
              await late("shipping failure");
              break;
            }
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
