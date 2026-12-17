# Launch drafts (DRAFTS, not posted)

Everything here is a draft for Shreyash to rewrite in his own words. Nothing has been posted anywhere.
If a platform asks you to label AI-assisted content (for example X's "Made with AI" label), follow that rule.
Every number below comes from a command run on 2026-12-15 on one 2-vCPU, 7 GB machine with all services, RabbitMQ and Postgres local. Re-run before posting and use your own numbers.

## Raw facts (verified in this repo)

- Six Node.js + TypeScript services over RabbitMQ, one Postgres database each: order (saga orchestrator), inventory, payment, shipping, notification, tracking (read model).
- `npm run test:saga`: 159 checks in 17 scenarios against the real running system (hung services, late answers, cancel races, duplicate deliveries, dead-letter replay, read model, operator access, customer cancel, alerts with a real signed webhook). Counts as of 2026-12-17.
- `npm run test:unit`: 111 tests. `npm run test:db`: 37 Postgres tests that force race interleavings with two real transactions.
- Alerts: a dead letter, an order the deadline watchdog missed, a stuck outbox, a 50% failure rate or RabbitMQ down fires an alert on the dashboard and to a Slack or Mattermost webhook (HMAC signed, retried in order). One check costs 16 ms p50 with 100,000 orders. `GET /metrics` serves Prometheus text without a client library.
- The alert's first run found a dead letter the project's own test suite had been leaving in `tracking.dead` on every run.
- `npm run bench`: 200 orders at concurrency 20 finished 63 to 71 orders per second with all six services on the same two CPUs (79 to 81 with the tracking service stopped). Ten invariants checked across five databases after every run.
- The bench broke on its first run: one unit of stock leaked in 200 orders, and in another run a cancelled order stayed shipped. Cause: a compensation and its forward step running at the same moment (README, "What it found on its first run").
- Tracking read model lag: p50 184 ms, p95 244 ms at about 3 orders per second; p95 1.6 s under the 200-order bench. A rebuild of 1,113 orders from 7,065 events took 629 ms.
- Known limitation: on two CPUs at concurrency 50 with 60% cancellations, about 1 in 5 orders miss the 4 s step deadline. Every one of them is compensated correctly (no money or stock lost), but it is overload.
- MIT licensed. Running cost: $0 (local Postgres, RabbitMQ, Jaeger; no paid APIs).

## Show HN

Rule check: "Show HN is for something you've made that other people can play with", and "Please don't ask friends to upvote or comment." Title must begin with "Show HN". Source: https://news.ycombinator.com/showhn.html

- Angle: a saga reference you can break on purpose and watch recover, with a load test that checks money and stock afterwards.
- Draft title: Show HN: A Node.js saga demo with a load test that checks no money or stock leaks
- Draft text:
  I kept reading saga tutorials that show one rollback and stop. So I built a small order system (6 services, RabbitMQ, Postgres per service) and a bench that places 200 overlapping orders, cancels some mid-flight, redelivers some events twice, then reads all the databases and checks nobody got charged for an order that didn't ship.
  It failed on the first run. One unit of stock leaked. A refund racing a charge could miss it too.
  There's a dashboard to trigger failures and a customer tracking page built only from events.
  Limits: it's a reference app, not a library. On 2 CPUs it does about 65 orders/s and starts missing deadlines past that.
- Add one thing only you know: why you built this / what broke / what you learned.

## Reddit: r/node

Rule check: NOT VERIFIED. We could not read r/node's own rules page from the build environment; a third-party directory lists it as "Unofficial Node.js subreddit" with no rule text. Read the sidebar and rules at https://www.reddit.com/r/node/ before posting.

- Angle: the race condition is the interesting part, not the project.
- Draft title: My saga compensations had a race I only found by load testing
- Draft text:
  Pattern I copied from tutorials: refund = "update the payment row if it exists, else write a tombstone with ON CONFLICT DO NOTHING". Under concurrency the update can't see the charge that's mid-commit, and the insert waits for it, then does nothing. Customer stays charged.
  Found it with a bench that checks invariants across 5 databases after 200 orders. Fix and 14 Postgres race tests in the repo.
  Still slow on 2 CPUs because the outbox relay polls every 250 ms.
- Add one thing only you know: why you built this / what broke / what you learned.

## Reddit: r/javascript

Rule check: NOT VERIFIED from the subreddit itself. A third-party listing quotes its description as "Please keep self promotion to a minimum/reasonable level." Read https://www.reddit.com/r/javascript/ rules before posting, and only post if you also take part in other threads there.

- Angle: CQRS read model in plain TypeScript, with tests for the two bugs everyone hits.
- Draft text:
  Built a customer "where is my order" page that never calls the order, payment or shipping service. It folds bus events into one row per order. Two bugs I had to test for: two events for the same order applied at once (fixed with a per-order advisory lock) and events landing during a rebuild (fixed by catching up at the swap). Lag is about 200 ms at low load, over a second under a burst.
- Add one thing only you know: why you built this / what broke / what you learned.

## X (under 280 characters)

- Angle: one concrete bug.
- Draft: My saga refund code passed every test, then a 200-order load test found a customer still charged for a cancelled order. Race between charge and refund. Fixed, with 14 Postgres race tests. Node + RabbitMQ, MIT: <repo link>
- Add one thing only you know: why you built this / what broke / what you learned.

## LinkedIn

- Angle: what testing distributed systems taught you.
- Draft:
  I built an event-driven order system to learn sagas properly. 6 services, RabbitMQ, a Postgres database each.
  The most useful thing in it is not a service. It is a load test that checks, after 200 overlapping orders, that no stock leaked and nobody was charged for an order that didn't ship. It found a real race on its first run.
  It is still a reference app. On 2 CPUs it tops out around 65 orders a second.
  Code and numbers are in the README.
- Add one thing only you know: why you built this / what broke / what you learned.

## Awesome lists (candidates, NOT VERIFIED)

We could not read these lists from the build environment, so sections and contribution rules are unconfirmed. Check each list's README and contributing guide (many require a minimum age or star count) before opening a pull request.

- mfornos/awesome-microservices: look for a section on sagas, examples or reference applications.
- sindresorhus/awesome-nodejs: probably not a fit unless it has a section for example applications; it focuses on packages.

## Timing

Launch after the repo has a tagged release and a verified one-command quick start, so people who try it in the first hour succeed.
