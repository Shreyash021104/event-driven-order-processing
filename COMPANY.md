# Event-Driven Order Processing: company operating document

Run by Claude acting as the leadership team for Shreyash Patange. Updated after every leadership meeting (see `meetings/`).

## Product

**Name:** Event-Driven Order Processing (descriptive name; renaming is Shreyash's decision).

**Pitch:** A runnable Node.js + TypeScript reference for the hard parts of event-driven systems (sagas with compensation and deadlines, transactional outbox, idempotent consumers, distributed tracing) with an integration test that proves each one against real RabbitMQ and Postgres.

**Problem:** Saga articles show the happy path and a single rollback. Real systems also face hung services, late answers, customer cancellations, duplicate deliveries and the dual-write problem. Developers copying a tutorial inherit those gaps silently.

**Target user:** Backend developers (and interview candidates) who need to understand or bootstrap a saga-based order flow in Node.js, and teams evaluating whether they need a workflow engine.

## Competitors and how this differs

| Alternative | What it is | Difference |
|---|---|---|
| [Eventuate Tram Sagas](https://github.com/eventuate-tram/eventuate-tram-sagas) | Saga orchestration framework for Java (Spring Boot, Micronaut, Quarkus) | JVM only and a framework to adopt. This repo is a small Node.js codebase you can read end to end. |
| [Temporal](https://docs.temporal.io/design-patterns/saga-pattern) | Durable workflow engine; sagas via compensations registered in workflow code | Needs a Temporal cluster. This repo shows how to get deadlines and compensations with only Postgres and RabbitMQ, and where that stops scaling. |
| [Saga Bus](https://d-e-a-n-f.github.io/saga-bus/docs) | "MassTransit-style saga orchestration library for TypeScript and Node.js", lists timeouts and compensation | A library. Its docs page does not mention a transactional outbox; this repo implements and tests one. |
| [freeCodeCamp: Saga pattern in Node.js](https://www.freecodecamp.org/news/the-saga-pattern-in-node-js-roll-back-distributed-transactions-across-microservices/) | Tutorial with NestJS, gRPC, PostgreSQL | Covers compensation in depth; no saga-level deadlines and no outbox. |

## Business model

Open source (MIT), free. Value to Shreyash: portfolio and interview credibility, and a base for paid consulting or courses on event-driven design if traction appears. Running cost for a user: $0 (local Postgres, RabbitMQ, Jaeger; no paid APIs). Measured this run: full integration suite runs in about 40 seconds on one machine with a 4s step timeout.

## Status (updated 2026-12-10 14:10 IST)

| Seat | Status | Top risk |
|---|---|---|
| CEO | Live saga dashboard shipped; product is now visible in one page | 0 users; not launched |
| CPO | Dashboard, `/stats` and per-step timelines answer "what happened to my order?" | No one-command quick start that opens the dashboard on a clean machine |
| CTO | 26 unit + 55 integration checks; live feed handles out-of-order commits | OpenTelemetry 1.x; Dependabot #7 (OTel 2.x) fails CI; PR #2 still open |
| CISO | Dashboard behind strict CSP, text-only rendering, off switch, connection cap; 8 moderate advisories | Dashboard has no auth; must stay off on exposed deployments |
| COO | Issue and PR templates added; CI green | 7 Dependabot PRs waiting; no release or CHANGELOG |
| CMO | Real dashboard screenshot and comparison table in README | No LAUNCH.md, no homepage |
| CFO | $0 running cost; live feed measured at about 2 MB per 100 viewers, one DB connection | No throughput benchmark yet |
| GC | MIT; no new dependencies this run | Name is generic; no trademark clearance |

## Roadmap (prioritized)

1. [x] Saga step deadlines, customer cancellation, tombstoned compensations, late-answer handling [CPO/CTO] (2026-12-09)
2. [x] Input validation and partial-reservation stock leak fix [CTO] (2026-12-09)
3. [x] Live saga dashboard with SSE push, `/stats`, per-step timelines, scenario buttons and cancel [CMO/CPO] (2026-12-10)
4. [ ] OpenTelemetry 2.x upgrade, clearing the last 8 moderate advisories and unblocking Dependabot #7 [CTO/CISO] (next)
5. [ ] Dead-letter queue inspection and replay, in the API and the dashboard [CTO/COO]
6. [ ] One-command quick start that opens the dashboard, verified on a clean machine [COO/CPO]
7. [ ] Tagged v1.1.0 release with CHANGELOG.md [COO]
8. [ ] Measured throughput and p95 completion time under load, published in README [CFO/CTO]
9. [ ] Merge the outbox relay lock fix (Shreyash's PR #2) [CTO, needs Shreyash]
10. [ ] Delayed-message deadlines (RabbitMQ delayed exchange) as an alternative to polling, with a benchmark [CTO]
11. [ ] Order read model: per-customer order history endpoint built from events [CPO]
12. [ ] Optional auth for the dashboard and write endpoints (token or basic auth) so it can run exposed [CISO]
13. [ ] LAUNCH.md drafts and awesome-list submissions, using the dashboard screenshot [CMO]
14. [ ] CODE_OF_CONDUCT.md and 3-5 good first issues [COO/GC]

## Launch readiness checklist (5 of 13)

- [x] LICENSE present (MIT) [GC]
- [x] Repo public [CEO]
- [ ] CI green on every PR [CTO/COO] (green on ours; Dependabot #7 fails, needs the OTel 2.x work)
- [ ] One-command quick start that works on a clean machine, free no-key path [CPO/COO] (`docker compose up --build` exists, not verified: Docker Hub unreachable from the build sandbox)
- [x] README as landing page with real demo and comparison vs alternatives [CPO/CMO] (2026-12-10: real dashboard screenshot, comparison table with sources)
- [x] SECURITY.md, Dependabot, least-privilege CI tokens, no secrets in repo [CISO] (8 moderate advisories remain, roadmap item 4)
- [x] Branch protection on main requiring CI status checks only [CISO/COO] (`build-and-test` required, 0 reviews; PRs merged under it)
- [ ] CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue and PR templates, good first issues [COO/CMO] (CONTRIBUTING and templates done; Code of Conduct and good first issues missing)
- [ ] Semver tagged release with CHANGELOG.md [COO]
- [ ] Package or container publishing workflow prepared [COO]
- [ ] Cost and business model section with measured numbers [CFO] (cost stated, live feed measured; throughput not measured)
- [ ] Repo description, homepage and topics set [CMO] (description and 8 topics set; homepage missing)
- [ ] LAUNCH.md drafted [CMO]

Launch ready: **no**.

## Open decisions for Shreyash

- Merge or close PR #2 (outbox relay lock fix). It fixes a real duplicate-publish bug.
- Enable private vulnerability reporting (Settings, Security) so SECURITY.md's instructions work.
- Homepage URL for the repo (none set).
- Review the 7 Dependabot PRs (#4 to #10). Six are green; #7 (OpenTelemetry group) fails CI and will be handled by roadmap item 4.

## Sources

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
