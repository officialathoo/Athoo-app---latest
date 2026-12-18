import { maintenanceLockDb } from "@workspace/db";
import { sql } from "drizzle-orm";

const SWEEPER_LOCK_ID = 842_026_071;

export async function withBookingSweepLock(sweep: () => Promise<void>): Promise<boolean> {
  return maintenanceLockDb.transaction(async (tx) => {
    const result = await tx.execute<{ acquired: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${SWEEPER_LOCK_ID}) AS acquired`,
    );
    if (!result.rows[0]?.acquired) return false;
    await sweep();
    return true;
  });
}
