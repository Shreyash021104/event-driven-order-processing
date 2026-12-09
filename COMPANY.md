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

## Status (updated 2026-12-09 22:10 IST)

| Seat | Status | Top risk |
|---|---|---|
| CEO | First meeting held; deadlines + cancel shipped | 0 users; repo public but not launched |
| CPO | Hung services and cancellation now handled | No visual way to watch a saga except logs and Jaeger |
| CTO | 3 correctness bugs fixed, 16 unit + 36 integration checks | Outbox relay duplicate publish (Shreyash's PR #2) still open |
| CISO | 27 advisories down to 8 moderate; SECURITY.md, Dependabot, CI least privilege | Remaining OpenTelemetry 1.x advisories need a 2.x upgrade |
| COO | CI uses `npm ci` + unit tests | Docker compose not verified in this environment |
| CMO | README has API section and real demo output | No LAUNCH.md, no homepage |
| CFO | $0 running cost | Effort only pays off if people find it |
| GC | MIT license, deps MIT/Apache/BSD | Name is generic; no trademark clearance done |

## Roadmap (prioritized)

1. [x] Saga step deadlines, customer cancellation, tombstoned compensations, late-answer handling [CPO/CTO] (2026-12-09)
2. [x] Input validation and partial-reservation stock leak fix [CTO] (2026-12-09)
3. [ ] Live saga dashboard: a page served by the order service showing orders and each saga timeline, with buttons to place orders with faults and cancel [CMO/CPO]
4. [ ] Dead-letter queue inspection and replay API (list, inspect, replay a dead-lettered message after a fix) [CTO/COO]
5. [ ] Merge the outbox relay lock fix (Shreyash's PR #2) [CTO, needs Shreyash]
6. [ ] One-command quick start that also runs the demo, verified on a clean machine [COO]
7. [ ] OpenTelemetry 2.x upgrade, clearing the last 8 moderate advisories [CISO/CTO]
8. [ ] Measured throughput and p95 completion time under load, published in README [CFO/CTO]
9. [ ] Delayed-message deadlines (RabbitMQ delayed exchange) as an alternative to polling, with a benchmark [CTO]
10. [ ] Order read model: per-customer order history endpoint built from events [CPO]
11. [ ] Tagged v1.1.0 release with CHANGELOG.md [COO]
12. [ ] LAUNCH.md drafts and awesome-list submissions [CMO]
13. [ ] Good first issues (3-5) and issue/PR templates [COO/CMO]

## Launch readiness checklist (3 of 13)

- [x] LICENSE present (MIT) [GC]
- [x] Repo public [CEO]
- [ ] CI green on every PR [CTO/COO] (green on this PR; keep watching)
- [ ] One-command quick start that works on a clean machine, free no-key path [CPO/COO] (`docker compose up --build` exists, not verified this run)
- [ ] README as landing page with real demo and comparison vs alternatives [CPO/CMO] (demo yes; comparison table not yet in README)
- [x] SECURITY.md, Dependabot, least-privilege CI tokens, no secrets in repo [CISO] (8 moderate advisories remain, roadmap item 7)
- [ ] Branch protection on main requiring CI status checks only [CISO/COO] (set: `build-and-test` required, 0 reviews; tick after first merge under it)
- [ ] CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue and PR templates, good first issues [COO/CMO] (CONTRIBUTING only)
- [ ] Semver tagged release with CHANGELOG.md [COO]
- [ ] Package or container publishing workflow prepared [COO]
- [ ] Cost and business model section with measured numbers [CFO] (cost stated; throughput not measured)
- [ ] Repo description, homepage and topics set [CMO] (description and 8 topics set; homepage missing)
- [ ] LAUNCH.md drafted [CMO]

Launch ready: **no**.

## Open decisions for Shreyash

- Merge or close PR #2 (outbox relay lock fix). It fixes a real duplicate-publish bug.
- Enable private vulnerability reporting (Settings, Security) so SECURITY.md's instructions work.
- Homepage URL for the repo (none set).

## Sources

- Temporal, Saga pattern: https://docs.temporal.io/design-patterns/saga-pattern
- Microsoft Azure Architecture Center, Saga pattern: https://learn.microsoft.com/en-us/azure/architecture/patterns/saga
- microservices.io, Developing sagas part 1: https://microservices.io/post/microservices/2019/07/09/developing-sagas-part-1.html
- MassTransit, saga requests: https://masstransit.io/documentation/configuration/sagas/requests
- Eventuate Tram Sagas: https://github.com/eventuate-tram/eventuate-tram-sagas
- Saga Bus docs: https://d-e-a-n-f.github.io/saga-bus/docs
- freeCodeCamp, The Saga Pattern in Node.js: https://www.freecodecamp.org/news/the-saga-pattern-in-node-js-roll-back-distributed-transactions-across-microservices/

## Decision Log

- 2026-12-09: Shreyash approved running this repo with 0 required PR approvals while keeping the required `build-and-test` status check.
- 2026-12-09 22:10: First leadership meeting. Shipped saga step deadlines, customer cancellation and tombstoned compensations, bundled with input validation, a stock-leak fix and dependency/CI security hygiene. CMO's live dashboard is next. Minutes: [meetings/2026-12-09-2210.md](meetings/2026-12-09-2210.md)
