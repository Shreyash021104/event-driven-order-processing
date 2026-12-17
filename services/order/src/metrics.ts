import type pg from "pg";
import { ALERT_RULES, type HealthSnapshot } from "./alerts.js";
import type { SagaStats } from "./stats.js";

// GET /metrics in the Prometheus text exposition format (version 0.0.4), so
// any Prometheus, Grafana Agent or OpenTelemetry Collector can scrape the
// saga's health without a new dependency in this service.
//
// Every value is a gauge read from Postgres or RabbitMQ at scrape time,
// which means the numbers are the same no matter which replica answers and
// survive restarts (no in-process counters to reset).

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export interface Metric {
  name: string;
  help: string;
  type: "gauge" | "counter";
  samples: Array<{ labels?: Record<string, string>; value: number }>;
}

/** Label values escape backslash, double quote and line feed (exposition format rules). */
export const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
/** HELP text escapes backslash and line feed. */
const escapeHelp = (v: string) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

/** Render metrics as exposition text. Pure. Metrics with no samples are left out. */
export function formatMetrics(metrics: Metric[]): string {
  const lines: string[] = [];
  for (const m of metrics) {
    if (!NAME.test(m.name)) throw new Error(`invalid metric name ${m.name}`);
    if (m.samples.length === 0) continue;
    lines.push(`# HELP ${m.name} ${escapeHelp(m.help)}`, `# TYPE ${m.name} ${m.type}`);
    for (const s of m.samples) {
      const entries = Object.entries(s.labels ?? {});
      for (const [k] of entries) if (!LABEL.test(k)) throw new Error(`invalid label name ${k}`);
      const labels = entries.length ? `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}` : "";
      lines.push(`${m.name}${labels} ${formatValue(s.value)}`);
    }
  }
  return lines.join("\n") + "\n";
}

const ORDER_STATUSES = ["pending", "stock_reserved", "paid", "completed", "failed", "cancelled"];
const ms = (v: number | null) => (v === null ? null : v / 1000);

/** Build the metric list from what the service measured. Pure; exported for tests. */
export function buildMetrics(input: {
  ordersByStatus: Record<string, number>;
  snapshot: HealthSnapshot;
  lastHour: Pick<SagaStats, "completion" | "steps">;
  firingByRule: Record<string, number>;
  deliveries: Record<string, number>;
}): Metric[] {
  const { snapshot: s } = input;
  const quantiles = (p50: number | null, p95: number | null, extra: Record<string, string> = {}) =>
    [
      { q: "0.5", v: ms(p50) },
      { q: "0.95", v: ms(p95) },
    ]
      .filter((x) => x.v !== null)
      .map((x) => ({ labels: { ...extra, quantile: x.q }, value: x.v as number }));
  return [
    {
      name: "order_service_orders",
      help: "Orders by saga status (all time).",
      type: "gauge",
      samples: ORDER_STATUSES.map((st) => ({ labels: { status: st }, value: input.ordersByStatus[st] ?? 0 })),
    },
    {
      name: "order_service_orders_past_deadline",
      help: "Open orders past their saga deadline by more than the grace period (the watchdog should have failed them).",
      type: "gauge",
      samples: [{ value: s.pastDeadline }],
    },
    {
      name: "order_service_outbox_unsent",
      help: "Events in the order service outbox not yet published to RabbitMQ.",
      type: "gauge",
      samples: [{ value: s.outbox.unsent }],
    },
    {
      name: "order_service_outbox_oldest_unsent_seconds",
      help: "Age of the oldest unpublished outbox event (0 when none).",
      type: "gauge",
      samples: [{ value: (s.outbox.oldestAgeMs ?? 0) / 1000 }],
    },
    {
      name: "order_service_broker_up",
      help: "1 if RabbitMQ answered the last dead-letter check, else 0.",
      type: "gauge",
      samples: [{ value: s.deadLetters === null ? 0 : 1 }],
    },
    {
      name: "order_service_dead_letters",
      help: "Messages waiting in each service's dead-letter queue.",
      type: "gauge",
      samples: (s.deadLetters ?? []).filter((q) => q.count !== null).map((q) => ({ labels: { queue: q.queue }, value: q.count as number })),
    },
    {
      name: "order_service_saga_completion_seconds",
      help: "Time from order placed to shipped, for orders placed in the last hour.",
      type: "gauge",
      samples: quantiles(input.lastHour.completion.p50Ms, input.lastHour.completion.p95Ms),
    },
    {
      name: "order_service_step_latency_seconds",
      help: "Time each saga step took, for orders placed in the last hour.",
      type: "gauge",
      samples: Object.entries(input.lastHour.steps).flatMap(([step, st]) => quantiles(st.p50Ms, st.p95Ms, { step })),
    },
    {
      name: "order_service_alerts_firing",
      help: "Alerts currently firing, by rule.",
      type: "gauge",
      samples: ALERT_RULES.map((r) => ({ labels: { rule: r }, value: input.firingByRule[r] ?? 0 })),
    },
    {
      name: "order_service_alert_notifications",
      help: "Alert notifications kept in history (7 days), by delivery state.",
      type: "gauge",
      samples: ["pending", "delivered", "failed", "off"].map((d) => ({ labels: { delivery: d }, value: input.deliveries[d] ?? 0 })),
    },
  ];
}

/** Orders by status, all time (served by the primary key scan; fine at demo and bench scale). */
export async function ordersByStatus(db: Pick<pg.Pool, "query">): Promise<Record<string, number>> {
  const { rows } = await db.query<{ status: string; n: string }>("SELECT status, count(*)::text AS n FROM orders GROUP BY status");
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
