import { createHmac, timingSafeEqual } from "node:crypto";

// Operator alerts: the order service watches the health of the whole system
// and tells a human when something needs them, instead of waiting for someone
// to open the dashboard.
//
// This file is the pure part (no database, no network), so every rule and
// every state change is unit tested:
//   1. evaluate(snapshot, rules)  -> which problems exist right now
//   2. transition(prev, observed) -> how each alert's state changes, and which
//                                    changes must be sent to the webhook
//   3. webhookBody / signBody     -> what is sent, and how a receiver checks it
//
// The database part (store, lock, delivery loop) is in monitor.ts.

export type Severity = "warning" | "critical";
export type AlertRule = "dead_letters" | "orders_past_deadline" | "outbox_backlog" | "failure_rate" | "broker_unreachable";
export const ALERT_RULES: AlertRule[] = ["dead_letters", "orders_past_deadline", "outbox_backlog", "failure_rate", "broker_unreachable"];

export interface AlertRules {
  /** How often the monitor checks (ms). */
  intervalMs: number;
  /** A problem must last this long before it fires (ms). 0 = fire on first sight. */
  forMs: number;
  /** A dead-letter queue alerts when it holds MORE than this many messages. */
  dlqThreshold: number;
  /** The order service's oldest unsent outbox row may be this old (ms) before it alerts. */
  outboxAgeMs: number;
  /** An open order may be this far past its deadline (ms) before it alerts: the watchdog should have failed it. */
  deadlineGraceMs: number;
  /** Share of finished orders that failed, in the window, that alerts (0..1). */
  failureRate: number;
  /** Fewer finished orders than this in the window never alert on rate (too little data). */
  failureMin: number;
  /** Window for the failure rate (minutes). */
  failureWindowMin: number;
}

export const DEFAULT_RULES: AlertRules = {
  intervalMs: 15_000,
  forMs: 0,
  dlqThreshold: 0,
  outboxAgeMs: 30_000,
  deadlineGraceMs: 30_000,
  failureRate: 0.5,
  failureMin: 10,
  failureWindowMin: 15,
};

function intVar(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got "${raw}"`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}, got ${n}`);
  return n;
}

/** Read the thresholds from ALERT_* variables. Throws on a bad value, so a typo fails at start-up, not silently. */
export function alertRulesFromEnv(env: NodeJS.ProcessEnv = process.env): AlertRules {
  const rateRaw = env.ALERT_FAILURE_RATE;
  let failureRate = DEFAULT_RULES.failureRate;
  if (rateRaw !== undefined && rateRaw !== "") {
    failureRate = Number(rateRaw);
    if (!/^(0(\.\d+)?|1(\.0+)?)$/.test(rateRaw) || failureRate <= 0) {
      throw new Error(`ALERT_FAILURE_RATE must be a number above 0 and at most 1, got "${rateRaw}"`);
    }
  }
  return {
    intervalMs: intVar(env, "ALERT_INTERVAL_MS", DEFAULT_RULES.intervalMs, 250, 3_600_000),
    forMs: intVar(env, "ALERT_FOR_MS", DEFAULT_RULES.forMs, 0, 86_400_000),
    dlqThreshold: intVar(env, "ALERT_DLQ_THRESHOLD", DEFAULT_RULES.dlqThreshold, 0, 1_000_000),
    outboxAgeMs: intVar(env, "ALERT_OUTBOX_AGE_MS", DEFAULT_RULES.outboxAgeMs, 1_000, 86_400_000),
    deadlineGraceMs: intVar(env, "ALERT_DEADLINE_GRACE_MS", DEFAULT_RULES.deadlineGraceMs, 0, 86_400_000),
    failureRate,
    failureMin: intVar(env, "ALERT_FAILURE_MIN", DEFAULT_RULES.failureMin, 1, 1_000_000),
    failureWindowMin: intVar(env, "ALERT_FAILURE_WINDOW_MIN", DEFAULT_RULES.failureWindowMin, 1, 1_440),
  };
}

/** What the monitor measured in one check. */
export interface HealthSnapshot {
  /** Messages in each service's dead-letter queue; null when the broker could not be reached. A null count = queue not created yet. */
  deadLetters: Array<{ queue: string; count: number | null }> | null;
  /** Why the broker check failed, when deadLetters is null. */
  brokerError?: string;
  outbox: { unsent: number; oldestAgeMs: number | null };
  /** Open orders more than deadlineGraceMs past their deadline (the watchdog should have failed them). */
  pastDeadline: number;
  /** Orders that finished inside the failure-rate window. */
  finished: { completed: number; failed: number };
}

/** One problem that exists right now. key is stable across checks (one alert per key). */
export interface Observation {
  key: string;
  rule: AlertRule;
  severity: Severity;
  summary: string;
  value: number;
  threshold: number;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** Which rules are broken in this snapshot. Pure. */
export function evaluate(s: HealthSnapshot, rules: AlertRules): Observation[] {
  const out: Observation[] = [];
  if (s.deadLetters === null) {
    out.push({
      key: "broker_unreachable",
      rule: "broker_unreachable",
      severity: "critical",
      summary: `RabbitMQ could not be reached${s.brokerError ? ` (${s.brokerError.slice(0, 120)})` : ""}; no events are moving`,
      value: 1,
      threshold: 0,
    });
  } else {
    for (const q of s.deadLetters) {
      if (q.count !== null && q.count > rules.dlqThreshold) {
        out.push({
          key: `dead_letters:${q.queue}`,
          rule: "dead_letters",
          // A dead letter is an event a service gave up on: its order is stuck until someone acts.
          severity: "critical",
          summary: `${plural(q.count, "message")} waiting in ${q.queue}.dead; replay or discard them from the dashboard`,
          value: q.count,
          threshold: rules.dlqThreshold,
        });
      }
    }
  }
  if (s.pastDeadline > 0) {
    out.push({
      key: "orders_past_deadline",
      rule: "orders_past_deadline",
      severity: "critical",
      summary: `${plural(s.pastDeadline, "open order")} more than ${Math.round(rules.deadlineGraceMs / 1000)} s past the saga deadline; the deadline watchdog is not keeping up`,
      value: s.pastDeadline,
      threshold: 0,
    });
  }
  if (s.outbox.oldestAgeMs !== null && s.outbox.oldestAgeMs > rules.outboxAgeMs) {
    out.push({
      key: "outbox_backlog",
      rule: "outbox_backlog",
      severity: "warning",
      summary: `${plural(s.outbox.unsent, "event")} not yet published by the order service; the oldest has waited ${Math.round(s.outbox.oldestAgeMs / 1000)} s`,
      value: Math.round(s.outbox.oldestAgeMs / 1000),
      threshold: Math.round(rules.outboxAgeMs / 1000),
    });
  }
  const done = s.finished.completed + s.finished.failed;
  if (done >= rules.failureMin) {
    const rate = s.finished.failed / done;
    if (rate >= rules.failureRate) {
      out.push({
        key: "failure_rate",
        rule: "failure_rate",
        severity: "warning",
        summary: `${Math.round(rate * 100)}% of orders failed in the last ${rules.failureWindowMin} min (${s.finished.failed} of ${done})`,
        value: Math.round(rate * 1000) / 1000,
        threshold: rules.failureRate,
      });
    }
  }
  return out;
}

export type AlertState = "pending" | "firing" | "resolved";

/** An alert as stored: the last thing observed for its key, and where it is in its life. */
export interface AlertRecord extends Observation {
  state: AlertState;
  /** When this episode was first seen. */
  since: string;
  firedAt: string | null;
  resolvedAt: string | null;
}

export interface Notification {
  status: "firing" | "resolved";
  alert: AlertRecord;
}

/**
 * Move every alert one step, given what was observed now. Pure.
 *
 *   not seen -> pending -> firing -> resolved      (notify on firing and resolved)
 *               pending -> resolved                 (cleared before it fired: no notice)
 *
 * A firing alert that is still observed only has its value and summary
 * refreshed, so a webhook is sent once per episode, not once per check. A
 * resolved alert that comes back starts a new episode.
 */
export function transition(
  prev: AlertRecord[],
  observed: Observation[],
  now: Date,
  forMs: number
): { records: AlertRecord[]; notifications: Notification[] } {
  const at = now.toISOString();
  const byKey = new Map(prev.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const records: AlertRecord[] = [];
  const notifications: Notification[] = [];

  for (const o of observed) {
    if (seen.has(o.key)) continue; // one observation per key per check
    seen.add(o.key);
    const p = byKey.get(o.key);
    const active = p && p.state !== "resolved";
    const since = active ? p.since : at;
    const firing = active && p.state === "firing";
    const due = now.getTime() - new Date(since).getTime() >= forMs;
    const rec: AlertRecord = {
      ...o,
      state: firing || due ? "firing" : "pending",
      since,
      firedAt: firing ? p.firedAt : due ? at : null,
      resolvedAt: null,
    };
    records.push(rec);
    if (rec.state === "firing" && !firing) notifications.push({ status: "firing", alert: rec });
  }

  for (const p of prev) {
    if (seen.has(p.key) || p.state === "resolved") continue;
    const rec: AlertRecord = { ...p, state: "resolved", resolvedAt: at };
    records.push(rec);
    if (p.state === "firing") notifications.push({ status: "resolved", alert: rec });
  }
  return { records, notifications };
}

const ruleTitle: Record<AlertRule, string> = {
  dead_letters: "Dead letters",
  orders_past_deadline: "Orders past deadline",
  outbox_backlog: "Outbox backlog",
  failure_rate: "High failure rate",
  broker_unreachable: "Broker unreachable",
};

/** One line a person reads in Slack, Mattermost or an email digest. */
export function notificationText(n: Notification, now: Date = new Date()): string {
  const a = n.alert;
  if (n.status === "firing") return `[FIRING ${a.severity}] ${ruleTitle[a.rule]}: ${a.summary}`;
  const lasted = Math.max(0, Math.round((new Date(a.resolvedAt ?? now).getTime() - new Date(a.since).getTime()) / 1000));
  return `[RESOLVED] ${ruleTitle[a.rule]} (${a.key}) cleared after ${lasted} s`;
}

/**
 * The JSON sent to ALERT_WEBHOOK_URL. `text` is what Slack and Mattermost
 * incoming webhooks display, so a webhook URL from either works unchanged;
 * the other fields are for receivers that want structure.
 */
export function webhookBody(id: number, n: Notification, service = "order"): string {
  return JSON.stringify({
    text: notificationText(n),
    id,
    status: n.status,
    service,
    alert: n.alert,
  });
}

/**
 * Signature header value for a webhook body: HMAC-SHA256 over
 * "<timestamp>.<body>" with ALERT_WEBHOOK_SECRET, hex encoded. Signing the
 * timestamp too means a captured request cannot be replayed later with a new
 * timestamp.
 */
export function signBody(secret: string, timestamp: number, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** For receivers (and tests): is this signature valid and the timestamp recent? */
export function verifySignature(
  secret: string,
  timestamp: string | undefined,
  body: string,
  signature: string | undefined,
  nowMs = Date.now(),
  toleranceSec = 300
): boolean {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > toleranceSec) return false;
  const want = Buffer.from(signBody(secret, Number(timestamp), body));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Delay before retry number `attempt` (1-based): 1 s, 2 s, 4 s ... capped. */
export function retryDelayMs(attempt: number, capMs: number): number {
  return Math.min(capMs, 1000 * 2 ** Math.max(0, attempt - 1));
}

/**
 * Check ALERT_WEBHOOK_URL. Only http(s); the URL itself is a secret (Slack:
 * "Your webhook URL contains a secret"), so only its host is ever shown or logged.
 */
export function parseWebhookUrl(raw: string | undefined): { url: URL; host: string } | null {
  if (raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("ALERT_WEBHOOK_URL is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("ALERT_WEBHOOK_URL must be http:// or https://");
  if (url.username || url.password) throw new Error("ALERT_WEBHOOK_URL must not contain a user name or password");
  return { url, host: url.host };
}
