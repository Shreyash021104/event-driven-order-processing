# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Alerts and Prometheus metrics. The order service checks the system every
  `ALERT_INTERVAL_MS` (15 s) for messages in any dead-letter queue, open orders past
  their saga deadline (watchdog behind), an outbox event older than 30 s, a failure
  rate of 50% or more over 15 minutes (10+ orders), and RabbitMQ unreachable. Alerts
  go pending, firing and resolved; firing ones show in a banner at the top of the
  dashboard and at `GET /alerts`. With `ALERT_WEBHOOK_URL` set, each alert that fires
  or resolves is POSTed as JSON whose `text` field Slack and Mattermost incoming
  webhooks display as is, signed with `ALERT_WEBHOOK_SECRET`. Notices are stored in
  the same transaction as the alert change and sent in order with retries (8 tries,
  exponential backoff), and only one replica evaluates at a time (advisory lock).
  `GET /metrics` serves orders by status, dead letters per queue, outbox backlog,
  orders past deadline, broker up, step and completion latency, and alerts firing in
  the Prometheus text format, with no new dependency. 19 unit tests, 8 Postgres
  tests, integration scenario 17 (13 checks) with a real signed webhook receiver.
- Customer self-service cancel. The tracking page shows "Cancel this order" until the
  order ships; `POST :4100/track/cancel` (order id + email, optional reason). The
  tracking service sends a new `order.cancel_requested` event through its own outbox;
  the order service checks the email and cancels with the usual compensations, or
  answers with a new `order.cancel_rejected` event that the page shows. The read model
  (now `PROJECTION_VERSION` 2, rebuilt automatically on start) adds `cancelRequest`
  and `canCancel`. `CUSTOMER_CANCEL=false` turns it off. Integration scenario 16
  (20 checks), 8 unit tests and 5 Postgres tests.
- Operator sign-in. Set `OPERATOR_TOKEN` and every operator endpoint on the order and
  tracking services needs `Authorization: Bearer <token>` or a browser session from
  the new `/login/` page (HttpOnly, SameSite=Strict, HMAC-signed, 12 hours). Constant
  time token comparison, a same-origin check on cookie-authenticated writes, and `429`
  after 10 bad credentials per IP per minute. `GET /auth/session`, `POST /auth/login`,
  `POST /auth/logout`. The dashboard shows who is signed in and a Sign out button, or
  a warning badge when it is open.
- Integration scenario 15 (28 checks) and 16 unit tests for the access rules. CI now
  runs the whole suite, including the bench, with `OPERATOR_TOKEN` set.

### Fixed
- The integration suite left a copy of its deliberately unparseable message in
  `tracking.dead` on every run (the tracking service also consumes
  `inventory.release`). Found by the new dead-letter alert on its first run; scenario
  13 now checks that copy is parked and discards it.

### Security
- `DASHBOARD_ENABLED=false` now really closes the operator surface. Before, it hid
  the dashboard and dead letters but left `GET /orders` (customer emails),
  `GET /orders/:id`, `POST /orders/:id/cancel`, `/events`, `/events/stream`, `/stats`
  and `faults` open to anyone. These now answer `404` (and `faults` `403`) in that mode.
  If you relied on `GET /orders/:id` with the dashboard off, use the tracking service's
  `POST /track` or set `OPERATOR_TOKEN` instead.

### Changed
- `enqueue()` in `shared/src/outbox.ts` now returns the event it queued.

## [1.1.0] - 2026-12-15

Everything that landed on `main` since 1.0.0. New: saga deadlines and cancellation,
the live dashboard, dead-letter replay, `npm run bench`, and the customer tracking
read model. No breaking API changes; existing databases and RabbitMQ queues keep working.

### Added
- Tracking service (`services/tracking`, port 4100): a CQRS read model built only
  from bus events. Customer page at `/track/` (order id + email), `POST /track`,
  and operator endpoints `GET /customers/:email/orders`, `GET /projection` (lag,
  counts, version) and `POST /projection/rebuild` (blue/green, no downtime). Rebuilds
  automatically on start when the fold version changes; creates its own database if
  an older Docker volume lacks it.
- `npm run bench` checks that the read model agrees with the order, payment and
  shipping databases once the run settles (skipped if the tracking service is down).
- Integration scenario 14 (16 checks) and Postgres tests for the read model:
  concurrent events for one order, rebuild during live traffic, one rebuild at a time.
- `npm run bench`: load test with cross-database invariant checks. Places a mix of
  happy, declined, shipping-failure and cancelled orders (plus duplicate
  deliveries) at a chosen concurrency, reports throughput and end-to-end and
  per-step latency, then verifies stock, payments and shipments across all five
  databases. Exits 1 on any broken invariant; CI runs it on every pull request.
- `GET /stats` now includes p50/p95 per saga step (`steps.inventory`,
  `steps.payment`, `steps.shipping`), shown as a strip on the dashboard.
- Dashboard "Load burst" panel: 20 to 200 orders from the browser with throughput,
  time-to-finish and outcomes. New seeded SKU `BURST` so bursts never use up the
  demo stock.
- `npm run test:db`: Postgres race tests that force each interleaving of a forward
  step and its compensation with two real transactions.
- Dead-letter queue inspection, replay and discard: `GET /dead-letters`,
  `GET /dead-letters/:queue`, `POST /dead-letters/:queue/replay`,
  `POST /dead-letters/:queue/discard`, and a Dead letters panel and tile on the
  dashboard. Replays and discards are recorded in the order's saga timeline.
- `faults.crash` fault injection (`inventory`, `payment`, `shipping`) and a
  "Payment crashes (dead letter)" dashboard scenario.
- Live saga dashboard with Server-Sent Events, `GET /events`, `GET /stats` and
  per-step timelines.
- Saga step deadlines, customer cancellation and tombstoned compensations.

### Fixed
- A compensation running at the same moment as its forward step could be lost.
  Release, refund and recall updated "the row if it exists" (blind to the other
  transaction's uncommitted insert) and then wrote a tombstone with
  `ON CONFLICT DO NOTHING`, which silently did nothing once that insert committed.
  Seen in the bench as a leaked unit of stock and a dispatched shipment for a
  cancelled order; the same pattern could leave a cancelled order charged. Forward
  steps and compensations now both insert first and the loser re-reads the row.
- Retries were republished to the topic exchange, so every service subscribed to
  that event received the retry. They now go back to the failing queue only.
- A message dead-lettered by one service was copied into every subscriber's
  dead-letter queue (routing by event name). Each service now parks its failures
  in its own queue; the old bindings are removed on startup.
- Negative or fractional quantities and partial reservations could corrupt stock.

### Changed
- OpenTelemetry JS SDK 3.0 (`@opentelemetry/sdk-trace` replaces the deprecated
  `@opentelemetry/sdk-trace-base`). Clears the 8 moderate `npm audit` advisories.
  Node.js 22.15 or newer is now required.
