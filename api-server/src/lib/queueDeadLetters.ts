import type { pool } from "@workspace/db";

type QueueDb = Pick<typeof pool, "query">;
// Receipt checking does not resend a notification or modify money. All other
// jobs require manual reconciliation until their external effects are proven
// idempotent. Replays are bounded to one per original job identity.
const replayableName = "expo_push_receipts";
export const replayReasons = ["provider_recovered", "receipt_check_retry"] as const;
export type ReplayReason = typeof replayReasons[number];

export async function listDeadLetters(db: QueueDb, limit: number, offset: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    throw new RangeError("Invalid dead-letter pagination");
  }
  const result = await db.query(
    `SELECT j.id, j.name, j.attempts, j.max_attempts AS "maxAttempts",
       j.failed_at AS "failedAt",
       (j.name = $3 AND NOT EXISTS (
         SELECT 1 FROM audit_log a WHERE a.action='queue_job_replayed'
           AND a.target='background_job' AND a.target_id=j.id::text
       )) AS "canReplay"
     FROM background_jobs j WHERE j.status='failed'
     ORDER BY j.failed_at DESC NULLS LAST, j.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset, replayableName],
  );
  return result.rows;
}

export async function replayDeadLetter(
  db: QueueDb, id: string, actorId: string, reason: ReplayReason, requestId: string | undefined,
): Promise<boolean> {
  if (!replayReasons.includes(reason)) throw new RangeError("Unsupported replay reason");
  // Status, existing audit record and allowlisted job type are checked inside
  // the same statement that resets the job and records the privileged action.
  // There is no race between the job transition and its audit record.
  const result = await db.query(
    `WITH picked AS (
       SELECT j.id, j.attempts FROM background_jobs j
       WHERE j.id=$1::uuid AND j.status='failed' AND j.name=$2
       AND NOT EXISTS (
         SELECT 1 FROM audit_log a WHERE a.action='queue_job_replayed'
         AND a.target='background_job' AND a.target_id=j.id::text
       ) FOR UPDATE OF j
     ), audit AS (
       INSERT INTO audit_log (id,admin_id,admin_name,admin_role,action,target,target_id,details)
       SELECT 'queue-replay:' || p.id::text,$3,'Support administrator','super_admin',
         'queue_job_replayed','background_job',p.id::text,
         jsonb_build_object('previousAttempts',p.attempts,'reason',$4::text,'requestId',$5::text)
       FROM picked p ON CONFLICT (id) DO NOTHING RETURNING target_id
     )
     UPDATE background_jobs j SET status='pending', attempts=0,
       available_at=now(), updated_at=now(), failed_at=NULL,
       locked_at=NULL, locked_by=NULL, last_error=NULL
     FROM audit WHERE j.id=audit.target_id::uuid RETURNING j.id`,
    [id, replayableName, actorId, reason, requestId ?? null],
  );
  return result.rowCount === 1;
}
