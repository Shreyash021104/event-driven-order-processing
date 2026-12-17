// The order-tracking read model (the "Q" in CQRS).
//
// No single service knows everything a customer wants to see about an order:
// the order service has the status, payment has the charge, shipping has the
// tracking number. Querying all of them on every page view would couple the
// page to every service being up. Instead this service keeps its OWN copy,
// built only from the events on the bus: a journal of every event it has
// received, and one denormalized row per order folded from that journal.
//
// The fold below is a pure function of the order's journal. Two properties
// make the read model safe under at-least-once, out-of-order delivery:
//   1. The journal is keyed by event id, so a duplicate delivery is a no-op.
//   2. The fold does not depend on arrival order. Status is "the terminal
//      event if there is one, otherwise the furthest forward step seen", so
//      a late `payment.completed` can never move a cancelled order back to
//      "paid", and `order.created` arriving after `stock.reserved` still
//      produces the same row.
// Because the row is always recomputed from the whole journal, changing the
// fold (and bumping PROJECTION_VERSION) and rebuilding gives every old order
// the new shape too.

/** Bump when the fold or the view's columns change: the service rebuilds on start. */
// v2: cancelRequest (customer self-service cancel).
export const PROJECTION_VERSION = 2;

export interface JournalEvent {
  /** Journal sequence (arrival order). Only used as a tie-breaker. */
  seq: number;
  id: string;
  name: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
}

export type TrackingStatus =
  | "placed"
  | "stock_reserved"
  | "paid"
  | "shipped"
  | "completed"
  | "failed"
  | "cancelled";

export const TERMINAL_STATUSES: TrackingStatus[] = ["completed", "failed", "cancelled"];

/**
 * The customer's latest cancel request and what became of it:
 *  - pending: sent to the order service, no answer yet
 *  - done:    the order was cancelled
 *  - refused: the order service said no (usually: it had already shipped)
 *  - overtaken: the order ended another way first (completed or failed)
 *    without an explicit refusal reaching us yet
 */
export interface CancelRequest {
  requestId: string;
  at: string;
  reason: string;
  state: "pending" | "done" | "refused" | "overtaken";
  /** Why it was refused, in the order service's words. */
  refusal: string | null;
}

export interface ItemLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

export interface OrderView {
  orderId: string;
  /** Null until order.created has arrived (it can arrive after later events). */
  customerEmail: string | null;
  items: ItemLine[];
  totalCents: number | null;
  status: TrackingStatus;
  /** Why it failed or was cancelled, in the saga's words. */
  statusReason: string | null;
  failedStep: string | null;
  /** What payment reported capturing; 0 if it never did. */
  chargedCents: number;
  /** The saga asked payment to refund (failure or cancellation). */
  refundRequested: boolean;
  trackingNumber: string | null;
  /** The saga asked shipping to recall or not ship. */
  shipmentCancelRequested: boolean;
  /** The customer's latest self-service cancel request, if any. */
  cancelRequest: CancelRequest | null;
  /** One customer-readable line per event, in time order. */
  history: Array<{ at: string; event: string; text: string }>;
  placedAt: string | null;
  lastEventAt: string;
  eventsApplied: number;
}

const FORWARD_RANK: Partial<Record<string, { status: TrackingStatus; rank: number }>> = {
  "order.created": { status: "placed", rank: 0 },
  "stock.reserved": { status: "stock_reserved", rank: 1 },
  "payment.completed": { status: "paid", rank: 2 },
  "shipping.dispatched": { status: "shipped", rank: 3 },
};

const TERMINAL_EVENT: Partial<Record<string, TrackingStatus>> = {
  "order.completed": "completed",
  "order.failed": "failed",
  "order.cancelled": "cancelled",
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export const formatCents = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

/** The customer-facing sentence for one event. */
export function describe(e: Pick<JournalEvent, "name" | "payload">): string {
  const p = e.payload;
  switch (e.name) {
    case "order.created":
      return "Order placed";
    case "stock.reserved":
      return "Items reserved in the warehouse";
    case "stock.failed":
      return `Items could not be reserved (${str(p.reason) ?? "unavailable"})`;
    case "payment.completed":
      return `Payment of ${formatCents(num(p.amountCents) ?? 0)} taken`;
    case "payment.failed":
      return `Payment did not go through (${str(p.reason) ?? "declined"})`;
    case "shipping.dispatched":
      return `Shipped, tracking number ${str(p.trackingNumber) ?? "unknown"}`;
    case "shipping.failed":
      return `Could not ship (${str(p.reason) ?? "unknown reason"})`;
    case "order.completed":
      return "Order complete";
    case "order.failed":
      return `Order failed at ${str(p.failedStep) ?? "a step"} (${str(p.reason) ?? "unknown reason"})`;
    case "order.cancelled":
      return `Order cancelled (${str(p.reason) ?? "no reason given"})`;
    case "payment.refund":
      return "Refund requested for any payment taken";
    case "inventory.release":
      return "Reserved items released";
    case "shipping.cancel":
      return "Shipment stopped or recalled";
    case "order.cancel_requested":
      return "You asked to cancel this order";
    case "order.cancel_rejected":
      return `Cancellation refused (${str(p.reason) ?? "no reason given"})`;
    default:
      return e.name;
  }
}

/** Sort key: when the event happened, then when it arrived. */
export function byOccurrence(a: JournalEvent, b: JournalEvent): number {
  return a.occurredAt.getTime() - b.occurredAt.getTime() || a.seq - b.seq;
}

/**
 * Fold one order's journal into its view. Pure and order-independent: any
 * permutation of the same events gives the same view (see projection.test.ts).
 * Returns null for an empty journal.
 */
export function foldOrder(orderId: string, journal: JournalEvent[]): OrderView | null {
  if (journal.length === 0) return null;
  // Duplicates are already removed by the journal's primary key; dedupe again
  // by id so the fold is correct even if handed a raw list.
  const seen = new Set<string>();
  const events = [...journal].sort(byOccurrence).filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));

  const view: OrderView = {
    orderId,
    customerEmail: null,
    items: [],
    totalCents: null,
    status: "placed",
    statusReason: null,
    failedStep: null,
    chargedCents: 0,
    refundRequested: false,
    trackingNumber: null,
    shipmentCancelRequested: false,
    cancelRequest: null,
    history: [],
    placedAt: null,
    lastEventAt: events[events.length - 1].occurredAt.toISOString(),
    eventsApplied: events.length,
  };

  let rank = -1;
  // Latest request by time; refusals are matched to a request by its id, so
  // the result does not depend on the order events arrived in.
  let request: { id: string; at: string; reason: string } | null = null;
  const refusals = new Map<string, string>();
  let terminal: { status: TrackingStatus; reason: string | null; failedStep: string | null } | null = null;

  for (const e of events) {
    const p = e.payload ?? {};
    view.history.push({ at: e.occurredAt.toISOString(), event: e.name, text: describe(e) });

    const fwd = FORWARD_RANK[e.name];
    if (fwd && fwd.rank > rank) rank = fwd.rank;

    switch (e.name) {
      case "order.created": {
        view.customerEmail = str(p.customerEmail);
        view.totalCents = num(p.totalCents);
        view.placedAt = e.occurredAt.toISOString();
        view.items = Array.isArray(p.items)
          ? (p.items as unknown[]).flatMap((raw) => {
              const l = (raw ?? {}) as Record<string, unknown>;
              const sku = str(l.sku);
              const quantity = num(l.quantity);
              const unitPriceCents = num(l.unitPriceCents);
              return sku && quantity !== null && unitPriceCents !== null ? [{ sku, quantity, unitPriceCents }] : [];
            })
          : [];
        break;
      }
      case "payment.completed":
        view.chargedCents = num(p.amountCents) ?? 0;
        break;
      case "shipping.dispatched":
        view.trackingNumber = str(p.trackingNumber);
        break;
      case "payment.refund":
        view.refundRequested = true;
        break;
      case "shipping.cancel":
        view.shipmentCancelRequested = true;
        break;
      case "order.cancel_requested":
        // Events are sorted by time, so the last one seen is the latest.
        request = { id: e.id, at: e.occurredAt.toISOString(), reason: str(p.reason) ?? "customer request" };
        break;
      case "order.cancel_rejected": {
        const rid = str(p.requestId);
        if (rid) refusals.set(rid, str(p.reason) ?? "refused");
        break;
      }
    }

    // The saga emits exactly one terminal event per order. Keep the first by
    // time if a bug ever produced two, so the result stays deterministic.
    const t = TERMINAL_EVENT[e.name];
    if (t && terminal === null) {
      terminal = {
        status: t,
        reason: t === "completed" ? null : str(p.reason),
        failedStep: t === "failed" ? str(p.failedStep) : null,
      };
    }
  }

  if (terminal) {
    view.status = terminal.status;
    view.statusReason = terminal.reason;
    view.failedStep = terminal.failedStep;
  } else if (rank >= 0) {
    view.status = (["placed", "stock_reserved", "paid", "shipped"] as TrackingStatus[])[rank];
  }
  if (request) {
    const refusal = refusals.get(request.id) ?? null;
    view.cancelRequest = {
      requestId: request.id,
      at: request.at,
      reason: request.reason,
      refusal,
      state: refusal !== null ? "refused" : view.status === "cancelled" ? "done" : terminal ? "overtaken" : "pending",
    };
  }
  return view;
}

/** Plain-English money line for the customer page. */
export function moneySummary(v: Pick<OrderView, "status" | "chargedCents" | "refundRequested" | "totalCents">): string {
  if (v.chargedCents > 0 && v.refundRequested) return `${formatCents(v.chargedCents)} charged, refund issued`;
  if (v.chargedCents > 0) return `${formatCents(v.chargedCents)} charged`;
  if (v.status === "failed" || v.status === "cancelled") return "You were not charged";
  return "Not charged yet";
}

/**
 * May the customer ask to cancel this order now? Only while it is still in
 * progress and has not shipped (the shipping step completes the order in this
 * system, so "not final" already means "not shipped"), and not while an
 * earlier request is still waiting for an answer.
 */
export function canRequestCancel(v: Pick<OrderView, "status" | "cancelRequest">): boolean {
  if (TERMINAL_STATUSES.includes(v.status) || v.status === "shipped") return false;
  return v.cancelRequest?.state !== "pending";
}

/** Normalize an email for comparison (the order service stores what the customer typed). */
export const normalizeEmail = (s: string): string => s.trim().toLowerCase();
