// Dev convenience: run all six services as separate child processes with a
// single command, each with its own DATABASE_URL. In production each of
// these would be its own deployment; this just saves opening five terminals.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tsx = path.join(root, "node_modules", ".bin", "tsx");

const services: Array<{ name: string; dir: string; env: Record<string, string> }> = [
  { name: "order", dir: "services/order", env: { DATABASE_URL: dbUrl("orders_svc"), PORT: "4000" } },
  { name: "inventory", dir: "services/inventory", env: { DATABASE_URL: dbUrl("inventory_svc") } },
  { name: "payment", dir: "services/payment", env: { DATABASE_URL: dbUrl("payment_svc") } },
  { name: "shipping", dir: "services/shipping", env: { DATABASE_URL: dbUrl("shipping_svc") } },
  { name: "notification", dir: "services/notification", env: { DATABASE_URL: dbUrl("notification_svc") } },
  { name: "tracking", dir: "services/tracking", env: { DATABASE_URL: dbUrl("tracking_svc"), PORT: "4100" } },
];

function dbUrl(db: string): string {
  return process.env[`DB_${db.toUpperCase()}`] ?? `postgres://localhost:5432/${db}`;
}

const children = services.map((svc) => {
  const child = spawn(tsx, [path.join(root, svc.dir, "src", "index.ts")], {
    env: { ...process.env, ...svc.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(d));
  child.stderr.on("data", (d) => process.stderr.write(d));
  return child;
});

const shutdown = () => {
  for (const c of children) c.kill();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
