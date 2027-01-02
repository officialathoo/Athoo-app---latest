import assert from "node:assert/strict";
import test from "node:test";
import { createQueuePollScheduler } from "../src/lib/queuePollScheduler.ts";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 100 && !condition(); i++) await wait(5);
  assert.ok(condition(), "scheduler condition timed out");
};

test("queued wakeups coalesce while a claim is in-flight; idle wakeup is immediate", async () => {
  let started = 0, active = 0, maxActive = 0;
  const first = Promise.withResolvers<void>();
  const scheduler = createQueuePollScheduler({
    async poll() {
      started++;
      active++;
      maxActive = Math.max(maxActive, active);
      if (started === 1) await first.promise;
      active--;
    },
    delay: () => 60_000,
    onError: error => assert.fail(String(error)),
  });
  try {
    scheduler.start();
    await until(() => started === 1);
    for (let i = 0; i < 50; i++) scheduler.wake();
    await wait(15);
    assert.equal(started, 1);
    assert.equal(scheduler.isPolling(), true);
    first.resolve();
    await until(() => started === 2 && !scheduler.isPolling());
    scheduler.wake();
    await until(() => started === 3);
    assert.equal(maxActive, 1);
  } finally { first.resolve(); scheduler.stop(); }
});

test("stop prevents new polls but still exposes an in-flight claim until settled", async () => {
  const release = Promise.withResolvers<void>();
  let started = 0;
  const scheduler = createQueuePollScheduler({
    async poll() { started++; await release.promise; },
    delay: () => 0,
    onError: error => assert.fail(String(error)),
  });
  try {
    scheduler.start();
    await until(() => started === 1);
    scheduler.wake();
    scheduler.stop();
    assert.equal(scheduler.isPolling(), true);
    release.resolve();
    await until(() => !scheduler.isPolling());
    await wait(15);
    assert.equal(started, 1);
  } finally { release.resolve(); scheduler.stop(); }
});
