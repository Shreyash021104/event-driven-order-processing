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
- The `faults` field on `POST /orders` deliberately makes a service fail or hang. It is
  a demo and test affordance; disable or remove it before using this code for anything
  real.
