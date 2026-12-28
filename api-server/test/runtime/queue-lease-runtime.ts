import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { claimQueueJobs, renewQueueLeases, completeQueueJob, finalizeFailedQueueJob, reclaimStaleQueueJobs, cleanupCompletedQueueJobs } from "../../src/lib/queueLeases";
import { retryQueueFinalization } from "../../src/lib/queueFinalization";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1", "queue integration requires isolated loopback PostgreSQL");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

async function createJob(max = 3) {
  const id = randomUUID();
  await pool.query("INSERT INTO background_jobs (id,name,payload,max_attempts) VALUES ($1,'isolated-test','{}',$2)", [id, max]);
  return id;
}
async function state(id: string) {
  return (await pool.query("SELECT status,attempts,locked_by,locked_at FROM background_jobs WHERE id=$1", [id])).rows[0];
}

test("PostgreSQL lease fencing, heartbeat, crash budget and bounded cleanup", async () => {
  const keep = await createJob(), expected = await createJob(2), exhausted = await createJob(1), normal = await createJob();
  const [a, b] = await Promise.all([claimQueueJobs(pool, 2, "same-render-instance"), claimQueueJobs(pool, 2, "same-render-instance")]);
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  const all = [...a, ...b];
  assert.equal(new Set(all.map(job => job.id)).size, 4);
  assert.notEqual(a[0]!.locked_by, b[0]!.locked_by);
  const lookup = (id: string) => all.find(job => job.id === id)!;
  await pool.query("UPDATE background_jobs SET locked_at=now()-interval '2 minutes' WHERE id=ANY($1::uuid[])", [[keep, expected, exhausted]]);
  assert.equal(await renewQueueLeases(pool, [lookup(keep)]), 1);
  const recovered = await reclaimStaleQueueJobs(pool, 1);
  assert.deepEqual(recovered, { recovered: 1, exhausted: 1 });
  assert.equal((await state(keep)).status, "processing");
  assert.equal((await state(expected)).status, "pending");
  assert.equal((await state(expected)).attempts, 1);
  assert.equal((await state(exhausted)).status, "failed");
  assert.equal((await state(exhausted)).attempts, 1);
  assert.deepEqual(await claimQueueJobs(pool, 1, "same-render-instance", [expected]), []);
  const [newLease] = await claimQueueJobs(pool, 1, "same-render-instance");
  assert.equal(newLease!.id, expected);
  assert.notEqual(newLease!.locked_by, lookup(expected).locked_by);
  assert.equal(await renewQueueLeases(pool, [lookup(expected)]), 0);
  assert.equal(await completeQueueJob(pool, lookup(expected)), false);
  assert.equal(await finalizeFailedQueueJob(pool, lookup(expected), 2, true, "obsolete", 0), false);

  let calls = 0;
  // Simulate a lost acknowledgement after a committed completion; retrying
  // the SQL is safe and cannot change completed state or re-run the handler.
  const final = await retryQueueFinalization(async () => {
    const done = await completeQueueJob(pool, newLease!);
    if (++calls === 1) { assert.equal(done, true); throw Error("response lost after commit"); }
    return done;
  }, async () => {});
  assert.equal(final, false);
  assert.equal(calls, 2);
  assert.equal((await state(expected)).status, "completed");
  assert.equal(await completeQueueJob(pool, lookup(keep)), true);
  assert.equal(await completeQueueJob(pool, lookup(normal)), true);
  await pool.query("UPDATE background_jobs SET completed_at=now()-interval '20 days' WHERE id=ANY($1::uuid[])", [[keep, expected]]);
  assert.equal(await cleanupCompletedQueueJobs(pool, 14, 1), 1);
  assert.equal(await cleanupCompletedQueueJobs(pool, 14, 1), 1);
  assert.equal(await cleanupCompletedQueueJobs(pool, 14, 1), 0);
  assert.equal((await state(normal)).status, "completed");
  assert.equal((await state(exhausted)).status, "failed");
});

test("eight concurrent workers claim and finalize a 120-job burst without duplicate ownership", async () => {
  const count = 120, workers = 8;
  const ids = await Promise.all(Array.from({ length: count }, () => createJob()));
  const started = performance.now();
  const batches = await Promise.all(Array.from({ length: workers }, (_, i) => claimQueueJobs(pool, count / workers, `worker-${i}`)));
  const jobs = batches.flat();
  assert.equal(jobs.length, count);
  assert.equal(new Set(jobs.map(job => job.id)).size, count);
  assert.deepEqual(new Set(jobs.map(job => job.id)), new Set(ids));
  const completions = await Promise.all(jobs.map(job => completeQueueJob(pool, job)));
  assert.ok(completions.every(Boolean));
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM background_jobs WHERE id=ANY($1::uuid[]) AND status='completed'", [ids])).rows[0].count, count);
  console.log(JSON.stringify({ queueBurstJobs: count, workers, elapsedMs: Math.round(performance.now() - started), duplicateClaims: 0 }));
});
