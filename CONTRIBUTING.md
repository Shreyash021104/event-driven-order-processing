# Contributing

## `main` is protected

Every change goes through a pull request, and the `build-and-test` CI check must
pass before anything merges. Fork, branch off `main`, open a PR into `main`.

## Before you open a PR

1. **Read the README's "hardest decisions" section.** It explains why consumers are
   idempotent, why publishing goes through the transactional outbox, and why the saga
   compensates the way it does. A PR that "simplifies" one of those away will
   reintroduce the exact bug it prevents (double-charges, stuck orders, lost events).
2. **Run the tests** before pushing: `npm run test:unit` (no infrastructure needed),
   `npm run test:db` (needs Postgres, after `npm run migrate`), then
   `npm run test:saga` and `npm run bench` with `SAGA_STEP_TIMEOUT_MS=4000 npm run dev` running. The
   saga test exercises the happy path, every compensation path, step deadlines,
   cancellation, late answers and idempotency against a real broker + databases.
3. **If you touch event handling**, keep it idempotent and publish via the outbox
   (`enqueue`), never by calling `publish` directly inside a transaction.
4. **If you add a compensation**, make it safe to run when its forward step never
   happened (record a tombstone), because timeouts and cancellations send it
   without knowing how far the order got. Make it safe to run at the *same time* as
   its forward step too: insert first and let the primary key decide (see
   `services/inventory/src/stock.ts`), and add a race test under `test:db`.

## Code of conduct

Be kind and assume good intent. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Reporting security issues

Please don't open a public issue. See [SECURITY.md](SECURITY.md).

## License

MIT
