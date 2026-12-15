// Creates the per-service databases on a fresh machine. Each service then
// creates its own tables on boot (idempotent CREATE TABLE IF NOT EXISTS), so
// this only needs to run once to make the empty databases exist.
//
// In docker-compose the databases are created by the Postgres init script
// instead, so this is mainly for local (non-Docker) setup.
import pg from "pg";

const DATABASES = ["orders_svc", "inventory_svc", "payment_svc", "shipping_svc", "notification_svc", "tracking_svc"];
const adminUrl = process.env.ADMIN_DATABASE_URL ?? "postgres://localhost:5432/postgres";

async function main() {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  for (const db of DATABASES) {
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);
    if (exists.rowCount === 0) {
      // CREATE DATABASE can't be parameterized; db names are from our fixed
      // list above, not user input, so interpolation is safe here.
      await client.query(`CREATE DATABASE ${db}`);
      console.log(`created database ${db}`);
    } else {
      console.log(`database ${db} already exists`);
    }
  }
  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
