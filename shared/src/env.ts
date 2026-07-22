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
};
