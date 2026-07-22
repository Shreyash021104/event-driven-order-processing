# Event-Driven Order Processing System

A simulated e-commerce backend where placing an order kicks off a chain of asynchronous
steps across five independent services — reserve inventory, charge payment, dispatch
shipping, notify the customer — coordinated entirely through a message broker, not
direct calls. When a step fails, the system automatically *undoes* the steps that
already succeeded (the saga pattern), leaving no money charged for an order that never
shipped and no stock reserved for an order that failed.

<p align="center">
  <img src="docs/demo.gif" alt="Orders flowing through the saga: one completes, one fails at payment and releases stock, one fails at shipping and refunds payment plus releases stock" width="100%" />
  <br>
  <em>Each order's saga journey — including automatic compensation (rollback) when a step fails. (<a href="docs/demo.mp4">full-quality video</a>)</em>
</p>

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
4. **Observability.** With logic smeared across five services and a bus, "what happened
   to order X?" is hard to answer. **Distributed tracing** stitches one order's journey
   across every service into a single trace.

All four are implemented here, each with a comment in the code explaining the why.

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
Registering the context manager (`shared/src/tracing.ts`) fixed it: all spans for an
order now share one trace id. This is a genuinely easy mistake to make and a very
common real-world OTel pitfall — worth being able to explain.

### 4. Retry, backoff, and dead-lettering — don't let one poison message block a queue

A handler that throws shouldn't drop the message (lost work) or retry forever (poison
message blocks the queue). The bus (`shared/src/bus.ts`) republishes a failed message
with an incremented attempt count and exponential backoff, up to a max; past that, it
dead-letters the message to a `.dead` queue for inspection. So transient failures
recover automatically, and a genuinely-broken message gets quarantined instead of
wedging the consumer.

## Verifying it yourself

The saga test drives the whole running system and asserts all four behaviors — no
mocks, real RabbitMQ, real per-service databases:

```bash
npm run dev        # start all five services (needs RabbitMQ + the databases)
npm run test:saga  # in another terminal
```

It checks: (1) happy path reaches `completed`; (2) payment failure releases reserved
stock; (3) shipping failure refunds payment **and** releases stock; (4) a duplicated
event decrements stock exactly once. There's also a narrated walkthrough:

```bash
npm run demo       # places one order of each outcome and prints its saga journey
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
# then GET http://localhost:4000/orders/<id> to see its status + full saga log
```

To force failures on a specific order (to watch compensation), add
`"faults": { "payment": true }` or `"faults": { "shipping": true }` to the request body.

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
- **No timeouts on saga steps.** If a service never responds (not fails, just hangs),
  the order sits in-flight forever. Production sagas add per-step timeouts that trigger
  compensation.
- **The outbox relay polls.** Fine at this scale; at high throughput you'd switch to
  Postgres logical replication (change-data-capture, e.g. Debezium) so events publish
  the instant they're committed rather than on a poll interval.
- **Dead-letter queues are inspected manually.** A real system needs alerting on DLQ
  depth and tooling to replay dead-lettered messages after a fix.

## License

MIT
