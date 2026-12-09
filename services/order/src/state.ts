/**
 * The order's saga state machine, as pure functions so it can be unit tested
 * without a database or broker.
 *
 *   pending -> stock_reserved -> paid -> completed
 *   any non-terminal state -> failed     (a step failed or missed its deadline)
 *   any non-terminal state -> cancelled  (the customer cancelled)
 *
 * Two rules matter once deadlines and cancellation exist:
 *
 * 1. Terminal states are final. A step that answers AFTER its deadline (or
 *    after the customer cancelled) must not resurrect the order, so a late
 *    "payment.completed" on a failed order is logged and ignored. The
 *    compensations already sent cover whatever that late step did.
 * 2. Forward progress is monotonic. With retries, the saga can see events out
 *    of order; a status only ever moves forward, never back.
 */

export type OrderStatus = "pending" | "stock_reserved" | "paid" | "completed" | "failed" | "cancelled";

export const TERMINAL: ReadonlySet<OrderStatus> = new Set(["completed", "failed", "cancelled"]);

const RANK: Record<OrderStatus, number> = {
  pending: 0,
  stock_reserved: 1,
  paid: 2,
  completed: 3,
  failed: 99,
  cancelled: 99,
};

export function isTerminal(status: string): boolean {
  return TERMINAL.has(status as OrderStatus);
}

/** Should a forward event move the order from `current` to `next`? */
export function canAdvance(current: string, next: OrderStatus): boolean {
  if (isTerminal(current)) return false;
  return RANK[next] > (RANK[current as OrderStatus] ?? -1);
}

/** Which participant the saga is waiting on, given where the order is. */
export function stepAwaited(status: string): "inventory" | "payment" | "shipping" | null {
  switch (status) {
    case "pending":
      return "inventory";
    case "stock_reserved":
      return "payment";
    case "paid":
      return "shipping";
    default:
      return null;
  }
}

/**
 * Compensations to send when the saga gives up on an order WITHOUT knowing
 * what downstream services actually did (a deadline passed, or the customer
 * cancelled). A hung service may still be holding the event, so "nothing
 * happened yet" is not knowable. We therefore send every compensation whose
 * forward step could have run or could still run. Each participant makes its
 * compensation idempotent and records a tombstone when there was nothing to
 * undo, so a forward step arriving later is refused instead of leaking
 * stock or money.
 */
export function compensationsForAbort(status: string): Array<"shipping.cancel" | "payment.refund" | "inventory.release"> {
  // Reverse order of the forward path. Every non-terminal state could have a
  // late forward step in flight, so all three are sent; the list is still
  // derived from the status so a future step only needs adding here.
  if (isTerminal(status)) return [];
  return ["shipping.cancel", "payment.refund", "inventory.release"];
}
