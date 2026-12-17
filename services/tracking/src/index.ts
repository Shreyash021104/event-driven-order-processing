import express from "express";
import {
  FailureLimiter,
  createPool,
  initTracing,
  isSameOrigin,
  operatorAuthFromEnv,
  startOutboxRelay,
  subscribe,
  withEventSpan,
  type EventName,
} from "@shared/core";
import { fileURLToPath } from "node:url";
import { canRequestCancel, moneySummary, TERMINAL_STATUSES, type OrderView } from "./projection.js";
import {
  applyEvent,
  ensureDatabase,
  findForCustomer,
  initStore,
  isJournalable,
  ordersForEmail,
  projectionStatus,
  rebuild,
  requestCancel,
} from "./store.js";

// Order tracking service: a CQRS read model for customers.
//
// It owns no business decisions. It listens to every event about an order,
// keeps them in its own journal, and folds them into one row per order that
// answers "where is my order?" (status, money, tracking number, history)
// without calling any other service. If the order, payment or shipping
// service is down, customers can still look up their orders here.

initTracing("tracking-service");
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/tracking_svc";
const pool = createPool(DATABASE_URL);
// Operator endpoints (list a customer's orders, projection status, rebuild)
// use the same access control as the order service: open for local use,
// OPERATOR_TOKEN to require a token, DASHBOARD_ENABLED=false to switch off.
// The customer page and POST /track are always public.
const auth = operatorAuthFromEnv();
const adminEnabled = auth.mode !== "off";
// Customers can ask to cancel an order from the tracking page (on by
// default). CUSTOMER_CANCEL=false hides the button and turns the endpoint off,
// for shops that only cancel through support.
const customerCancelEnabled = process.env.CUSTOMER_CANCEL !== "false";
// Wrong order id / email pairs on the cancel endpoint, per client IP. Order
// ids are random UUIDs, so this is a backstop against noisy clients, not the
// main defense.
const cancelMisses = new FailureLimiter(20, 60_000);
const REASON_MAX = 200;
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));

/** Every event that changes what a customer should see, including the saga's compensation commands. */
const TRACKED_EVENTS: EventName[] = [
  "order.created",
  "stock.reserved",
  "stock.failed",
  "payment.completed",
  "payment.failed",
  "shipping.dispatched",
  "shipping.failed",
  "order.completed",
  "order.failed",
  "order.cancelled",
  "inventory.release",
  "payment.refund",
  "shipping.cancel",
  // Customer cancel requests (this service sends them; they come back over
  // the bus and are deduplicated by event id) and the order service's refusals.
  "order.cancel_requested",
  "order.cancel_rejected",
];

const EMAIL_MAX = 254;
const isEmail = (s: unknown): s is string => typeof s === "string" && s.length <= EMAIL_MAX && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

/** What the customer page gets: the view plus a money line and how fresh it is. */
function forCustomer(v: OrderView) {
  return {
    ...v,
    money: moneySummary(v),
    final: TERMINAL_STATUSES.includes(v.status),
    // Whether the page should offer the "Cancel this order" button.
    canCancel: customerCancelEnabled && canRequestCancel(v),
    // The read model is eventually consistent; say how old the newest fact is.
    asOf: v.lastEventAt,
  };
}

async function main() {
  await ensureDatabase(DATABASE_URL);
  const { rebuilt } = await initStore(pool);
  if (rebuilt && rebuilt !== "busy") {
    console.log(`[tracking] built the read model (v${rebuilt.version}): ${rebuilt.orders} orders from ${rebuilt.events} events in ${rebuilt.ms} ms`);
  }

  // Relay for this service's own outbox (customer cancel requests).
  startOutboxRelay(pool);

  await subscribe("tracking", TRACKED_EVENTS, async (event) => {
    if (!isJournalable(event)) {
      console.warn(`[tracking] ignoring ${String(event.name)} ${String(event.id)}: not tied to an order`);
      return;
    }
    await withEventSpan(`tracking ${event.name}`, event, () => applyEvent(pool, event));
  });

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "4kb" }));

  app.get("/health", (_req, res) => res.json({ ok: true, service: "tracking" }));

  // --- Customer tracking page -------------------------------------------
  app.get("/", (_req, res) => res.redirect(302, "/track/"));
  app.use(
    "/track",
    (req, res, next) => {
      res.set({
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      });
      if (req.method === "GET" || req.method === "HEAD") return void express.static(PUBLIC_DIR, { index: "track.html" })(req, res, next);
      next();
    }
  );

  // Look up one order. POST so the email never lands in URLs, access logs or
  // browser history. Unknown order and wrong email get the same 404, so the
  // endpoint cannot be used to learn which order ids exist.
  app.post("/track", async (req, res) => {
    const { orderId, email } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof orderId !== "string" || orderId.length > 64 || !isEmail(email)) {
      res.status(400).json({ error: "send {\"orderId\": \"<order id>\", \"email\": \"<the email used to order>\"}" });
      return;
    }
    try {
      const view = await findForCustomer(pool, orderId.trim(), email);
      if (!view) {
        res.status(404).json({
          error: "no order with that id and email. If you just placed it, wait a second and try again: this page reads a copy that trails the order by about a second.",
        });
        return;
      }
      res.json(forCustomer(view));
    } catch (err) {
      console.error("[tracking] lookup failed:", err);
      res.status(503).json({ error: "tracking is temporarily unavailable" });
    }
  });

  // Customer self-service cancel. The customer proves it is their order the
  // same way as for tracking (order id + email). This service cannot cancel
  // anything itself: it sends order.cancel_requested to the order service,
  // which owns the order and decides, and the page shows the outcome as the
  // events come back. 202 = request sent (or already waiting for an answer),
  // 409 = too late (shipped or already ended), 404 = no such order for that
  // email (same answer either way, like POST /track).
  app.post("/track/cancel", async (req, res) => {
    if (!customerCancelEnabled) {
      res.status(404).json({ error: "online cancellation is switched off for this shop; please contact support" });
      return;
    }
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: "cross-site request refused" });
      return;
    }
    const client = req.ip ?? "unknown";
    const wait = cancelMisses.blockedFor(client);
    if (wait > 0) {
      res.set("Retry-After", String(wait)).status(429).json({ error: `too many failed attempts; try again in ${wait}s` });
      return;
    }
    const { orderId, email, reason } = (req.body ?? {}) as Record<string, unknown>;
    if (
      typeof orderId !== "string" ||
      orderId.length > 64 ||
      !isEmail(email) ||
      (reason !== undefined && (typeof reason !== "string" || reason.length > REASON_MAX))
    ) {
      res.status(400).json({
        error: `send {"orderId": "<order id>", "email": "<the email used to order>", "reason": "<optional, at most ${REASON_MAX} characters>"}`,
      });
      return;
    }
    // Control characters are stripped so the reason is safe to show in logs and pages.
    const why = (reason as string | undefined)?.replace(/[\u0000-\u001f\u007f]/g, " ").trim() || "customer request";
    try {
      const result = await requestCancel(pool, orderId.trim(), email, why);
      switch (result.kind) {
        case "not_found":
          cancelMisses.fail(client);
          res.status(404).json({ error: "no order with that id and email" });
          return;
        case "not_cancellable":
          res.status(409).json({
            error:
              result.view.status === "shipped" || result.view.status === "completed"
                ? "this order has already shipped and can no longer be cancelled online"
                : `this order is already ${result.view.status}`,
            order: forCustomer(result.view),
          });
          return;
        case "already_pending":
        case "requested":
          if (result.kind === "requested") console.log(`[tracking] customer asked to cancel order ${orderId.trim()}`);
          res.status(202).json({ requested: result.kind === "requested", order: forCustomer(result.view) });
          return;
      }
    } catch (err) {
      console.error("[tracking] cancel request failed:", err);
      res.status(503).json({ error: "could not send the cancellation request; please try again" });
    }
  });

  // --- Operator endpoints -------------------------------------------------
  if (adminEnabled) {
    const operator = auth.require();
    app.use(["/customers", "/projection"], operator);
    app.get("/customers/:email/orders", async (req, res) => {
      if (!isEmail(req.params.email)) {
        res.status(400).json({ error: "not a valid email address" });
        return;
      }
      const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.status(400).json({ error: "limit must be an integer from 1 to 100" });
        return;
      }
      const orders = await ordersForEmail(pool, req.params.email, limit);
      res.json({ email: req.params.email.trim().toLowerCase(), orders: orders.map(forCustomer) });
    });

    app.get("/projection", async (_req, res) => {
      res.json(await projectionStatus(pool));
    });

    app.post("/projection/rebuild", async (_req, res) => {
      try {
        const result = await rebuild(pool);
        if (result === "busy") {
          res.status(409).json({ error: "a rebuild is already running" });
          return;
        }
        console.log(`[tracking] rebuilt: ${result.orders} orders, ${result.events} events, ${result.caughtUp} caught up at the swap, ${result.ms} ms`);
        res.json(result);
      } catch (err) {
        console.error("[tracking] rebuild failed:", err);
        res.status(500).json({ error: "rebuild failed; the previous read model is still being served" });
      }
    });
  }

  const port = Number(process.env.PORT ?? 4100);
  app.listen(port, () => console.log(`[tracking] read model + customer page on :${port}; ${auth.describe()}`));
}

main().catch((err) => {
  console.error("[tracking] fatal:", err);
  process.exit(1);
});
