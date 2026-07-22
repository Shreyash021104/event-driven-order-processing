import pg from "pg";
import { env } from "./env.js";

export function createPool(databaseUrl: string = env.databaseUrl): pg.Pool {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required (each service has its own database)");
  }
  return new pg.Pool({ connectionString: databaseUrl });
}
