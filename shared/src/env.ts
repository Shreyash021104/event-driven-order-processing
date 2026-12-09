export const env = {
  rabbitUrl: process.env.RABBIT_URL ?? "amqp://localhost:5672",
  // Each service passes its own DATABASE_URL; there's no shared default,
  // because sharing a database across services would defeat the whole point
  // of simulating real service boundaries.
  databaseUrl: process.env.DATABASE_URL ?? "",
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "", // empty = console span exporter
  // Payment/shipping can be told to fail on demand, to demo saga compensation.
  failPayment: process.env.FAIL_PAYMENT === "true",
  failShipping: process.env.FAIL_SHIPPING === "true",
  // How long the saga waits for any ONE step (inventory, payment, shipping)
  // to answer before it gives up, fails the order and compensates. The clock
  // restarts every time the order moves forward.
  sagaStepTimeoutMs: positiveInt(process.env.SAGA_STEP_TIMEOUT_MS, 30_000),
  // How often the order service scans for orders past their deadline.
  sagaWatchdogIntervalMs: positiveInt(process.env.SAGA_WATCHDOG_INTERVAL_MS, 1_000),
};

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`expected a positive integer number of milliseconds, got "${raw}"`);
  }
  return n;
}
