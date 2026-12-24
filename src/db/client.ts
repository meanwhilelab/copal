import "dotenv/config";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
});

// An idle client can be killed under us (Postgres restart, admin terminate).
// pg emits that on the pool; with no listener Node treats it as fatal and the
// whole process dies. The pool drops the dead client and makes a new one on
// next use, so logging is all we need to do.
pool.on("error", (err) => {
  console.error("[db] idle client error (pool will reconnect):", err.message);
});

export const db = drizzle(pool, { schema });
export type Db = typeof db;
