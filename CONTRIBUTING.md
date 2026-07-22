# Contributing

## `main` is protected

Every change goes through a pull request — CI must pass and a review is required
before anything merges. Fork, branch off `main`, open a PR into `main`.

## Before you open a PR

1. **Read the README's "hardest decisions" section.** It explains why consumers are
   idempotent, why publishing goes through the transactional outbox, and why the saga
   compensates the way it does. A PR that "simplifies" one of those away will
   reintroduce the exact bug it prevents (double-charges, stuck orders, lost events).
2. **Run the saga test** (`npm run test:saga`, with `npm run dev` running) before
   pushing. It exercises the happy path, both compensation paths, and idempotency
   against a real broker + databases.
3. **If you touch event handling**, keep it idempotent and publish via the outbox
   (`enqueue`), never by calling `publish` directly inside a transaction.

## License

MIT
