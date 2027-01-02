import { randomUUID } from "node:crypto";
import type { pool } from "@workspace/db";

type QueueDb = Pick<typeof pool, "query">;
export type QueueClaim = { id: string; name: string; payload: unknown; attempts: number; max_attempts: number; locked_by: string };
export type QueueLease = { id: string; locked_by: string };

// Every claim batch gets a distinct owner, including two claims by the same
// Render instance. A previously abandoned handler cannot finalize a new lease.
export async function claimQueueJobs(db: QueueDb, limit: number, worker: string, activeIds: readonly string[] = []): Promise<QueueClaim[]> {
  const lease = worker + ":" + randomUUID();
  const result = await db.query<QueueClaim>(
    `WITH claimable AS (
       SELECT id FROM background_jobs
       WHERE status = 'pending' AND available_at <= now() AND NOT (id = ANY($3::uuid[]))
       ORDER BY available_at, created_at
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE background_jobs AS jobs
     SET status = 'processing', locked_at = now(), locked_by = $2, updated_at = now()
     FROM claimable
     WHERE jobs.id = claimable.id
     RETURNING jobs.id, jobs.name, jobs.payload, jobs.attempts, jobs.max_attempts, jobs.locked_by`,
    [limit, lease, activeIds],
  );
  return result.rows;
}

/** One batched lease renewal for all active jobs, conditional on their exact
 * owner. A completed/reclaimed job is never renewed by an obsolete handler. */
export async function renewQueueLeases(db: QueueDb, leases: readonly QueueLease[]): Promise<number> {
  if (!leases.length) return 0;
  const result = await db.query(
    `UPDATE background_jobs AS jobs
     SET locked_at = now()
     FROM unnest($1::uuid[], $2::text[]) AS active(id, owner)
     WHERE jobs.id = active.id AND jobs.status = 'processing' AND jobs.locked_by = active.owner`,
    [leases.map(job => job.id), leases.map(job => job.locked_by)],
  );
  return result.rowCount || 0;
}

export async function completeQueueJob(db: QueueDb, job: QueueLease): Promise<boolean> {
  const result = await db.query(
    `UPDATE background_jobs SET status = 'completed', completed_at = now(), locked_at = NULL, locked_by = NULL, updated_at = now()
     WHERE id = $1 AND status = 'processing' AND locked_by = $2`,
    [job.id, job.locked_by],
  );
  return Boolean(result.rowCount);
}

export async function finalizeFailedQueueJob(db: QueueDb, job: QueueLease, attempts: number, terminal: boolean, message: string, delayMs: number): Promise<boolean> {
  const result = await db.query(
    `UPDATE background_jobs
     SET status = $2, attempts = $3, last_error = $4,
         available_at = CASE WHEN $2 = 'pending' THEN now() + ($5 * interval '1 millisecond') ELSE available_at END,
         failed_at = CASE WHEN $2 = 'failed' THEN now() ELSE failed_at END,
         locked_at = NULL, locked_by = NULL, updated_at = now()
     WHERE id = $1 AND status = 'processing' AND locked_by = $6`,
    [job.id, terminal ? "failed" : "pending", attempts, message, delayMs, job.locked_by],
  );
  return Boolean(result.rowCount);
}

export async function reclaimStaleQueueJobs(db: QueueDb, staleMinutes: number, limit = 100): Promise<{ recovered: number; exhausted: number }> {
  const result = await db.query<{ status: string }>(
    `WITH abandoned AS (
       SELECT id FROM background_jobs
       WHERE status = 'processing' AND locked_at < now() - ($1 * interval '1 minute')
       ORDER BY locked_at, id
       FOR UPDATE SKIP LOCKED LIMIT $2
     )
     UPDATE background_jobs AS jobs
     SET status = CASE WHEN jobs.attempts + 1 >= jobs.max_attempts THEN 'failed' ELSE 'pending' END,
         attempts = jobs.attempts + 1, locked_at = NULL, locked_by = NULL,
         available_at = now(), updated_at = now(),
         failed_at = CASE WHEN jobs.attempts + 1 >= jobs.max_attempts THEN now() ELSE NULL END,
         last_error = 'Recovered after stale worker lock'
     FROM abandoned WHERE jobs.id = abandoned.id
     RETURNING jobs.status`,
    [staleMinutes, limit],
  );
  return {
    recovered: result.rows.filter(row => row.status === "pending").length,
    exhausted: result.rows.filter(row => row.status === "failed").length,
  };
}

export async function cleanupCompletedQueueJobs(db: QueueDb, retentionDays: number, limit = 500): Promise<number> {
  const result = await db.query(
    `WITH expired AS (
       SELECT id FROM background_jobs
       WHERE status = 'completed' AND completed_at < now() - ($1 * interval '1 day')
       ORDER BY completed_at, id
       FOR UPDATE SKIP LOCKED LIMIT $2
     )
     DELETE FROM background_jobs AS jobs USING expired WHERE jobs.id = expired.id`,
    [retentionDays, limit],
  );
  return result.rowCount || 0;
}
