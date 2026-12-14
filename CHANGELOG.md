# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). No version has been tagged yet; entries
below are what has landed on `main` since 1.0.0.

## [Unreleased]

### Added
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
