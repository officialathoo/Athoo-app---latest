import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Pool tuned for high-concurrency production workloads.
// On Neon use the *pooled* DATABASE_URL (-pooler suffix) so this client
// pool sits in front of pgbouncer; `max` here governs in-process sockets.
// Override any value via env when deploying to larger instances.
function parsePosInt(envVar: string | undefined, fallback: number): number {
  if (!envVar) return fallback;
  const n = Number(envVar);
  if (!Number.isFinite(n) || n <= 0) {
    process.stderr.write(
      JSON.stringify({
        level: 40,
        time: Date.now(),
        name: "pg-pool",
        msg: `invalid pool env value "${envVar}", falling back to ${fallback}`,
      }) + "\n",
    );
    return fallback;
  }
  return Math.floor(n);
}

const poolMax = parsePosInt(process.env.DB_POOL_MAX, 20);
const poolIdleMs = parsePosInt(process.env.DB_POOL_IDLE_MS, 30_000);
const poolConnTimeoutMs = parsePosInt(process.env.DB_POOL_CONNECT_TIMEOUT_MS, 10_000);

const queryTimeoutSetting = process.env.DB_STATEMENT_TIMEOUT_MS?.trim();
const statementTimeoutMs = queryTimeoutSetting ? Number(queryTimeoutSetting) : 0;
if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 0 || statementTimeoutMs > 120_000) {
  throw new Error("DB_STATEMENT_TIMEOUT_MS must be an integer from 0 to 120000.");
}

const connectionOptions = {
  connectionString: process.env.DATABASE_URL,
  idleTimeoutMillis: poolIdleMs,
  connectionTimeoutMillis: poolConnTimeoutMs,
};

export const pool = new Pool({
  ...connectionOptions,
  max: poolMax,
  ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
  allowExitOnIdle: false,
});

// Sweeps hold an advisory lock while their tasks use the main pool. Reserve
// a separate connection so the tasks can still run with DB_POOL_MAX=1.
const maintenanceLockPool = new Pool({
  ...connectionOptions,
  max: 1,
  allowExitOnIdle: true,
});

// An idle connection failure should leave the pool available for the next request.
function logPoolError(err: Error) {
  process.stderr.write(
    JSON.stringify({
      level: 50,
      time: Date.now(),
      name: "pg-pool",
      msg: "unexpected error on idle client",
      err: { type: "DatabasePoolError", code: /^[0-9A-Z]{5}$/.test(String((err as Error & { code?: string }).code || "")) ? (err as Error & { code?: string }).code : undefined },
    }) + "\n",
  );
}
pool.on("error", logPoolError);
maintenanceLockPool.on("error", logPoolError);

export const db = drizzle(pool, { schema });
export const maintenanceLockDb = drizzle(maintenanceLockPool);

export * from "./schema";

export * from "./migrations";
