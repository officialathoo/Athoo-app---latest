import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { withJobTrace } from "./requestTrace";
import { getQueueProviderConfiguration } from "./infrastructureConfiguration";
import { createQueuePollScheduler } from "./queuePollScheduler";
import { queueRetryDelayMs } from "./queueRetryDelay";
import { claimQueueJobs, renewQueueLeases, completeQueueJob, finalizeFailedQueueJob, reclaimStaleQueueJobs, cleanupCompletedQueueJobs, type QueueClaim } from "./queueLeases";
import { listDeadLetters, replayDeadLetter, type ReplayReason } from "./queueDeadLetters";
import { retryQueueFinalization, queueFailureLabel } from "./queueFinalization";

type JobHandler<T = unknown> = (payload: T) => Promise<void> | void;
type QueueOptions = { attempts?: number; delayMs?: number; dedupeKey?: string };

const handlers = new Map<string, JobHandler>();
let accepting = true;
let workerRunning = false;
let lastStatsAt = 0;
let statsDirty = true;
let activeJobs = 0;
let lastError: string | null = null;
let lastPollAt: string | null = null;
let lastSnapshot = { pending: 0, processing: 0, failed: 0, completed: 0 };
let lastMaintenanceAt = 0;
let reclaimedJobs = 0;
let cleanedJobs = 0;
let staleFailedJobs = 0;
let renewedLeases = 0;
let lastLeaseRenewalAt = 0;
const activeClaims = new Map<string, string>();

const pollMs = () => Math.max(250, Number(process.env.QUEUE_POLL_MS || 1000));
const statsRefreshMs = () => Math.max(1000, Math.min(60_000, Number(process.env.QUEUE_STATS_REFRESH_MS || 5000)));
const concurrency = () => Math.max(1, Math.min(20, Number(process.env.QUEUE_CONCURRENCY || 4)));
const workerId = () => process.env.RENDER_INSTANCE_ID || process.env.HOSTNAME || `pid-${process.pid}`;
const staleLockMinutes = () => Math.max(1, Math.min(120, Number(process.env.QUEUE_STALE_LOCK_MINUTES || 15)));
const completedRetentionDays = () => Math.max(1, Math.min(365, Number(process.env.QUEUE_COMPLETED_RETENTION_DAYS || 14)));

export function registerJobHandler<T = unknown>(name: string, handler: JobHandler<T>): void {
  handlers.set(name, handler as JobHandler);
}

export async function enqueueJob(name: string, payload: unknown, opts: QueueOptions = {}): Promise<string> {
  const provider = getQueueProviderConfiguration();
  if (!provider.configured) throw new Error(provider.error || "Queue provider is not configured");
  if (!accepting) throw new Error("Queue is shutting down and is not accepting new jobs");
  if (!name.trim()) throw new Error("Queue job name is required");
  const id = randomUUID();
  const maxAttempts = Math.max(1, Math.min(20, opts.attempts || 3));
  const availableAt = new Date(Date.now() + Math.max(0, opts.delayMs || 0));
  const result = await pool.query<{ id: string }>(
    `INSERT INTO background_jobs (id, name, payload, max_attempts, available_at, dedupe_key)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL
     DO UPDATE SET updated_at = now()
     RETURNING id`,
    [id, name, JSON.stringify(payload ?? null), maxAttempts, availableAt, opts.dedupeKey || null],
  );
  statsDirty = true;
  scheduler.wake();
  const jobId = result.rows[0]!.id;
  logger.info({ jobId, jobName: name }, "queue job enqueued");
  return jobId;
}

export function queueStats() {
  const provider = getQueueProviderConfiguration();
  return {
    provider: provider.provider,
    adapter: "postgres",
    activeProvider: provider.provider,
    requestedProvider: provider.requestedProvider,
    configured: provider.configured,
    productionSafe: provider.productionSafe,
    durable: provider.durable,
    activeDurable: provider.durable,
    accepting,
    running: workerRunning,
    activeJobs,
    lastPollAt,
    statsAsOf: lastStatsAt ? new Date(lastStatsAt).toISOString() : null,
    lastError,
    handlers: [...handlers.keys()],
    reclaimedJobs,
    cleanedJobs,
    staleFailedJobs,
    renewedLeases,
    staleLockMinutes: staleLockMinutes(),
    completedRetentionDays: completedRetentionDays(),
    ...lastSnapshot,
  };
}

export const listFailedJobs = (limit: number, offset: number) => listDeadLetters(pool, limit, offset);

export async function replayFailedJob(id: string, actorId: string, reason: ReplayReason, requestId?: string): Promise<boolean> {
  if (!accepting || !handlers.has("expo_push_receipts")) return false;
  const replayed = await replayDeadLetter(pool, id, actorId, reason, requestId);
  if (replayed) { statsDirty = true; scheduler.wake(); }
  return replayed;
}

export function startQueueWorker(): void {
  const provider = getQueueProviderConfiguration();
  if (!provider.configured) {
    accepting = false;
    workerRunning = false;
    lastError = provider.error || "Queue provider is not configured";
    logger.warn({ provider: provider.requestedProvider }, "queue provider is not configured");
    return;
  }
  if (workerRunning) return;
  accepting = true;
  workerRunning = true;
  scheduler.start();
  logger.info({ provider: provider.provider, concurrency: concurrency() }, "durable queue worker started");
}

export async function shutdownQueue(timeoutMs = 10_000): Promise<boolean> {
  accepting = false;
  workerRunning = false;
  scheduler.stop();
  const deadline = Date.now() + timeoutMs;
  while ((activeJobs > 0 || scheduler.isPolling()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return activeJobs === 0 && !scheduler.isPolling();
}

const scheduler = createQueuePollScheduler({
  poll: pollQueue,
  delay: pollMs,
  onError: error => logger.error({ failure: queueFailureLabel(error) }, "queue poll scheduler failed"),
});

async function pollQueue(): Promise<void> {
  if (!workerRunning) return;
  lastPollAt = new Date().toISOString();
  try {
    const slots = Math.max(0, concurrency() - activeJobs);
    let jobsClaimed = 0;
    // Renew live leases before stale-lock recovery. Batch all active claims
    // into one SQL update and leave the normal request/queue hot path alone.
    const leaseInterval = Math.min(30_000, staleLockMinutes() * 60_000 / 3);
    if (activeClaims.size && Date.now() - lastLeaseRenewalAt >= leaseInterval) {
      renewedLeases += await renewQueueLeases(pool, [...activeClaims].map(([id, locked_by]) => ({ id, locked_by })));
      lastLeaseRenewalAt = Date.now();
    }
    if (Date.now() - lastMaintenanceAt > 60_000) {
      await maintainQueue();
      lastMaintenanceAt = Date.now();
    }
    if (workerRunning && slots > 0) {
      const jobs = await claimQueueJobs(pool, slots, workerId(), [...activeClaims.keys()]);
      jobsClaimed = jobs.length;
      for (const job of jobs) void withJobTrace(job.id, job.name, () => executeJob(job)).catch(error => logger.error({ failure: queueFailureLabel(error), jobId: job.id }, "queue job finalization unavailable; fenced stale recovery will handle the lease"));
    }
    if (jobsClaimed > 0 || statsDirty || Date.now() - lastStatsAt >= statsRefreshMs()) {
      statsDirty = false;
      try { await refreshStats(); } catch (error) { statsDirty = true; throw error; }
    }
    lastError = null;
  } catch (error) {
    lastError = queueFailureLabel(error);
    logger.error({ failure: lastError }, "durable queue poll failed");
  }
}

async function executeJob(job: QueueClaim): Promise<void> {
  activeJobs += 1;
  activeClaims.set(job.id, job.locked_by);
  try {
    let succeeded = false;
    let handlerFailure: unknown;
    try {
      const handler = handlers.get(job.name);
      if (!handler) throw new Error("No handler registered for job");
      await handler(job.payload);
      succeeded = true;
    } catch (error) {
      handlerFailure = error;
    }

    // Keep the handler and its final database acknowledgement separate. An
    // outage after successful execution is not a handler failure and must
    // never cause an immediate second external side effect.
    if (succeeded) {
      const completed = await retryQueueFinalization(() => completeQueueJob(pool, job));
      if (!completed) logger.warn({ jobId: job.id }, "queue completion ignored because job ownership changed");
      else logger.info({ jobId: job.id, jobName: job.name, attempt: job.attempts + 1 }, "queue job completed");
    } else {
      const attempts = job.attempts + 1;
      const failed = attempts >= job.max_attempts;
      const retryBase = Number(process.env.QUEUE_RETRY_BASE_MS || 500);
      const delayMs = queueRetryDelayMs(retryBase, attempts);
      const failure = queueFailureLabel(handlerFailure);
      const finalized = await retryQueueFinalization(() => finalizeFailedQueueJob(pool, job, attempts, failed, failure, delayMs));
      if (finalized) logger.error({ failure, jobName: job.name, jobId: job.id, attempts, failed }, "durable queue job failed");
      else logger.warn({ jobId: job.id }, "queue failure ignored because job ownership changed");
    }
  } finally {
    activeClaims.delete(job.id);
    activeJobs -= 1;
    statsDirty = true;
    scheduler.wake();
  }
}

async function maintainQueue(): Promise<void> {
  const reclaimed = await reclaimStaleQueueJobs(pool, staleLockMinutes());
  const cleaned = await cleanupCompletedQueueJobs(pool, completedRetentionDays());
  reclaimedJobs += reclaimed.recovered;
  staleFailedJobs += reclaimed.exhausted;
  cleanedJobs += cleaned;
  if (reclaimed.recovered || reclaimed.exhausted || cleaned) {
    statsDirty = true;
    logger.info({ reclaimed: reclaimed.recovered, staleFailed: reclaimed.exhausted, cleaned }, "durable queue maintenance completed");
  }
}

async function refreshStats(): Promise<void> {
  const result = await pool.query<{ status: keyof typeof lastSnapshot; count: string }>(
    `SELECT status, count(*)::text AS count FROM background_jobs GROUP BY status`,
  );
  const snapshot = { pending: 0, processing: 0, failed: 0, completed: 0 };
  for (const row of result.rows) {
    if (row.status in snapshot) snapshot[row.status] = Number(row.count);
  }
  lastSnapshot = snapshot;
  lastStatsAt = Date.now();
}
