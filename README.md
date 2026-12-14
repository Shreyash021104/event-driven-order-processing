# Event-Driven Order Processing System

A simulated e-commerce backend where placing an order kicks off a chain of asynchronous
steps across five independent services — reserve inventory, charge payment, dispatch
shipping, notify the customer — coordinated entirely through a message broker, not
direct calls. When a step fails, the system automatically *undoes* the steps that
already succeeded (the saga pattern), leaving no money charged for an order that never
shipped and no stock reserved for an order that failed. If a service **hangs** instead
of failing, a per-step deadline fails the order and compensates it, and a customer can
**cancel** an order at any point before it completes.

<p align="center">
  <img src="docs/demo.gif" alt="Orders flowing through the saga: one completes, one fails at payment and releases stock, one fails at shipping and refunds payment plus releases stock" width="100%" />
  <br>
  <em>Each order's saga journey — including automatic compensation (rollback) when a step fails. (<a href="docs/demo.mp4">full-quality video</a>)</em>
</p>

## Watch it live: the saga dashboard

Start the services and open **http://localhost:4000/**. Click a scenario (happy path,
payment fails, shipping fails, payment hangs, out of stock) and watch the order move
through each step, fail, compensate or time out, with the time each step took. You can
cancel any in-flight order from its timeline.

<p align="center">
  <img src="docs/dashboard.png" alt="Saga dashboard: health tiles, scenario buttons, the latest orders with their status, a selected order's saga timeline showing shipping failed and the refund plus stock release, and a live event feed" width="100%" />
  <br>
  <em>Real screenshot from a local run with <code>SAGA_STEP_TIMEOUT_MS=4000</code>: seven orders, one timed out while payment hung.</em>
</p>

How it stays live without polling: a trigger on `saga_log` calls `pg_notify` with the
new row's id. Postgres delivers a notification only when the transaction commits, so
the page never shows a step that rolled back. The order service holds **one**
`LISTEN` connection however many people are watching (100 open streams added one
Postgres connection and about 2 MB of memory in a local measurement), fetches the
notified rows and pushes them to browsers as Server-Sent Events. If a browser drops,
it reconnects with `Last-Event-ID` and gets exactly the steps it missed.

The dashboard shows customer emails and can place and cancel orders. It is on by
default for local use; set `DASHBOARD_ENABLED=false` anywhere strangers can reach the
order service. It is served with a strict Content-Security-Policy (no inline script)
and renders all data as text, so a hostile cancel reason cannot run as code.

## When a message keeps failing: dead letters you can replay

A message a service fails five times in a row is parked in that service's own
dead-letter queue instead of being retried forever or dropped. The dashboard (and
`GET /dead-letters`) shows how many are waiting in each queue, which event and order
each one belongs to, **why** it failed and how many attempts it took. Once you have
fixed the cause, **Replay** sends it back to the service that failed it with a fresh
retry budget; **Discard** drops it for good. Each replay or discard is written into
the order's saga timeline.

<p align="center">
  <img src="docs/dead-letters.png" alt="Saga dashboard with the Dead letters panel: payment.dead holds one stock.reserved message for the selected order, failed after 5 attempts with the reason 'simulated bug in the payment handler', with Replay and Discard buttons" width="100%" />
  <br>
  <em>Real screenshot: the "Payment crashes" scenario parked its message in <code>payment.dead</code>. Clicking Replay completed the order.</em>
</p>

Try it: click **Payment crashes (dead letter)**, wait about 2 seconds for the five
attempts, then click **Replay**. With the default 30s step deadline the order then
completes. If you wait past the deadline instead, the saga fails the order and
compensates first, and the replayed charge is refused by payment's tombstone, so a
late replay can never charge a customer for a failed order.

Two bugs this fixed (both covered by tests now): retries used to be republished to the
topic exchange, so every service subscribed to that event got the retry too; and the
shared dead-letter exchange routed by event name, so one service's poison message was
copied into every subscriber's dead-letter queue (RabbitMQ dead-letters "with the same
routing keys they were originally published with",
[docs](https://www.rabbitmq.com/docs/dlx)). Retries and dead letters now go straight
to one queue. Inspection uses `basic.get` without acking and then puts the messages
back, the same thing the RabbitMQ management UI's "Get messages" does; a replay acks
the dead copy only after the broker confirms the replayed copy, so a crash can
duplicate a message (consumers are idempotent) but never lose one.

## How this compares

| Alternative | What you get there | What this repo adds |
|---|---|---|
| [Temporal](https://docs.temporal.io/web-ui) | A durable workflow engine with a Web UI that shows each workflow's event history as a timeline | The same "what happened to this order?" view, built from Postgres and RabbitMQ alone, in code you can read end to end |
| [Eventuate Tram Sagas](https://github.com/eventuate-tram/eventuate-tram-sagas) | Saga orchestration framework for Java | Node.js and TypeScript, no framework to adopt |
| [ServiceControl / ServicePulse for MassTransit](https://docs.particular.net/servicecontrol/masstransit/) | Error queue and dead-letter monitoring for MassTransit, with retries triggered from a dashboard | Dead-letter inspect, replay and discard built into the app, no extra platform to run |
| [Saga Bus](https://d-e-a-n-f.github.io/saga-bus/docs) | A saga orchestration library for TypeScript | A tested transactional outbox, step deadlines and a live dashboard, as a reference app rather than a library |

## The problem this is built around

Synchronous REST is easy: call inventory, call payment, call shipping, return. But that
couples every service to every other, and one slow or down service stalls the whole
request. Real systems go event-driven — services react to events on a bus — which
trades that coupling for a new, harder class of problems that this project exists to
solve correctly:

1. **Partial failure.** If payment succeeds but shipping fails, you've charged a
   customer for an order that will never arrive. There's no transaction spanning five
   services to roll back. You need **compensating transactions** — explicit "undo"
   steps — orchestrated as a **saga**.
2. **At-least-once delivery.** Message brokers guarantee a message is delivered *at
   least* once, not *exactly* once. A consumer *will* occasionally see the same event
   twice. If "charge card" or "decrement stock" runs twice, you double-charge or
   corrupt inventory. Consumers must be **idempotent**.
3. **The dual-write problem.** A service usually needs to both change its database
   *and* publish an event. Doing those as two separate steps isn't atomic — a crash
   between them leaves state and events inconsistent. The fix is the **transactional
   outbox**.
4. **Hung participants.** A service that crashes mid-handler or wedges sends no
   failure event at all, so nothing would ever compensate. Sagas need **step
   deadlines**, and every compensation must be safe to run when its forward step
   never happened, because on a timeout you cannot know how far the order got.
5. **Observability.** With logic smeared across five services and a bus, "what happened
   to order X?" is hard to answer. **Distributed tracing** stitches one order's journey
   across every service into a single trace.

All five are implemented here, each with a comment in the code explaining the why.

## Architecture

```
                         ┌──────────────────────────────────────────┐
 POST /orders ─────────► │ Order Service (HTTP + saga orchestrator)  │
                         └───────────────┬──────────────────────────┘
                                         │ order.created
                                         ▼
                              ┌────────────────────┐  RabbitMQ topic exchange
                              │   RabbitMQ (bus)    │  — every service binds a
                              └─────────┬──────────┘    queue to the routing
                    ┌───────────────────┼───────────────────┐  keys it consumes
                    ▼                   ▼                    ▼
         ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
         │ Inventory Service │ │ Payment Service  │ │ Shipping Service │
         │  reserve stock    │ │  charge card     │ │  dispatch        │
         └──────────────────┘ └──────────────────┘ └──────────────────┘
                    │                   │                    │
   stock.reserved ──┘   payment.completed ┘   shipping.dispatched ┘
   stock.failed         payment.failed        shipping.failed
                    (each service owns its OWN Postgres database)
                                         │
                                         ▼
                              ┌────────────────────┐
                              │ Notification Service│  order.completed / order.failed
                              └────────────────────┘

 Every event carries a W3C trace context → the whole order is ONE trace in Jaeger.
```

**The forward path is choreographed** — each service reacts to the previous service's
event (inventory to `order.created`, payment to `stock.reserved`, shipping to
`payment.completed`). **The Order Service is the saga tracker/orchestrator**: it
listens to every event, records the order's state, and — the important part — drives
*compensation* when a step fails.

### Which compensation each failure needs

The saga only undoes what actually happened, in reverse:

| Failure | Steps already done | Compensation the saga orchestrates |
|---|---|---|
| `stock.failed` | none | none → order failed |
| `payment.failed` | stock reserved | release stock → order failed |
| `shipping.failed` | stock reserved + payment captured | refund payment **and** release stock → order failed |
| step deadline passed | unknown (a hung service may still act) | cancel shipping, refund payment, release stock → order failed |
| customer cancels | unknown (whatever ran so far) | cancel shipping, refund payment, release stock → order cancelled |

## Tech stack

| Layer | Choice |
|---|---|
| Services | 5 independent Node.js + TypeScript services (Order, Inventory, Payment, Shipping, Notification) |
| Message broker | RabbitMQ (topic exchange, durable queues, dead-letter exchange, manual ack) |
| Databases | PostgreSQL, **one per service** — real service-boundary isolation, no shared schema |
| Coordination | Saga pattern with compensating transactions (Order Service orchestrates) |
| Reliability | Idempotent consumers, transactional outbox, retry-with-backoff, dead-letter queue |
| Tracing | OpenTelemetry → Jaeger (one distributed trace per order) |
| Deployment | Docker Compose (RabbitMQ + Postgres + Jaeger + all 5 services) |

## The hardest decisions

### 1. Idempotent consumers — the #1 event-driven gotcha

Brokers deliver at-least-once, so every consumer must survive seeing the same event
twice. The pattern (`shared/src/idempotency.ts`): each service records every processed
event id in a `processed_events` table, and the "have I seen this?" check runs in the
**same database transaction** as the business effect. Because the dedup row and the
effect (reserve stock, capture payment) commit together atomically, a redelivery
either sees the row and skips, or doesn't and does the work exactly once — there's no
window where the work happened but the dedup record didn't. The saga test publishes a
duplicate `order.created` with an identical id and asserts stock is decremented
*once*, not twice.

### 2. Transactional outbox — fixing the dual-write problem

A consumer that changes its DB *and* publishes new events can't do both atomically:
publish-to-RabbitMQ isn't part of the DB transaction, so a crash in between leaves them
inconsistent (state changed, event never sent → order stuck forever; or event sent,
state not changed). The outbox (`shared/src/outbox.ts`) fixes this: inside the same
transaction as the state change, the event is INSERTed into an `outbox` table. They
commit together. A separate relay loop reads unsent outbox rows and publishes them,
marking them sent. If the relay crashes after publishing but before marking sent, it
republishes — but the event keeps its original id, so the idempotent consumer dedupes
the duplicate. **At-least-once publish + at-least-once delivery + idempotent consumers
= exactly-once effect.**

### 3. The distributed-tracing bug that took real debugging

Every event carries a trace context so an order's spans across all five services
stitch into one trace. The first version didn't work — Jaeger (and the console
exporter) showed **eight separate single-span traces for one order** instead of one
connected trace. The cause: I registered the OpenTelemetry tracer provider but *not a
context manager*. Without an `AsyncLocalStorageContextManager`, `context.with()` and
`getActiveSpan()` silently don't propagate the active span across `await` boundaries —
so at the moment an event was enqueued, there was no "active span" to attach, no trace
context rode on the event, and every downstream service started a fresh root trace.
Registering the context manager (`shared/src/tracing.ts`) fixed it (since the
OpenTelemetry JS SDK 3.0 upgrade it is set with `context.setGlobalContextManager()`,
because the provider's `register()` is gone; a unit test now guards it): all spans for an
order now share one trace id. This is a genuinely easy mistake to make and a very
common real-world OTel pitfall — worth being able to explain.

### 4. Retry, backoff, and dead-lettering — don't let one poison message block a queue

A handler that throws shouldn't drop the message (lost work) or retry forever (poison
message blocks the queue). The bus (`shared/src/bus.ts`) republishes a failed message
with an incremented attempt count and exponential backoff, up to a max; past that, it
parks the message in that service's own `.dead` queue with the reason and attempt
count. So transient failures recover automatically, and a genuinely-broken message
gets quarantined instead of wedging the consumer, where an operator can replay or
discard it (see "dead letters you can replay" above).

### 5. Deadlines, cancellation and late answers: when "unknown" is the honest state

A failing service says so (`payment.failed`). A *hung* one says nothing: it crashed
after taking the message, its message dead-lettered after five retries, or a
downstream API never answered. Before this existed, such an order sat in `pending` or
`paid` forever with stock and money held. (Easy to reproduce: an order with
`"quantity": 1.5` used to make the inventory consumer throw until the event
dead-lettered, leaving the order pending for good.)

How it works now (`services/order/src/watchdog.ts`, `saga.ts`, `state.ts`):

1. Every order carries a `deadline_at`, set when it is placed and pushed forward each
   time a step answers (`SAGA_STEP_TIMEOUT_MS`, default 30s per step).
2. A watchdog loop in the order service picks up non-terminal orders past their
   deadline with `FOR UPDATE SKIP LOCKED` (so several replicas never double-abort one
   order), marks them `failed` with the step that timed out, and enqueues the
   compensations through the outbox in the same transaction.
3. `POST /orders/:id/cancel` uses the exact same abort path, ending in `cancelled`.
4. Because the saga cannot know what a hung service already did, it sends **every**
   compensation (cancel shipping, refund, release stock). Each participant makes its
   compensation idempotent and, when there was nothing to undo, writes a
   **tombstone** row. If the original forward request arrives later, the tombstone
   makes the service refuse it (`stock.failed` / `payment.failed` /
   `shipping.failed` with reason `order cancelled`) instead of reserving stock or
   charging a card for a dead order. Temporal's saga guidance states the same rule:
   compensations "must be idempotent and able to handle cases where the forward
   Activity never executed."
5. Terminal states are final. A `payment.completed` that shows up after the deadline
   is written to the saga log as `late payment ignored` and does not resurrect the
   order; the refund already sent covers it.

The integration test drives all of this against the real system: a hung payment
service, a late payment after the timeout, a cancel after payment, and a cancel that
overtakes `order.created` (the late reservation is refused, stock untouched).

## API

| Method and path | What it does |
|---|---|
| `POST /orders` | Place an order. Body: `customerEmail`, `items[]` of `{sku, quantity, unitPriceCents}`, optional `faults`. Returns `201` with `id`, `totalCents`, `deadlineAt`; `400` with a `details` list naming every invalid field. |
| `GET /orders/:id` | Order status, `failed_step`, `failure_reason`, `deadline_at`, the full saga log, and a `timeline` with time since placed, time per step and each step's kind (`forward`, `failure`, `compensation`, `ignored`, `operator`). |
| `GET /orders?status=failed` | Latest 50 orders, optionally filtered by `pending`, `stock_reserved`, `paid`, `completed`, `failed` or `cancelled`. |
| `POST /orders/:id/cancel` | Cancel an in-flight order (optional `reason`). `202` with `previousStatus`; `409` if it already completed, failed or was cancelled; `404` if unknown. |
| `GET /events/stream` | Every saga transition, pushed live as Server-Sent Events (`event: saga`, `id` = saga log id). Resumes from `Last-Event-ID` or `?after=<id>`. At most `FEED_MAX_CLIENTS` (100) open streams, then `503`. |
| `GET /events?after=<id>&limit=<n>` | The same feed as JSON pages; `next` is the cursor for the following call. `?latest=<n>` returns the newest n. |
| `GET /stats?hours=24` | Saga health for orders placed in the window: counts per status, completion time p50/p95/max, failures per step, compensations, timeouts and late answers ignored. |
| `GET /dead-letters` | Messages waiting in each service's dead-letter queue (`order-saga`, `inventory`, `payment`, `shipping`, `notification`). |
| `GET /dead-letters/:queue?limit=20` | Up to 100 parked messages, oldest first: `messageId`, event, order, reason, attempts, when it was parked, replay count and the body as text. Messages stay in the queue. |
| `POST /dead-letters/:queue/replay` | Body `{"messageIds": [...]}` or `{"all": true}` (up to 500). Sends them back to that service with a fresh retry budget; returns `replayed` and `notFound`. |
| `POST /dead-letters/:queue/discard` | Body `{"messageIds": [...]}`. Drops them for good. |
| `GET /dashboard/` | The live saga dashboard (`GET /` redirects here). `DASHBOARD_ENABLED=false` turns off the dashboard and the `/dead-letters` endpoints. |

Validation is strict on purpose: quantities must be whole numbers from 1 to 10,000,
prices whole cents from 0, SKUs unique per order. Before this, a negative quantity
*added* stock (the inventory `UPDATE` subtracts the quantity) and the order completed.

Fault injection for demos (`faults` on `POST /orders`): `{"payment": true}` and
`{"shipping": true}` make that step fail; `{"stall": "inventory" | "payment" |
"shipping"}` makes that service hang, so you can watch the deadline rescue the order;
`{"crash": "inventory" | "payment" | "shipping"}` makes that service's handler throw
until the message is replayed from its dead-letter queue (a stand-in for "deploy the
fix, then replay").

## Verifying it yourself

The saga test drives the whole running system and asserts all four behaviors — no
mocks, real RabbitMQ, real per-service databases:

```bash
npm run test:unit  # validation + saga state machine, no infrastructure needed
SAGA_STEP_TIMEOUT_MS=4000 npm run dev  # all five services, 4s step deadline
npm run test:saga  # in another terminal, with the same SAGA_STEP_TIMEOUT_MS
```

It runs 79 checks across 13 scenarios: (1) happy path reaches `completed`; (2) payment
failure releases reserved stock; (3) shipping failure refunds payment **and** releases
stock; (4) a duplicated event decrements stock exactly once; (5) a hung payment
service times out and compensates; (6) a payment arriving after the timeout is
ignored and never shipped; (7) cancelling a paid order refunds and releases; (8) a
cancel that overtakes `order.created` leaves a tombstone so the late reservation is
refused; (9) cancelling a finished order is a `409`; (10) invalid orders get a `400`
and never touch stock; (11) a multi-line order with one unavailable line doesn't leak
the other lines' stock; (12) the live feed pushes a saga as it runs, resumes from
`Last-Event-ID` without repeats, `/stats` and the order timeline agree with what
happened, and the dashboard is served with a strict CSP; (13) a crashing handler
parks its message only in its own dead-letter queue, replay processes it exactly
once, a replay after the saga gave up is refused, unparseable messages are parked at
once and can be discarded. There's also a narrated walkthrough:

```bash
npm run demo       # places one order of each outcome and prints its saga journey
```

The last two orders of the demo, from a real run with `SAGA_STEP_TIMEOUT_MS=4000`:

```
▶ Customer cancels after payment (shipping is slow) → refund AND stock released
  order reached "paid", customer cancels it
  order c26ff1c4-ad86-4d81-b829-e15e5c32de86 → CANCELLED
    • order.created          order placed
    • stock.reserved         stock reserved
    • payment.completed      payment captured
    • order.cancelled        cancelled by customer (changed my mind) — compensating: cancel shipping, refund payment, release stock

▶ Payment service hangs → saga deadline (4s) fails the order and compensates
  order 7129a450-8289-4e26-92ee-824473cb57ce → FAILED
    • order.created          order placed
    • stock.reserved         stock reserved
    • saga.timeout           payment did not respond within 4s — compensating: cancel shipping, refund payment, release stock
```

## Running locally

Requires RabbitMQ and PostgreSQL (`brew install rabbitmq postgresql@16 && brew services
start rabbitmq && brew services start postgresql@16`).

```bash
npm install
npm run migrate    # creates the five per-service databases (tables auto-create on boot)
npm run dev        # all five services in one terminal
# place an order:
curl -X POST http://localhost:4000/orders -H "Content-Type: application/json" \
  -d '{"customerEmail":"you@example.com","items":[{"sku":"WIDGET","quantity":2,"unitPriceCents":1500}]}'
# then open http://localhost:4000/ to watch it in the dashboard,
# or GET http://localhost:4000/orders/<id> for its status + full saga log
# changed your mind?
curl -X POST http://localhost:4000/orders/<id>/cancel -H "Content-Type: application/json" \
  -d '{"reason":"ordered the wrong size"}'
```

To force failures on a specific order (to watch compensation), add
`"faults": { "payment": true }` or `"faults": { "shipping": true }` to the request body.
To watch a step deadline fire, add `"faults": { "stall": "payment" }` (the order fails
after `SAGA_STEP_TIMEOUT_MS`, 30s by default).

To see distributed traces, run the full stack in Docker (below) and open Jaeger at
http://localhost:16686.

## Docker (the full picture, including Jaeger)

```bash
docker compose up --build
```

Brings up RabbitMQ, Postgres (with all five databases), Jaeger, and the five services.
Place an order against http://localhost:4000, then open **http://localhost:16686**,
pick the `order-service`, and you'll see one trace spanning order → inventory → payment
→ shipping → notification — the entire order's journey across every service in one view.

## What I'd change at 10x scale

- **The saga orchestrator is a single logical component.** Fine here, but at scale
  you'd want the saga state machine to be crash-recoverable on its own (e.g., a
  durable workflow engine like Temporal) rather than reconstructed from the event log.
- **Deadlines are polled.** The watchdog scans every second
  (`SAGA_WATCHDOG_INTERVAL_MS`). At high volume you'd schedule a delayed message per
  step instead (RabbitMQ delayed exchange, or a workflow engine's timers), so a
  deadline costs nothing until it fires.
- **The outbox relay polls.** Fine at this scale; at high throughput you'd switch to
  Postgres logical replication (change-data-capture, e.g. Debezium) so events publish
  the instant they're committed rather than on a poll interval.
- **The live feed fans out from each order-service replica.** Every replica
  `LISTEN`s and serves its own browsers, which is fine for an operator dashboard. For
  thousands of viewers you'd put the stream behind a dedicated push service and
  stop hitting the orders database per notification.
- **Dead-letter queues are inspected manually.** A real system needs alerting on DLQ
  depth and tooling to replay dead-lettered messages after a fix.

## License

MIT
