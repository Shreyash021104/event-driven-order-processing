# Event-Driven Order Processing System

A simulated e-commerce backend where placing an order kicks off a chain of asynchronous
steps across five independent services — reserve inventory, charge payment, dispatch
shipping, notify the customer — coordinated entirely through a message broker, not
direct calls. When a step fails, the system automatically *undoes* the steps that
already succeeded (the saga pattern), leaving no money charged for an order that never
shipped and no stock reserved for an order that failed. If a service **hangs** instead
of failing, a per-step deadline fails the order and compensates it, and a customer can
**cancel** an order at any point before it completes. Customers can **track** their
order on a page served by a sixth service that builds its own copy of every order
from the events alone (a CQRS read model), so it keeps answering even when the
order, payment or shipping service is down. On that same page customers can **cancel
their own order** until it ships: the request travels to the order service as an event,
which checks it and runs the same refund and stock release as any other cancel.
When something needs a human (a message stuck in a dead-letter queue, an order the
deadline watchdog missed, events not leaving the outbox, a spike in failures, RabbitMQ
down) the order service **alerts**: a banner on the dashboard, a signed message to your
Slack or Mattermost webhook, and Prometheus metrics at `/metrics`.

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

The dashboard shows customer emails and can place and cancel orders. It is served
with a strict Content-Security-Policy (no inline script) and renders all data as text,
so a hostile cancel reason cannot run as code. Who may use it is covered next.

## Put it on the internet safely: operator sign-in

Everything an operator does (the dashboard, order list and detail, cancel, the live
feed, `/stats`, dead-letter replay, fault injection, and the tracking service's
order history, projection status and rebuild) sits behind one switch. Customers can
always place an order and track it.

| How you start it | Operator endpoints | Use it for |
|---|---|---|
| nothing set (default) | open to anyone who can reach the port; both services log a warning | your laptop |
| `OPERATOR_TOKEN=$(openssl rand -hex 32)` | need the token: `Authorization: Bearer <token>`, or sign in once at `/login/` in a browser | a hosted demo, a shared box |
| `DASHBOARD_ENABLED=false` | gone (`404`), fault injection refused | customer-facing only |

<p align="center">
  <img src="docs/login.png" alt="Operator sign-in page: a password field for the operator token, a Sign in button and the message 'wrong operator token' after a bad attempt" width="60%" />
  <br>
  <em>Real screenshot: <code>http://localhost:4000/</code> with <code>OPERATOR_TOKEN</code> set, after one wrong attempt.</em>
</p>

```bash
export OPERATOR_TOKEN=$(openssl rand -hex 32)
npm run dev                                  # both services: "operator endpoints need OPERATOR_TOKEN"
curl -i localhost:4000/stats                 # 401, WWW-Authenticate: Bearer realm="operator"
curl -H "Authorization: Bearer $OPERATOR_TOKEN" localhost:4000/stats   # 200
npm run test:saga                            # the scripts send the token for you
```

How it works:

1. The token is compared in constant time (both sides are SHA-256 hashed, then
   `crypto.timingSafeEqual`), so response time does not reveal how much of a guess
   was right. Tokens shorter than 16 characters are refused at startup.
2. Signing in at `/login/` sets a cookie `edop_operator=<expiry>.<HMAC-SHA256(token, expiry)>`,
   `HttpOnly` (page scripts cannot read it), `SameSite=Strict`, 12 hours, `Secure` on
   HTTPS or with `COOKIE_SECURE=true`. It never contains the token. Sessions are
   stateless, so any number of replicas accept them, and changing the token signs
   everyone out.
3. Cookie-authenticated writes must come from the same origin: the gate checks
   `Sec-Fetch-Site`, then `Origin` against `Host`, as the
   [OWASP CSRF cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
   recommends on top of SameSite. Bearer requests are not affected (a browser never
   adds that header on its own).
4. Ten bad credentials from one IP within a minute get `429` with `Retry-After` until
   the minute is over. A missing credential is not counted, so a page loading before
   sign-in does not lock anyone out.
5. Before this change, `DASHBOARD_ENABLED=false` hid the dashboard but left
   `GET /orders` (50 recent customer emails), `GET /orders/:id`, cancel, the event
   feed, `/stats` and `faults` open. They are now all behind the same switch.

Limits: one shared token, no per-person accounts or audit trail of who did what; the
failure counter lives in each replica's memory. Behind a reverse proxy, set Express
`trust proxy` (not done here) or every client shares the proxy's IP for rate limiting.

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

## Know before your customers do: alerts and Prometheus metrics

A dead letter is an order that is stuck until someone acts, but nobody watches a
dashboard all day. ServicePulse users have asked for exactly this: email or Slack
when a message fails, and the answer was to write your own handler for its events
([forum, 2021](https://discuss.particular.net/t/servicepulse-mail-notifications/2854),
[forum, 2020](https://discuss.particular.net/t/generate-an-alert-email-or-slack-from-endpoint-inactive/1896)).
Here it is built in. The order service checks every 15 seconds:

| Rule | Fires when | Severity |
|---|---|---|
| `dead_letters` | a service's dead-letter queue holds more than `ALERT_DLQ_THRESHOLD` (0) messages; one alert per queue | critical |
| `orders_past_deadline` | an open order is more than 30 s past its saga deadline, so the watchdog is not keeping up | critical |
| `broker_unreachable` | RabbitMQ does not answer | critical |
| `outbox_backlog` | the oldest unpublished outbox event is older than 30 s | warning |
| `failure_rate` | 50% or more of the orders that finished in the last 15 minutes failed (at least 10 orders) | warning |

<p align="center">
  <img src="docs/alerts.png" alt="Saga dashboard with a red alert banner: 1 alert firing, critical, Dead letters: 1 message waiting in payment.dead; below it the recent notifications, each marked sent, not delivered, or no webhook" width="100%" />
  <br>
  <em>Real screenshot: a crashing payment handler parked a message, the alert fired within a second and was delivered to a local webhook receiver. The history includes the test suite's own runs.</em>
</p>

Get the messages in Slack or Mattermost by pointing it at an incoming webhook (both
display the `text` field of the JSON as is):

```bash
ALERT_WEBHOOK_URL=https://hooks.slack.com/services/... \
ALERT_WEBHOOK_SECRET=$(openssl rand -hex 32) npm run dev
# Slack shows: [FIRING critical] Dead letters: 1 message waiting in payment.dead; replay or discard them from the dashboard
# and later:   [RESOLVED] Dead letters (dead_letters:payment) cleared after 42 s
```

How it stays correct with retries and several replicas:

- **Each alert has a lifecycle**: pending, then firing (after `ALERT_FOR_MS`, 0 by
  default), then resolved. A webhook is sent when it fires and when it resolves, not
  on every check, and a blip that clears before `ALERT_FOR_MS` sends nothing.
- **One evaluator at a time**: each check runs in a transaction that takes
  `pg_try_advisory_xact_lock`; with three replicas, the other two skip that tick, so
  you get one message, not three.
- **The outbox pattern again**: the notice is inserted in the same transaction as the
  alert's state change, then a loop sends it. If Slack is down the notice waits and is
  retried (1 s, 2 s, 4 s ... up to 60 s, 8 tries); a "resolved" never overtakes its
  own "firing". Receivers can deduplicate on `id`.
- **Signed**: with `ALERT_WEBHOOK_SECRET`, each request carries `X-Alert-Timestamp`
  and `X-Alert-Signature: sha256=HMAC("<timestamp>.<body>")`; `verifySignature` in
  `services/order/src/alerts.ts` is a receiver you can copy.

**Prometheus.** `GET /metrics` serves the
[text exposition format 0.0.4](https://prometheus.io/docs/instrumenting/exposition_formats/)
without a client library: `order_service_orders{status}`, `order_service_dead_letters{queue}`,
`order_service_outbox_unsent`, `order_service_outbox_oldest_unsent_seconds`,
`order_service_orders_past_deadline`, `order_service_broker_up`,
`order_service_step_latency_seconds{step,quantile}`,
`order_service_saga_completion_seconds{quantile}`, `order_service_alerts_firing{rule}`
and `order_service_alert_notifications{delivery}`. Every value is read from Postgres
or RabbitMQ at scrape time, so any replica gives the same answer. With
`OPERATOR_TOKEN` set:

```yaml
scrape_configs:
  - job_name: orders
    static_configs: [{ targets: ["localhost:4000"] }]
    authorization: { credentials_file: /etc/prometheus/operator-token }
```

Cost, measured on the 2-vCPU sandbox: one check (four queries, six queue lookups, the
state update) takes 16 ms p50 / 23 ms p95 with 100,000 orders in the table, every 15 s;
a `/metrics` scrape takes 37 ms p50 / 86 ms p95. Its first real run found a leftover
in our own test suite: a copy of a deliberately broken message parked in
`tracking.dead` on every run, which nobody had noticed.

## Load test it, and prove it stays correct: `npm run bench`

Most saga demos show one order at a time. Races only show up when hundreds of orders,
cancellations and duplicate deliveries overlap. With the services running:

```bash
npm run bench                                   # 200 orders, 20 at a time, mixed scenarios
npm run bench -- --orders 300 --concurrency 50 --stock 50 --mix happy=80,cancel=20   # oversell test
npm run bench -- --help                         # every option
```

The bench seeds a SKU that belongs to that run only, places a mix of orders (happy,
card declined, shipping fails, customer cancels while the saga runs), delivers 5% of
the `order.created` events a **second** time with the same event id, waits for every
saga to finish, and reports throughput plus end-to-end and **per-step** latency from
the services' own timestamps. Then it reads all five databases and checks the
promises a saga makes, re-checking until compensations settle:

| Invariant | What it catches |
|---|---|
| Stock is never oversold, and every unit is accounted for (seeded - sold = available) | Double reservations, leaked or lost stock |
| Only completed orders keep their stock | A failed or cancelled order still holding units |
| Every completed order was charged exactly its total; nobody is charged for an order that did not complete | Missing refunds, double or wrong charges |
| Every completed order shipped; nothing ships for an order that did not complete | A parcel sent for a cancelled order |
| Every order finished, and ended the way its scenario should | Stuck sagas, and overload (orders missing their step deadline) |

It exits 1 if any invariant breaks, so CI runs it on every pull request and puts the
report in the job summary. A full sample report from a real run is in
[docs/bench-sample.md](docs/bench-sample.md). On one 2-vCPU, 7 GB machine with all
five services, RabbitMQ and Postgres local (`SAGA_STEP_TIMEOUT_MS=4000`):

- 200 orders at client concurrency 20: about 80 to 110 orders finished per second
  across six runs (five services; with the sixth, tracking, on the same two CPUs
  it is 63 to 71, see the tracking section), end-to-end p50 about 1.1 to 1.4 s and p95 about 1.5 to 1.8 s, with
  compensations settled about 1 s after the last order finished.
- Oversell test, 300 buyers for 50 units: 48 sold, 192 refused for lack of stock, 58
  cancelled, 2 units left (released by cancellations after the others had already
  been refused). Never 51.
- Where the time goes: the inventory step (p50 about 1 s) is mostly waiting for the
  outbox relays, which poll every 250 ms and publish at most 50 rows per poll, a
  ceiling of 200 events per second per service by construction. At concurrency 50
  with 60% cancellations (each cancel sends three compensations), 260 of 1,500
  orders across three runs missed the 4 s inventory deadline; the relay ceiling is
  the most likely cause (not yet profiled). Every consistency invariant still held: each of those orders was
  compensated correctly.

**What it found on its first run.** The bench broke on its very first run (default mix):
one unit of stock leaked in 200 orders, and in another run a cancelled order's
parcel stayed dispatched. The cause was the same race in all three participants. A
compensation (release, refund, recall) that ran at the same moment as its forward
step updated "the row if it exists", which cannot see the other transaction's
uncommitted insert, then wrote a tombstone with `ON CONFLICT DO NOTHING`, which
waited for that insert to commit and then silently did nothing. Now both sides
insert first and let the primary key decide who was first; the loser reads the
committed row again and acts on it (`services/inventory/src/stock.ts`,
`services/payment/src/ledger.ts`, `services/shipping/src/shipments.ts`). Fourteen
Postgres tests (`npm run test:db`) force each interleaving with two real
transactions, and the three race tests fail against the old code.

The dashboard has a lighter version: **Load burst** places 20 to 200 orders from your
browser (10 in flight) and shows throughput, time to finish and outcomes as the live
feed reports them, and the stats strip shows p50/p95 for each saga step.

<p align="center">
  <img src="docs/load-burst.png" alt="Load burst panel: 50 orders placed and finished, 51.1 orders per second, p50 644 ms and p95 848 ms to finish, outcomes 35 happy completed, 5 payment failed, 5 shipping failed, 5 cancel cancelled" width="100%" />
  <br>
  <em>Real screenshot of a 50-order burst on the same machine.</em>
</p>

## "Where is my order?": a customer tracking page built from events

No single service can answer a customer's real question. The order service knows the
status, payment knows what was charged and refunded, shipping knows the tracking
number. Calling all three on every page view couples the page to every service being
up. The tracking service (`services/tracking`, port 4100) does what microservices.io
calls CQRS: "a read-only 'replica' that is designed specifically to support that
query", kept up to date by subscribing to events
([pattern](https://microservices.io/patterns/data/cqrs.html)).

Open **http://localhost:4100/**, enter an order id and the email it was placed with,
and the page shows progress, the charge and any refund, the tracking number, the
items and a plain-English history. It updates every 2 seconds until the order is final.

<p align="center">
  <img src="docs/tracking.png" alt="Customer tracking page for a cancelled order: progress bar stopped after Paid, '$40.00 charged, refund issued', Not shipped, the item, and a seven-line history ending in 'Order cancelled (found it cheaper locally)'" width="60%" />
  <br>
  <em>Real screenshot: an order cancelled after payment, looked up by order id and email.</em>
</p>

How it works:

1. The service binds its own queue to all 15 event types, including the saga's
   compensation commands (`payment.refund`, `shipping.cancel`), and writes each event
   to a `tracking_journal` table keyed by event id, so a duplicate delivery is a no-op.
2. In the same transaction it folds that order's whole journal into one `order_view`
   row (`services/tracking/src/projection.ts`). The fold does not care about arrival
   order: status is "the terminal event if there is one, otherwise the furthest step
   seen", so a late `payment.completed` can never move a cancelled order back to paid.
   A unit test checks all 120 orderings of a five-event order give the same row.
3. A per-order advisory lock serializes two events for the same order arriving at
   once. Without it, two transactions each fold a journal missing the other's event
   and the last writer leaves a stale row; the test for this fails if the lock is removed.
4. **Rebuild** (`POST /projection/rebuild`, or automatically on start when
   `PROJECTION_VERSION` changes) builds a fresh table from the journal while the old
   one keeps serving, then swaps them in one short transaction that blocks journal
   inserts and first folds in whatever arrived during the build. Building a second
   table and switching is the approach Oskar Dudycz calls "the preferred way"
   ([article](https://event-driven.io/pl/rebuilding_event_driven_read_models/)). A test
   applies live events during a rebuild and fails if the catch-up step is removed.

Privacy: the lookup is a `POST` with the order id and email, so the email never lands
in a URL, a server log or browser history; an unknown order and a wrong email get the
identical `404`. The page is served with a strict CSP and renders all data as text.
The operator endpoints (a customer's order list, projection status, rebuild) follow
the same operator sign-in as the order service: open by default, token with
`OPERATOR_TOKEN`, off with `DASHBOARD_ENABLED=false`.

What it costs, measured on the same 2-vCPU machine (all six services, RabbitMQ and
Postgres on it):

- Lag from an event being committed to the read model having it: p50 184 ms, p95
  244 ms at about 3 orders per second; p50 344 ms, p95 1.6 s during a 200-order bench
  run. Most of it is the 250 ms outbox poll that every consumer waits on.
  `GET /projection` reports the live lag.
- Throughput: `npm run bench` (200 orders, concurrency 20) finished 63 to 71 orders per
  second over four runs with the tracking service running, and 79 to 81 over three
  runs with it stopped. On one small machine the sixth consumer competes for the same
  two CPUs; in a real deployment it would run on its own.
- A full rebuild of 1,113 orders from 7,065 journal events took 629 ms.
- Limitation: a read model only knows events it received. Orders placed before the
  tracking service first started are not in it (159 in our local test database). It
  does catch up on everything it missed while stopped, because its queue is durable:
  600 orders placed while it was down all appeared after restart.

`npm run bench` now also checks the read model: once the system settles, every
order's status, kept charge and live shipment in `order_view` must match the order,
payment and shipping databases. It held in every run, including 500-order runs at
concurrency 50 with 60% cancellations and 20% duplicate deliveries.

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
                              ┌────────────────────┐
                              │  Tracking Service   │  every event -> journal -> one
                              │  (read model, :4100)│  row per order for customers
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
| Services | 6 independent Node.js + TypeScript services (Order, Inventory, Payment, Shipping, Notification, Tracking) |
| Message broker | RabbitMQ (topic exchange, durable queues, dead-letter exchange, manual ack) |
| Databases | PostgreSQL, **one per service** — real service-boundary isolation, no shared schema |
| Coordination | Saga pattern with compensating transactions (Order Service orchestrates) |
| Reliability | Idempotent consumers, transactional outbox, retry-with-backoff, dead-letter queue |
| Operations | Alerts (dashboard banner + signed Slack/Mattermost webhook), Prometheus `/metrics` |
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

## "I ordered the wrong thing": customers cancel their own order

Shopify's own docs describe its self-serve cancellation as a *request* for items
"that haven't shipped yet", which the merchant then resolves
([Shopify Help](https://help.shopify.com/en/manual/orders/self-serve-returns)). Merchants
on its forum asked for years how a buyer could cancel from their order page, and one
asked the right question: "any lag in the process could lead to deliveries being
shipped which should have been canceled?"
([thread](https://community.shopify.com/t/how-can-customers-cancel-orders-on-an-ecommerce-platform/1482)).
Here the request is decided by the system in about a second, and that lag case is
handled and tested.

On the tracking page (http://localhost:4100/), an order that has not shipped shows
**Cancel this order**. The customer confirms, optionally gives a reason, and the page
shows "Cancellation requested", then "Cancelled at your request" with the refund, or
the reason it was refused.

<p align="center">
  <img src="docs/self-cancel.png" alt="Tracking page after a customer cancel: badge Cancelled, notice 'Cancelled at your request. Anything charged is refunded.', '$39.98 charged, refund issued', Not shipped, and a history with 'You asked to cancel this order', shipment stopped, refund requested, items released, 'Order cancelled (customer: ordered the wrong colour)'" width="60%" />
  <br>
  <em>Real screenshot, taken by driving the page in Chromium: a paid order cancelled by the customer.</em>
</p>

How it works, and why it is a message and not an HTTP call:

1. `POST :4100/track/cancel` with `{orderId, email, reason?}`. The tracking service
   checks the pair against its read model (wrong pair: the same `404` as tracking),
   refuses an order that already shipped or ended (`409`, with the reason), and
   otherwise, in **one transaction**, writes `order.cancel_requested` to its own
   outbox and the same event to its journal. The page shows "requested" at once, and
   when the relay's copy comes back over the bus it is skipped as a duplicate.
2. The tracking service does not own orders, so it cannot cancel one. The order
   service consumes the request under the order's row lock and decides with its own
   data: the email must match the order (`handleCustomerCancel` in
   `services/order/src/saga.ts`), and the order must still be in progress. Then it
   cancels exactly like an operator cancel: every compensation, then `order.cancelled`.
3. If the order shipped between the customer's click and the request arriving (the
   read model trails by a few hundred milliseconds), the order service publishes
   `order.cancel_rejected` with the reason, and the page says "We could not cancel this
   order: the order has already shipped". The customer is never left waiting.
4. If the order service is down, the request waits in RabbitMQ and is decided when it
   comes back. A synchronous call would have to fail the customer's click instead.

Guard rails: an advisory lock per order makes ten simultaneous clicks one request (a
Postgres test checks this); 20 wrong id/email pairs per IP per minute and the endpoint
answers `429`; cross-site requests are refused (`403`); the reason is capped at 200
characters. Shops that only cancel through support set `CUSTOMER_CANCEL=false`: the
button disappears and the endpoint answers `404`.

## API

| Method and path | What it does |
|---|---|
| `POST /orders` | Public. Place an order. Body: `customerEmail`, `items[]` of `{sku, quantity, unitPriceCents}`, optional `faults` (operator only: `403` otherwise when a token is set or the dashboard is off). Returns `201` with `id`, `totalCents`, `deadlineAt`; `400` with a `details` list naming every invalid field. |
| `GET /orders/:id` | Order status, `failed_step`, `failure_reason`, `deadline_at`, the full saga log, and a `timeline` with time since placed, time per step and each step's kind (`forward`, `failure`, `compensation`, `ignored`, `operator`). |
| `GET /orders?status=failed` | Latest 50 orders, optionally filtered by `pending`, `stock_reserved`, `paid`, `completed`, `failed` or `cancelled`. |
| `POST /orders/:id/cancel` | Cancel an in-flight order (optional `reason`). `202` with `previousStatus`; `409` if it already completed, failed or was cancelled; `404` if unknown. |
| `GET /events/stream` | Every saga transition, pushed live as Server-Sent Events (`event: saga`, `id` = saga log id). Resumes from `Last-Event-ID` or `?after=<id>`. At most `FEED_MAX_CLIENTS` (100) open streams, then `503`. |
| `GET /events?after=<id>&limit=<n>` | The same feed as JSON pages; `next` is the cursor for the following call. `?latest=<n>` returns the newest n. |
| `GET /stats?hours=24` | Saga health for orders placed in the window: counts per status, completion time p50/p95/max, p50/p95 for each step (`steps.inventory`, `steps.payment`, `steps.shipping`), failures per step, compensations, timeouts and late answers ignored. |
| `GET /dead-letters` | Messages waiting in each service's dead-letter queue (`order-saga`, `inventory`, `payment`, `shipping`, `notification`, `tracking`). |
| `GET /dead-letters/:queue?limit=20` | Up to 100 parked messages, oldest first: `messageId`, event, order, reason, attempts, when it was parked, replay count and the body as text. Messages stay in the queue. |
| `POST /dead-letters/:queue/replay` | Body `{"messageIds": [...]}` or `{"all": true}` (up to 500). Sends them back to that service with a fresh retry budget; returns `replayed` and `notFound`. |
| `POST /dead-letters/:queue/discard` | Body `{"messageIds": [...]}`. Drops them for good. |
| `GET /alerts` | Alerts firing and pending (`key`, `rule`, `severity`, `summary`, `value`, `threshold`, `since`), the last 20 notifications with how delivery went (`delivered`, `pending`, `failed`, `off`), the rules in force, and the webhook's host (never its URL). |
| `GET /metrics` | Prometheus text format 0.0.4 (see above). |
| `POST :4100/track` | Tracking service. Body `{"orderId", "email"}`. The customer view: `status`, `money`, `chargedCents`, `refundRequested`, `trackingNumber`, `items`, `history`, `final`, `asOf`. `404` for an unknown order or a wrong email (same body). The page is `GET :4100/track/`. |
| `POST :4100/track/cancel` | Tracking service, public. Body `{"orderId", "email", "reason"?}` (reason up to 200 characters). Asks the order service to cancel. `202` with `requested` (false if a request is already waiting) and the updated `order`; `409` if it shipped or ended; `404` for an unknown order or wrong email, or when `CUSTOMER_CANCEL=false`; `429` after 20 misses a minute; `403` from another site. The `POST /track` view now also has `canCancel` and `cancelRequest` (`state`: `pending`, `done`, `refused` or `overtaken`, and `refusal`). |
| `GET :4100/customers/:email/orders?limit=20` | Tracking service, operator. A customer's orders, newest first. |
| `GET :4100/projection` | Tracking service, operator. Read model version, order and event counts, lag p50/p95/max over 5 minutes, last rebuild. |
| `POST :4100/projection/rebuild` | Tracking service, operator. Rebuild the read model from its journal without downtime; `409` if one is running. |
| `GET /dashboard/` | The live saga dashboard (`GET /` redirects here). With `OPERATOR_TOKEN` set, redirects to `/login/` until you sign in. |
| `POST /auth/login` | Body `{"token": "..."}`. Sets the operator session cookie; `401` for a wrong token, `429` after 10 failures a minute, `403` from another site. Only with `OPERATOR_TOKEN`. |
| `POST /auth/logout`, `GET /auth/session` | Clear the cookie; report `{mode, authenticated}` (`mode` is `open`, `token` or `off`). |

Every row except `POST /orders`, `POST :4100/track`, `POST :4100/track/cancel` and `/health` is an operator
endpoint: with `OPERATOR_TOKEN` set it needs `Authorization: Bearer <token>` or the
session cookie, and with `DASHBOARD_ENABLED=false` it answers `404`.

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
npm run test:unit  # validation, saga state machine, bench logic; no infrastructure needed
npm run migrate && npm run test:db  # Postgres tests: reserve/release, charge/refund, dispatch/recall, read model, alert monitor
SAGA_STEP_TIMEOUT_MS=4000 npm run dev  # all six services, 4s step deadline
npm run test:saga  # in another terminal, with the same SAGA_STEP_TIMEOUT_MS
# add ALERT_INTERVAL_MS=1000 ALERT_WEBHOOK_URL=http://localhost:4999/hook to both
# commands and scenario 17 also checks the webhook (the test runs the receiver)
npm run bench      # load test + cross-database invariant checks (see above)
```

It runs 159 checks across 17 scenarios (with `OPERATOR_TOKEN` and the webhook set, as CI runs it): (1) happy path reaches `completed`; (2) payment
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
once and can be discarded; (14) the tracking read model shows the right status,
charge, refund and tracking number, needs the matching email, and a rebuild
reproduces it exactly; (15) operator access with a token; (16) a customer cancels
their own paid order from the tracking page and gets the refund and stock back, a
second click sends nothing new, a shipped order is refused with a reason, a request
that loses the race with the shipment is refused by the order service and the
refusal reaches the page, and a request with the wrong email never cancels; (17) a
dead letter fires a critical alert, `/metrics` shows it, the signed webhook receives
"firing", and discarding the message resolves it and sends "resolved". There's also a narrated walkthrough:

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
npm run migrate    # creates the six per-service databases (tables auto-create on boot)
npm run dev        # all six services in one terminal
# place an order:
curl -X POST http://localhost:4000/orders -H "Content-Type: application/json" \
  -d '{"customerEmail":"you@example.com","items":[{"sku":"WIDGET","quantity":2,"unitPriceCents":1500}]}'
# then open http://localhost:4000/ to watch it in the dashboard,
# or http://localhost:4100/ to track it as the customer (order id + email),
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

Brings up RabbitMQ, Postgres (with all six databases), Jaeger, and the six services
(customer tracking page on http://localhost:4100/). An existing Postgres volume from an
older version lacks `tracking_svc`; the tracking service creates it on first start.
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
- **The outbox relay polls.** Every 250 ms, 50 rows at a time: a ceiling of 200
  events per second per service, and the biggest share of each step's latency in
  `npm run bench`. A `NOTIFY` wake-up would cut the wait; at high throughput you'd switch to
  Postgres logical replication (change-data-capture, e.g. Debezium) so events publish
  the instant they're committed rather than on a poll interval.
- **The live feed fans out from each order-service replica.** Every replica
  `LISTEN`s and serves its own browsers, which is fine for an operator dashboard. For
  thousands of viewers you'd put the stream behind a dedicated push service and
  stop hitting the orders database per notification.
- **The read model refolds an order's whole journal on every event.** Cheap at about
  eight events per order, but it is six round trips per event. At scale you'd apply
  events in batches and backfill a new read model from the services' outbox tables
  (they keep sent rows) instead of starting empty.
- **Dead-letter queues have no alerting yet.** Inspection and replay exist (above); a
  real system also pages someone when a dead-letter queue grows.

## License

MIT
