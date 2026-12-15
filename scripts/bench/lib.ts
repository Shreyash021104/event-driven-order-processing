/**
 * Pure logic for `npm run bench`: argument parsing, the order plan, latency
 * statistics, the saga invariants and the report. Nothing here touches the
 * network or a database, so all of it is unit tested (scripts/test/).
 *
 * The bench answers two questions about a running system:
 *   1. How fast is it? Throughput and end-to-end / per-step latency.
 *   2. Is it still correct under concurrency? After the run it checks the
 *      invariants a saga must keep across five databases: every order
 *      finished, nothing was oversold, nobody was charged for an order that
 *      did not complete, nothing shipped that should not have, and every
 *      unit of stock is accounted for.
 */

export type Kind = "happy" | "payment" | "shipping" | "cancel";
export const KINDS: Kind[] = ["happy", "payment", "shipping", "cancel"];

export type Mix = Record<Kind, number>;

export interface BenchOptions {
  orders: number;
  concurrency: number;
  mix: Mix;
  /** Units of the run's own SKU to seed. Below demand, it doubles as an oversell test. */
  stock: number;
  /** Units per order line. */
  quantity: number;
  /** Percent of orders whose order.created is published a second time (duplicate delivery). */
  duplicatePercent: number;
  /** Seconds to wait for every order to finish, then for compensations to settle. */
  timeoutSeconds: number;
  seed: number;
  json: string | null;
  markdown: string | null;
  orderUrl: string;
}

export const LIMITS = { maxOrders: 20_000, maxConcurrency: 200, maxQuantity: 100, maxStock: 100_000_000 };

export const DEFAULTS: BenchOptions = {
  orders: 200,
  concurrency: 20,
  mix: { happy: 70, payment: 10, shipping: 10, cancel: 10 },
  stock: 1_000_000,
  quantity: 1,
  duplicatePercent: 5,
  timeoutSeconds: 60,
  seed: 1,
  json: null,
  markdown: null,
  orderUrl: "http://localhost:4000",
};

export const USAGE = `Usage: npm run bench -- [options]

Places orders against a running system, waits for every saga to finish,
reports throughput and latency, then checks the saga invariants across all
five service databases. Exits 1 if any invariant is broken.

  --orders N           orders to place (default ${DEFAULTS.orders}, max ${LIMITS.maxOrders})
  --concurrency N      orders in flight from the client at once (default ${DEFAULTS.concurrency})
  --mix SPEC           scenario mix in percent, e.g. happy=70,payment=10,shipping=10,cancel=10
                       happy: should complete; payment: card declined; shipping:
                       shipping fails after payment (refund + release); cancel:
                       customer cancels while the saga runs
  --stock N            units of this run's own SKU (default ${DEFAULTS.stock}); set it below
                       --orders x --quantity to test that stock is never oversold
  --quantity N         units per order (default ${DEFAULTS.quantity})
  --duplicates P       percent of orders whose order.created is delivered twice (default ${DEFAULTS.duplicatePercent})
  --timeout S          seconds to wait for orders to finish and settle (default ${DEFAULTS.timeoutSeconds})
  --seed N             makes the order plan repeatable (default ${DEFAULTS.seed})
  --json FILE          also write the full result as JSON
  --markdown FILE      also write the report as Markdown
  --help               show this help

Environment: ORDER_URL (default http://localhost:4000), RABBIT_URL, and the
DB_<NAME>_SVC database URLs used by npm run dev.`;

function intArg(flag: string, raw: string | undefined, min: number, max: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${flag} needs a whole number`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${flag} must be from ${min} to ${max}`);
  return n;
}

/** Parse "happy=70,payment=10,..." into a mix whose weights sum to 100. */
export function parseMix(spec: string): Mix {
  const mix: Mix = { happy: 0, payment: 0, shipping: 0, cancel: 0 };
  const seen = new Set<string>();
  for (const part of spec.split(",")) {
    const m = /^\s*([a-z]+)\s*=\s*(\d{1,3})\s*$/.exec(part);
    if (!m) throw new Error(`--mix: cannot read "${part}"; expected name=percent`);
    const [, name, pct] = m;
    if (!(KINDS as string[]).includes(name)) throw new Error(`--mix: unknown scenario "${name}"; use ${KINDS.join(", ")}`);
    if (seen.has(name)) throw new Error(`--mix: "${name}" given twice`);
    seen.add(name);
    mix[name as Kind] = Number(pct);
  }
  const total = KINDS.reduce((s, k) => s + mix[k], 0);
  if (total !== 100) throw new Error(`--mix percentages must add up to 100 (got ${total})`);
  return mix;
}

/** Returns options, or the string "help" when --help was asked for. Throws on bad input. */
export function parseArgs(argv: string[], env: Record<string, string | undefined> = {}): BenchOptions | "help" {
  const o: BenchOptions = { ...DEFAULTS, mix: { ...DEFAULTS.mix }, orderUrl: env.ORDER_URL || DEFAULTS.orderUrl };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--help":
      case "-h":
        return "help";
      case "--orders":
        o.orders = intArg(flag, next(), 1, LIMITS.maxOrders);
        break;
      case "--concurrency":
        o.concurrency = intArg(flag, next(), 1, LIMITS.maxConcurrency);
        break;
      case "--mix":
        o.mix = parseMix(next());
        break;
      case "--stock":
        o.stock = intArg(flag, next(), 0, LIMITS.maxStock);
        break;
      case "--quantity":
        o.quantity = intArg(flag, next(), 1, LIMITS.maxQuantity);
        break;
      case "--duplicates":
        o.duplicatePercent = intArg(flag, next(), 0, 100);
        break;
      case "--timeout":
        o.timeoutSeconds = intArg(flag, next(), 1, 3600);
        break;
      case "--seed":
        o.seed = intArg(flag, next(), 0, 2 ** 31 - 1);
        break;
      case "--json":
        o.json = next();
        break;
      case "--markdown":
        o.markdown = next();
        break;
      default:
        throw new Error(`unknown option ${flag} (see --help)`);
    }
  }
  return o;
}

/** Small seeded PRNG (mulberry32) so a plan is the same for the same seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlannedOrder {
  index: number;
  kind: Kind;
  duplicate: boolean;
  /** For "cancel": how long after placing to send the cancel, in ms. */
  cancelAfterMs: number;
}

/**
 * Exactly round(mix% x orders) orders of each kind (largest remainder, so the
 * counts always add up), shuffled, with duplicates sprinkled at random.
 */
export function planOrders(opts: Pick<BenchOptions, "orders" | "mix" | "duplicatePercent" | "seed">): PlannedOrder[] {
  const rand = rng(opts.seed);
  const exact = KINDS.map((k) => ({ k, x: (opts.mix[k] * opts.orders) / 100 }));
  const counts = new Map(exact.map(({ k, x }) => [k, Math.floor(x)]));
  let left = opts.orders - [...counts.values()].reduce((a, b) => a + b, 0);
  for (const { k } of [...exact].sort((a, b) => (b.x % 1) - (a.x % 1) || KINDS.indexOf(a.k) - KINDS.indexOf(b.k))) {
    if (left <= 0) break;
    counts.set(k, counts.get(k)! + 1);
    left--;
  }
  const kinds: Kind[] = [];
  for (const k of KINDS) for (let i = 0; i < counts.get(k)!; i++) kinds.push(k);
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j], kinds[i]];
  }
  return kinds.map((kind, index) => ({
    index,
    kind,
    duplicate: rand() * 100 < opts.duplicatePercent,
    cancelAfterMs: kind === "cancel" ? Math.floor(rand() * 400) : 0,
  }));
}

/** Faults sent with each kind (see shared/src/events.ts). */
export function faultsFor(kind: Kind): Record<string, unknown> | undefined {
  if (kind === "payment") return { payment: true };
  if (kind === "shipping") return { shipping: true };
  return undefined;
}

/** Nearest-rank percentile of an ascending array; null when empty. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export interface LatencySummary {
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export function summarize(values: number[]): LatencySummary {
  const s = [...values].sort((a, b) => a - b);
  return { count: s.length, p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), max: s.length ? s[s.length - 1] : null };
}

/** One saga_log row of a bench order. */
export interface LogRow {
  orderId: string;
  event: string;
  atMs: number;
}

/** The forward steps of the saga and the log event that ends each one. */
export const STEPS = [
  { step: "inventory", from: "order.created", to: "stock.reserved" },
  { step: "payment", from: "stock.reserved", to: "payment.completed" },
  { step: "shipping", from: "payment.completed", to: "shipping.dispatched" },
] as const;

/** Per-step latency: time from the event that starts a step to the one that ends it, per order. */
export function stepLatencies(log: LogRow[]): Record<string, LatencySummary> {
  const byOrder = new Map<string, Map<string, number>>();
  for (const r of log) {
    const m = byOrder.get(r.orderId) ?? new Map<string, number>();
    if (!m.has(r.event)) m.set(r.event, r.atMs); // first occurrence wins
    byOrder.set(r.orderId, m);
  }
  const out: Record<string, LatencySummary> = {};
  for (const { step, from, to } of STEPS) {
    const values: number[] = [];
    for (const m of byOrder.values()) {
      const a = m.get(from);
      const b = m.get(to);
      if (a !== undefined && b !== undefined && b >= a) values.push(b - a);
    }
    out[step] = summarize(values);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

/** What one bench order looks like across the five databases after the run. */
export interface OrderFacts {
  id: string;
  kind: Kind;
  /** HTTP status of the cancel request (202 accepted, 409 too late), when sent. */
  cancelStatus: number | null;
  status: string;
  failedStep: string | null;
  failureReason: string | null;
  totalCents: number;
  quantity: number;
  /** inventory.reservations row: null when there is none. */
  reservation: { released: boolean; units: number } | null;
  /** payment.payments row status: captured, refunded, cancelled, or null. */
  payment: { status: string; amountCents: number } | null;
  /** shipping.shipments row status: dispatched, recalled, cancelled, or null. */
  shipment: string | null;
}

export interface StockFacts {
  seeded: number;
  available: number;
}

export interface InvariantResult {
  name: string;
  /**
   * consistency: money, stock and shipments agree across the databases (a
   * failure is a bug). outcome: each order ended the way its scenario should
   * (a failure can also mean overload, e.g. steps missing their deadline).
   */
  kind: "consistency" | "outcome";
  ok: boolean;
  detail: string;
  /** Up to 5 order ids that break it. */
  examples: string[];
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** The outcomes a kind may legitimately end in, given whether stock could run out. */
export function allowedOutcomes(kind: Kind, cancelStatus: number | null, stockLimited: boolean): string[] {
  const outOfStock = stockLimited ? ["failed@inventory"] : [];
  switch (kind) {
    case "happy":
      return ["completed", ...outOfStock];
    case "payment":
      return ["failed@payment", ...outOfStock];
    case "shipping":
      return ["failed@shipping", ...outOfStock];
    case "cancel":
      // 409 means the saga had already finished: it may have completed, or
      // (with limited stock) failed for lack of stock before the cancel landed.
      if (cancelStatus === 409) return ["completed", ...outOfStock];
      return ["cancelled"];
  }
}

export function outcomeOf(o: Pick<OrderFacts, "status" | "failedStep">): string {
  return o.status === "failed" ? `failed@${o.failedStep ?? "unknown"}` : o.status;
}

function check(name: string, bad: OrderFacts[], okDetail: string, badDetail: (n: number) => string, kind: InvariantResult["kind"] = "consistency"): InvariantResult {
  return {
    name,
    kind,
    ok: bad.length === 0,
    detail: bad.length === 0 ? okDetail : badDetail(bad.length),
    examples: bad.slice(0, 5).map((o) => o.id),
  };
}

/**
 * The saga's promises, checked across all five databases. Each must hold for
 * every order once the system has settled (compensations are asynchronous,
 * so the bench re-checks until they hold or the timeout passes).
 */
export function checkInvariants(orders: OrderFacts[], stock: StockFacts, stockLimited: boolean): InvariantResult[] {
  const results: InvariantResult[] = [];
  const completed = orders.filter((o) => o.status === "completed");
  const notCompleted = orders.filter((o) => o.status !== "completed");

  results.push(
    check(
      "every order finished",
      orders.filter((o) => !TERMINAL.has(o.status)),
      `${orders.length} of ${orders.length} orders are completed, failed or cancelled`,
      (n) => `${n} order(s) still in flight`,
      "outcome"
    )
  );

  const unexpected = orders.filter((o) => TERMINAL.has(o.status) && !allowedOutcomes(o.kind, o.cancelStatus, stockLimited).includes(outcomeOf(o)));
  const timedOut = unexpected.filter((o) => /did not respond within/.test(o.failureReason ?? "")).length;
  results.push(
    check(
      "every order ended the way its scenario should",
      unexpected,
      "every scenario produced an allowed outcome",
      (n) =>
        `${n} order(s) ended in an outcome their scenario does not allow` +
        (timedOut ? `; ${timedOut} of them hit the saga step deadline, which usually means the system is overloaded at this concurrency (try a lower --concurrency or a longer SAGA_STEP_TIMEOUT_MS)` : ""),
      "outcome"
    )
  );

  const soldUnits = completed.reduce((s, o) => s + o.quantity, 0);
  const heldUnits = orders.reduce((s, o) => s + (o.reservation && !o.reservation.released ? o.reservation.units : 0), 0);
  const expectedAvailable = stock.seeded - soldUnits;
  results.push({
    name: "stock is never oversold",
    kind: "consistency",
    ok: soldUnits <= stock.seeded && stock.available >= 0,
    detail: `${soldUnits} unit(s) sold from ${stock.seeded} seeded; ${stock.available} available`,
    examples: [],
  });
  results.push({
    name: "every unit of stock is accounted for",
    kind: "consistency",
    ok: stock.available === expectedAvailable && heldUnits === soldUnits,
    detail:
      stock.available === expectedAvailable && heldUnits === soldUnits
        ? `seeded ${stock.seeded} - sold ${soldUnits} = ${stock.available} available`
        : `expected ${expectedAvailable} available and ${soldUnits} held by reservations; found ${stock.available} available and ${heldUnits} held`,
    examples: [],
  });
  results.push(
    check(
      "only completed orders keep their stock",
      notCompleted.filter((o) => o.reservation !== null && !o.reservation.released),
      "every failed or cancelled order's reservation was released",
      (n) => `${n} failed or cancelled order(s) still hold stock`
    )
  );

  results.push(
    check(
      "every completed order was charged exactly its total",
      completed.filter((o) => o.payment?.status !== "captured" || o.payment.amountCents !== o.totalCents),
      `${completed.length} completed order(s) each have one captured payment for the right amount`,
      (n) => `${n} completed order(s) without a matching captured payment`
    )
  );
  results.push(
    check(
      "nobody is charged for an order that did not complete",
      notCompleted.filter((o) => o.payment?.status === "captured"),
      "no failed or cancelled order has a captured payment (all refunded or never charged)",
      (n) => `${n} failed or cancelled order(s) still have a captured payment`
    )
  );

  results.push(
    check(
      "every completed order shipped",
      completed.filter((o) => o.shipment !== "dispatched"),
      `${completed.length} completed order(s) each have a dispatched shipment`,
      (n) => `${n} completed order(s) without a dispatched shipment`
    )
  );
  results.push(
    check(
      "nothing ships for an order that did not complete",
      notCompleted.filter((o) => o.shipment === "dispatched"),
      "no failed or cancelled order has a dispatched shipment",
      (n) => `${n} failed or cancelled order(s) were shipped`
    )
  );

  return results;
}

/** What the tracking read model (services/tracking) says about one order. */
export interface TrackingFacts {
  status: string;
  chargedCents: number;
  refundRequested: boolean;
  trackingNumber: string | null;
  shipmentCancelRequested: boolean;
}

/**
 * The customer-facing read model is built only from events, in its own
 * database. Once the system settles it must tell the customer the same story
 * the services' own databases tell: same final status, a charge it shows as
 * kept exactly when payment holds a captured charge, and a live shipment
 * exactly when shipping holds a dispatched one.
 */
export function checkTrackingView(orders: OrderFacts[], views: Map<string, TrackingFacts>): InvariantResult {
  const wrong = orders.filter((o) => {
    const v = views.get(o.id);
    if (!v) return true;
    const keptCharge = v.chargedCents > 0 && !v.refundRequested;
    const liveShipment = v.trackingNumber !== null && !v.shipmentCancelRequested;
    return (
      v.status !== o.status ||
      keptCharge !== (o.payment?.status === "captured") ||
      (keptCharge && v.chargedCents !== o.payment?.amountCents) ||
      liveShipment !== (o.shipment === "dispatched")
    );
  });
  const missing = orders.filter((o) => !views.has(o.id)).length;
  return check(
    "the customer tracking view agrees with the services",
    wrong,
    `${orders.length} order(s): same status, charge and shipment in the read model as in the order, payment and shipping databases`,
    (n) => `${n} order(s) where the read model disagrees with the services` + (missing ? ` (${missing} missing from it)` : "")
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface BenchResult {
  startedAt: string;
  runId: string;
  sku: string;
  options: Omit<BenchOptions, "json" | "markdown">;
  placement: { placed: number; rejected: number; wallMs: number; perSecond: number };
  /** From the first order placed to the last one finishing. */
  run: { wallMs: number; finishedPerSecond: number };
  endToEnd: LatencySummary;
  endToEndCompleted: LatencySummary;
  steps: Record<string, LatencySummary>;
  outcomes: Record<string, number>;
  duplicatesSent: number;
  /** Time after the last order finished until every consistency invariant held (compensations settling). */
  settleMs: number | null;
  invariants: InvariantResult[];
  passed: boolean;
}

const fmt = (n: number | null) => (n === null ? "-" : `${Math.round(n)} ms`);

export function renderMarkdown(r: BenchResult): string {
  const o = r.options;
  const mix = KINDS.filter((k) => o.mix[k] > 0).map((k) => `${k} ${o.mix[k]}%`).join(", ");
  const lines = [
    `# Bench run ${r.runId}`,
    "",
    `${r.startedAt}. ${o.orders} orders, client concurrency ${o.concurrency}, mix: ${mix}. ` +
      `${r.duplicatesSent} duplicate order.created deliveries. SKU \`${r.sku}\` seeded with ${o.stock} unit(s), ${o.quantity} per order.`,
    "",
    "## Speed",
    "",
    "| Measure | Value |",
    "|---|---|",
    `| Orders placed | ${r.placement.placed} in ${r.placement.wallMs} ms (${r.placement.perSecond.toFixed(1)}/s)${r.placement.rejected ? `, ${r.placement.rejected} rejected` : ""} |`,
    `| Orders finished | ${r.run.finishedPerSecond.toFixed(1)}/s (first placed to last finished: ${r.run.wallMs} ms) |`,
    `| End to end, all orders | p50 ${fmt(r.endToEnd.p50)}, p95 ${fmt(r.endToEnd.p95)}, p99 ${fmt(r.endToEnd.p99)}, max ${fmt(r.endToEnd.max)} |`,
    `| End to end, completed orders | p50 ${fmt(r.endToEndCompleted.p50)}, p95 ${fmt(r.endToEndCompleted.p95)}, p99 ${fmt(r.endToEndCompleted.p99)} |`,
    ...STEPS.map(({ step }) => {
      const s = r.steps[step];
      return `| Step: ${step} | p50 ${fmt(s.p50)}, p95 ${fmt(s.p95)} (${s.count} orders) |`;
    }),
    `| Compensations settled | ${r.settleMs === null ? "did not settle before the timeout" : `${r.settleMs} ms after the last order finished`} |`,
    "",
    "## Outcomes",
    "",
    "| Outcome | Orders |",
    "|---|---|",
    ...Object.entries(r.outcomes)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `| ${k} | ${v} |`),
    "",
    `## Invariants: ${r.passed ? "all held" : "BROKEN"}`,
    "",
    "| Invariant | Kind | Result | Detail |",
    "|---|---|---|---|",
    ...r.invariants.map(
      (i) => `| ${i.name} | ${i.kind} | ${i.ok ? "pass" : "FAIL"} | ${i.detail}${i.examples.length ? ` (e.g. ${i.examples.join(", ")})` : ""} |`
    ),
    "",
  ];
  return lines.join("\n");
}
