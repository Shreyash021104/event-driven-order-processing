# Security Policy

## Supported versions

This project is a reference implementation, not a hosted service. Only the latest
commit on `main` receives fixes.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

1. Use GitHub's **"Report a vulnerability"** button on the repository's Security tab
   (private vulnerability reporting), or
2. If that is unavailable, contact the maintainer through the email on their GitHub
   profile.

Include what you found, how to reproduce it, and the impact you expect. You should get
an acknowledgement within 7 days. Please give us a reasonable window to fix the issue
before disclosing it publicly.

## Scope notes

- The `docker-compose.yml` credentials (`postgres` / `postgres`) and the open RabbitMQ
  and Postgres ports are for local development only. Do not expose this stack to the
  internet as is.
- Operator endpoints (dashboard, order list and detail, cancel, event feed, `/stats`,
  dead letters, tracking history and rebuild) are open by default for local use. Before
  anyone else can reach the services, set `OPERATOR_TOKEN` (16+ characters, for example
  `openssl rand -hex 32`) or `DASHBOARD_ENABLED=false`. See "Put it on the internet
  safely" in the README for how the token, session cookie, CSRF check and rate limit work.
- The `faults` field on `POST /orders` deliberately makes a service fail or hang. With
  `OPERATOR_TOKEN` set only operators may use it, and `DASHBOARD_ENABLED=false` refuses
  it; remove it before using this code for anything real.
- `POST :4100/track/cancel` is public by design: knowing an order id and its email
  is enough to cancel that order before it ships, the same proof as for tracking it.
  The order service re-checks the email against its own record before cancelling.
  Turn it off with `CUSTOMER_CANCEL=false` if that is too weak for your shop.
- `ALERT_WEBHOOK_URL` is a secret (a Slack or Mattermost incoming webhook URL lets
  anyone post to that channel). It is read from the environment only, never returned
  by the API (`GET /alerts` shows its host), never logged in full, and delivery errors
  say "HTTP 500" or "could not connect" without the URL. Redirects are not followed.
  Set `ALERT_WEBHOOK_SECRET` so your receiver can check the `X-Alert-Signature` header
  (HMAC-SHA256 over "<timestamp>.<body>"; reject timestamps older than 5 minutes).
- `GET /metrics` and `GET /alerts` are operator endpoints. A Prometheus scrape job needs
  the token when `OPERATOR_TOKEN` is set (`authorization: { credentials_file: ... }`).
  Alert summaries contain queue names and counts, never customer emails.
- One shared operator token, no per-user accounts: anyone with the token is a full operator.
