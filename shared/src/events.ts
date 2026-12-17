// The event contract shared across all services. Every message on the bus
// is an Event<T> — a typed envelope with an id (for idempotency), the event
// name (used as the RabbitMQ routing key), the originating order it belongs
// to, and a trace context (for distributed tracing across services).

export const EXCHANGE = "orders.events";

// Every event type that flows through the system, as routing keys.
export type EventName =
  | "order.created"
  | "stock.reserved"
  | "stock.failed"
  | "payment.completed"
  | "payment.failed"
  | "shipping.dispatched"
  | "shipping.failed"
  | "order.completed"
  | "order.failed"
  | "order.cancelled"
  // Customer self-service cancel (a command and its refusal). The tracking
  // service sends the request; the order service, which owns the order,
  // decides. If it can cancel, the usual order.cancelled follows.
  | "order.cancel_requested"
  | "order.cancel_rejected"
  // Compensating (rollback) events, emitted by the saga on failure:
  | "inventory.release"
  | "payment.refund"
  | "shipping.cancel";

export interface OrderLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

// Per-order fault injection, threaded through the forward events so a single
// running system can demonstrate any saga path on demand (rather than
// restarting services with global fail flags). Purely a demo/test affordance.
export interface Faults {
  payment?: boolean;
  shipping?: boolean;
  // Simulate a HUNG participant: the named service receives its event but
  // never answers (no success, no failure). Used to demo and test saga step
  // deadlines, which are the only thing that can rescue such an order.
  stall?: StallableStep;
  // Simulate a BUG in the named service: its handler throws on every
  // delivery until the message is dead-lettered, and succeeds once an
  // operator replays it (standing in for "we deployed the fix, now replay").
  // Used to demo and test dead-letter inspection and replay.
  crash?: StallableStep;
}

export type StallableStep = "inventory" | "payment" | "shipping";

export interface EventPayloads {
  "order.created": { items: OrderLine[]; customerEmail: string; totalCents: number; faults?: Faults };
  // amountCents rides along so the payment service can charge the right
  // total without querying another service's database; faults are forwarded
  // so downstream services can honor per-order fault injection.
  "stock.reserved": { reservationId: string; amountCents: number; faults?: Faults };
  "stock.failed": { reason: string };
  "payment.completed": { paymentId: string; amountCents: number; faults?: Faults };
  "payment.failed": { reason: string };
  "shipping.dispatched": { shipmentId: string; trackingNumber: string };
  "shipping.failed": { reason: string };
  "order.completed": Record<string, never>;
  "order.failed": { reason: string; failedStep: string };
  "order.cancelled": { reason: string };
  // customerEmail is what the customer typed on the tracking page. The order
  // service checks it against its own record before acting, so a request
  // only cancels an order whose owner's email it carries.
  "order.cancel_requested": { customerEmail: string; reason: string };
  // requestId is the id of the order.cancel_requested event being refused.
  "order.cancel_rejected": { requestId: string; reason: string; status: string };
  "inventory.release": { reason: string };
  "payment.refund": { reason: string };
  // Sent on timeout or customer cancellation, when the saga can't know
  // whether shipping already ran. Shipping recalls a shipment if one exists,
  // or records a tombstone so a late payment.completed never dispatches.
  "shipping.cancel": { reason: string };
}

// W3C-style trace context carried on every event so a whole order's journey
// across services stitches into one distributed trace.
export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
}

export interface Event<K extends EventName = EventName> {
  id: string; // unique per event — the idempotency key for consumers
  name: K;
  orderId: string;
  occurredAt: string;
  payload: EventPayloads[K];
  trace?: TraceContext;
}
