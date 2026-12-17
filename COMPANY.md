# Event-Driven Order Processing: company operating document

Run by Claude acting as the leadership team for Shreyash Patange. Updated after every leadership meeting (see `meetings/`).

## Product

**Name:** Event-Driven Order Processing (descriptive name; renaming is Shreyash's decision).

**Pitch:** A runnable Node.js + TypeScript reference for the hard parts of event-driven systems (sagas with compensation and deadlines, transactional outbox, idempotent consumers, a CQRS read model, distributed tracing) with an integration test that proves each one against real RabbitMQ and Postgres.

**Problem:** Saga articles show the happy path and a single rollback. Real systems also face hung services, late answers, customer cancellations, duplicate deliveries and the dual-write problem. Developers copying a tutorial inherit those gaps silently.

**Target user:** Backend developers (and interview candidates) who need to understand or bootstrap a saga-based order flow in Node.js, and teams evaluating whether they need a workflow engine.

## Competitors and how this differs

| Alternative | What it is | Difference |
|---|---|---|
| [Eventuate Tram Sagas](https://github.com/eventuate-tram/eventuate-tram-sagas) | Saga orchestration framework for Java (Spring Boot, Micronaut, Quarkus) | JVM only and a framework to adopt. This repo is a small Node.js codebase you can read end to end. |
| [Temporal](https://docs.temporal.io/design-patterns/saga-pattern) | Durable workflow engine; sagas via compensations registered in workflow code | Needs a Temporal cluster. This repo shows how to get deadlines and compensations with only Postgres and RabbitMQ, and where that stops scaling. |
| [ServiceControl / ServicePulse](https://docs.particular.net/servicecontrol/masstransit/) | Error queue and dead-letter monitoring for MassTransit, retries from a dashboard | A separate platform to run. This repo has dead-letter inspect, replay and discard built in. |
| [Saga Bus](https://d-e-a-n-f.github.io/saga-bus/docs) | "MassTransit-style saga orchestration library for TypeScript and Node.js", lists timeouts and compensation | A library. Its docs page does not mention a transactional outbox; this repo implements and tests one. |
| [freeCodeCamp: Saga pattern in Node.js](https://www.freecodecamp.org/news/the-saga-pattern-in-node-js-roll-back-distributed-transactions-across-microservices/) | Tutorial with NestJS, gRPC, PostgreSQL | Covers compensation in depth; no saga-level deadlines and no outbox. |

## Business model

Open source (MIT), free. Value to Shreyash: portfolio and interview credibility, and a base for paid consulting or courses on event-driven design if traction appears. Running cost for a user: $0 (local Postgres, RabbitMQ, Jaeger; no paid APIs). Measured (2026-12-15, one 2-vCPU, 7 GB machine, everything local): with five services `npm run bench` finished 80 to 110 orders per second at client concurrency 20 with end-to-end p50 about 1.1 to 1.4 s; the full integration suite runs in about 33 s with a 4 s step timeout. Capacity ceiling by construction: each service's outbox relay publishes at most 200 events per second (50 rows every 250 ms). With the sixth service (tracking read model) on the same two CPUs: 63 to 71 orders per second (79 to 81 with it stopped, same session), read model lag p50 184 ms / p95 244 ms at about 3 orders/s and p95 1.6 s during a bench, full rebuild of 1,113 orders in 629 ms.

## Status (updated 2026-12-17 06:10 IST)

| Seat | Status | Top risk |
|---|---|---|
| CEO | Customers can now act, not just read: self-service cancel from the tracking page | 0 users; no hosted demo yet |
| CPO | Place, track and cancel (until shipped) without an operator | Orders placed before tracking started are missing from the page |
| CTO | 92 unit + 29 Postgres + 143 integration checks + 10 bench invariants, all in CI with a token set | Outbox relay polling is the latency floor; fix waits on PR #2 |
| CISO | Public cancel is id + email, re-checked by the order service; 429 on misses, 403 cross-site, off switch | One shared operator token, no per-user accounts or audit trail |
| COO | CI exercises cancel end to end; compose passes `CUSTOMER_CANCEL` | Quick start unverified (Docker Hub refused from the build sandbox); v1.1.0 release needs Shreyash |
| CMO | Sixth real screenshot (customer cancel); README answers the question Shopify merchants asked | No homepage or hosted demo link for LAUNCH.md |
| CFO | No new service and no work for orders nobody cancels; bench invariants unchanged | Hosting cost not yet measured |
| GC | MIT; no new dependencies; SECURITY.md states the id + email ownership proof | Name is generic; no trademark clearance |

## Roadmap (prioritized)

1. [x] Saga step deadlines, customer cancellation, tombstoned compensations, late-answer handling [CPO/CTO] (2026-12-09)
2. [x] Input validation and partial-reservation stock leak fix [CTO] (2026-12-09)
3. [x] Live saga dashboard with SSE push, `/stats`, per-step timelines, scenario buttons and cancel [CMO/CPO] (2026-12-10)
4. [x] OpenTelemetry JS 3.0 upgrade, 8 moderate advisories to 0 (supersedes Dependabot #7) [CTO/CISO] (2026-12-14)
5. [x] Dead-letter queue inspection, replay and discard in the API and dashboard, plus the retry/DLQ fan-out fix [CPO/CTO] (2026-12-14)
6. [ ] One-command quick start that opens the dashboard, verified on a clean machine [COO/CPO]
7. [ ] Tagged v1.1.0 release: CHANGELOG cut and `package.json` at 1.1.0 (2026-12-15); the tag and GitHub release need Shreyash, because this automation is not allowed to push tags or create releases [COO, needs Shreyash]
8. [x] `npm run bench`: load test with cross-database invariant checks in CI, measured numbers in README, per-step latency in `/stats`, dashboard Load burst; fixed the compensation-vs-forward-step race in inventory, payment and shipping [CFO/CTO] (2026-12-15)
9. [ ] Merge the outbox relay lock fix (Shreyash's PR #2) [CTO, needs Shreyash]
10. [ ] Delayed-message deadlines (RabbitMQ delayed exchange) as an alternative to polling, with a benchmark [CTO]
11. [x] Order tracking read model: tracking service, customer page, order history, lag and blue/green rebuild, bench invariant [CPO/CTO] (2026-12-15)
12. [x] Operator sign-in for the dashboard and every operator endpoint (token, browser session, CSRF and brute-force protection), and the `DASHBOARD_ENABLED=false` leak fixed [CISO] (2026-12-16)
13. [ ] LAUNCH.md drafts (done 2026-12-15) and awesome-list submissions (sections still to verify) [CMO]
14. [ ] 3-5 good first issues (CODE_OF_CONDUCT.md done 2026-12-15) [COO/GC]
15. [ ] Dead-letter alerting: a `/stats` field and a webhook when a DLQ grows past a threshold [CTO/COO]
16. [ ] Outbox relay wake-up (`NOTIFY` on insert) and larger batches, measured with `npm run bench` (after Shreyash decides PR #2) [CTO/CFO]
17. [ ] Read model backfill from the services' outbox tables (orders placed before tracking started are missing) and batched event apply [CTO/CFO]
18. [x] Customer self-service cancel from the tracking page: `order.cancel_requested` through the tracking service's outbox, decided by the order service, refusals shown on the page [CPO/CTO] (2026-12-17)
19. [ ] Hosted public demo with `OPERATOR_TOKEN` set, linked as the repo homepage and from LAUNCH.md [CMO/COO, needs Shreyash for hosting]
20. [ ] Customer notifications with real content: tracking number and refund amount in the notification service's messages, from the read model [CPO]

## Launch readiness checklist (7 of 13)

- [x] LICENSE present (MIT) [GC]
- [x] Repo public [CEO]
- [ ] CI green on every PR [CTO/COO] (green on ours, now including race tests, the bench and customer cancel; Dependabot PRs untested by us)
- [ ] One-command quick start that works on a clean machine, free no-key path [CPO/COO] (`docker compose up --build` exists, not verified: Docker Hub unreachable from the build sandbox)
- [x] README as landing page with real demo and comparison vs alternatives [CPO/CMO] (2026-12-10: real dashboard screenshot, comparison table with sources)
- [x] SECURITY.md, Dependabot, least-privilege CI tokens, no secrets in repo, known vulnerabilities fixed [CISO] (2026-12-14: `npm audit --omit=dev` 0 vulnerabilities; 2026-12-16: operator sign-in, SECURITY.md scope notes updated)
- [x] Branch protection on main requiring CI status checks only [CISO/COO] (`build-and-test` required, 0 reviews; PRs merged under it)
- [ ] CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue and PR templates, good first issues [COO/CMO] (all done except good first issues)
- [ ] Semver tagged release with CHANGELOG.md [COO] (CHANGELOG 1.1.0 ready; tag and release must be created by Shreyash)
- [ ] Package or container publishing workflow prepared [COO]
- [x] Cost and business model section with measured numbers [CFO] (2026-12-15: throughput, latency and relay ceiling measured with `npm run bench`)
- [ ] Repo description, homepage and topics set [CMO] (description and 8 topics set; homepage missing)
- [x] LAUNCH.md drafted [CMO] (2026-12-15; subreddit rules marked unverified)

Launch ready: **no**.

## Open decisions for Shreyash

- Create the v1.1.0 release: tag `v1.1.0` on the merge commit of PR #14 (`ce35a4c`) and paste the `[1.1.0]` section of CHANGELOG.md as the release notes (GitHub, Releases, Draft a new release).

- Merge or close PR #2 (outbox relay lock fix). It fixes a real duplicate-publish bug, and the bench shows the relay is the biggest share of step latency; the follow-up wake-up fix touches the same function.
- Enable private vulnerability reporting (Settings, Security) so SECURITY.md's instructions work.
- Homepage URL for the repo (none set). If you host a demo, set `OPERATOR_TOKEN` there as a secret (for example `openssl rand -hex 32`), never in the repo.
- Review the eight open Dependabot PRs (#4, #5, #6, #8, #9, #10, #17, #18); #4 (Node 26 image), #9 (TypeScript 7) and #18 (@types/node 26) are majors.
- Before posting from LAUNCH.md: read r/node and r/javascript rules yourself (not verifiable from the build sandbox) and rewrite each draft in your own words.

## Sources

- Shopify Help, self-serve returns and cancellations (a request for unshipped items that the merchant resolves): https://help.shopify.com/en/manual/orders/self-serve-returns
- Shopify Community, customers cancelling orders (no native option in 2019, Google Forms workaround, "lag ... deliveries being shipped"): https://community.shopify.com/t/how-can-customers-cancel-orders-on-an-ecommerce-platform/1482
- Shopify Community, self-serve cancellation EU (vendor replies, anecdotal): https://community.shopify.com/t/wheres-the-self-serve-order-cancellation-eu-only/638959

- OWASP CSRF Prevention Cheat Sheet (SameSite is defense in depth; verify Origin; Sec-Fetch-Site): https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- Temporal Web UI configuration (auth off by default, OIDC only): https://docs.temporal.io/references/web-ui-configuration
- Cloudflare, Using timingSafeEqual (equality checks stop at the first mismatch): https://developers.cloudflare.com/workers/examples/protect-against-timing-attacks

- microservices.io, CQRS pattern (view database, replication lag): https://microservices.io/patterns/data/cqrs.html
- Oskar Dudycz, Rebuilding event-driven read models (build in parallel and switch; events during rebuild): https://event-driven.io/pl/rebuilding_event_driven_read_models/
- dev.to, CQRS pitfalls (stale read models, lag metrics; uncited): https://dev.to/alex_aslam/cqrs-pitfalls-why-your-read-model-is-stale-2f99
- Hacker News, Show HN guidelines: https://news.ycombinator.com/showhn.html

- Microsoft, Saga distributed transactions (no isolation, lost updates, dirty reads): https://learn.microsoft.com/sr-latn-rs/azure/architecture/reference-architectures/saga/saga
- Temporal omes load generator (load only, no business invariant checks described): https://github.com/temporalio/omes
- dev.to, Testing sagas with real failure scenarios: https://dev.to/pedrop3/testing-sagas-with-real-failure-scenarios-mog
- Contributor Covenant 2.1: https://www.contributor-covenant.org/version/2/1/code_of_conduct/

- RabbitMQ, Dead Letter Exchanges (dead-lettered messages keep their original routing keys): https://www.rabbitmq.com/docs/dlx
- OpenTelemetry, JavaScript SDK 3.0 announcement: https://opentelemetry.io/blog/2026/otel-js-sdk-3-0/
- Particular, ServiceControl MassTransit connector: https://docs.particular.net/servicecontrol/masstransit/
- masstransit-discuss, moving messages out of a RabbitMQ _error queue: https://groups.google.com/g/masstransit-discuss/c/sHOCyNdKo1A/m/1U7MATc6WVoJ

- Temporal, Saga pattern: https://docs.temporal.io/design-patterns/saga-pattern
- Microsoft Azure Architecture Center, Saga pattern: https://learn.microsoft.com/en-us/azure/architecture/patterns/saga
- microservices.io, Developing sagas part 1: https://microservices.io/post/microservices/2019/07/09/developing-sagas-part-1.html
- MassTransit, saga requests: https://masstransit.io/documentation/configuration/sagas/requests
- Eventuate Tram Sagas: https://github.com/eventuate-tram/eventuate-tram-sagas
- Saga Bus docs: https://d-e-a-n-f.github.io/saga-bus/docs
- Temporal Web UI (workflow event history timeline): https://docs.temporal.io/web-ui
- PostgreSQL NOTIFY (delivered on commit, payload under 8000 bytes): https://www.postgresql.org/docs/current/sql-notify.html
- HTML Standard, Server-sent events (Last-Event-ID, retry): https://html.spec.whatwg.org/multipage/server-sent-events.html
- freeCodeCamp, The Saga Pattern in Node.js: https://www.freecodecamp.org/news/the-saga-pattern-in-node-js-roll-back-distributed-transactions-across-microservices/

## Decision Log

- 2026-12-09: Shreyash approved running this repo with 0 required PR approvals while keeping the required `build-and-test` status check.
- 2026-12-09 22:10: First leadership meeting. Shipped saga step deadlines, customer cancellation and tombstoned compensations, bundled with input validation, a stock-leak fix and dependency/CI security hygiene. CMO's live dashboard is next. Minutes: [meetings/2026-12-09-2210.md](meetings/2026-12-09-2210.md)
- 2026-12-10 14:10: Second leadership meeting. Shipped the live saga dashboard (SSE push from Postgres LISTEN/NOTIFY, `/stats`, per-step timelines, scenario buttons, cancel), bundled with CSP and an off switch, a protobufjs audit fix, issue/PR templates and a README comparison table. CTO wanted the OpenTelemetry 2.x upgrade first; it is next. Minutes: [meetings/2026-12-10-1410.md](meetings/2026-12-10-1410.md)
- 2026-12-14 14:10: Third leadership meeting. Shipped dead-letter inspection, replay and discard (API, dashboard panel, timeline entries, `faults.crash`), built on a CTO correctness fix: retries and dead letters no longer fan out to every subscriber. Bundled the OpenTelemetry JS 3.0 upgrade (audit 8 to 0), CHANGELOG.md and a second real screenshot. Minutes: [meetings/2026-12-14-1410.md](meetings/2026-12-14-1410.md)
- 2026-12-15 06:10: Fourth meeting. Shipped `npm run bench` (CFO/CTO): load test plus nine cross-database invariant checks, run in CI, per-step latency in `/stats`, dashboard Load burst. Its first run found a compensation race (leaked stock, a shipped cancelled order); fixed in inventory, payment and shipping with 14 Postgres race tests. CPO (read model) and CISO (auth) were outweighed. Minutes: [meetings/2026-12-15-0610.md](meetings/2026-12-15-0610.md)
- 2026-12-15 22:10: Fifth meeting. Shipped the order tracking read model (CPO, under CTO's correctness conditions): a sixth service that builds one row per order from events, a customer page, lag and blue/green rebuild, and a bench invariant that it agrees with the services. Bundled v1.1.0 (COO) and LAUNCH.md (CMO). CISO's auth and COO's quick start were deferred. Minutes: [meetings/2026-12-15-2210.md](meetings/2026-12-15-2210.md)
- 2026-12-16 14:10: Sixth meeting. Shipped operator sign-in (CISO): one `OPERATOR_TOKEN` gates every operator endpoint on the order and tracking services, with a `/login/` page, HMAC session cookie, CSRF check and 429 on guessing. Fixed a leak found in the meeting: `DASHBOARD_ENABLED=false` left the order list (emails), cancel, feed, stats and fault injection open. CI now runs everything secured. CPO's self-service cancel is next. Minutes: [meetings/2026-12-16-1410.md](meetings/2026-12-16-1410.md)
- 2026-12-17 06:10: Seventh meeting. Shipped customer self-service cancel (CPO, built event-driven as CTO proposed): the tracking page sends `order.cancel_requested` through its own outbox, the order service re-checks the email and cancels or answers `order.cancel_rejected`, and the page shows the outcome. CTO's DLQ alerting and CFO's backfill were outweighed. Minutes: [meetings/2026-12-17-0610.md](meetings/2026-12-17-0610.md)
