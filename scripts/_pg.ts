import pg from "pg";

// Tiny helper so test scripts can open a pool at a named local database.
export function connect(db: string): pg.Pool {
  const url = process.env[`DB_${db.toUpperCase()}`] ?? `postgres://localhost:5432/${db}`;
  return new pg.Pool({ connectionString: url });
}
