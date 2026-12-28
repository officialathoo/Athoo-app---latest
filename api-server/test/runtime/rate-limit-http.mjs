import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import { test } from "node:test";

const fixture = process.env.RATE_LIMIT_TEST_FIXTURE;
assert.ok(fixture && process.env.RATE_LIMIT_REDIS_URL);

async function startApi(t, namespace, redisUrl = process.env.RATE_LIMIT_REDIS_URL) {
  const child = spawn(process.execPath, [fixture], {
    env: { ...process.env, RATE_LIMIT_REDIS_NAMESPACE: namespace, RATE_LIMIT_REDIS_URL: redisUrl },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const stopped = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    await stopped;
  });
  const port = await Promise.race([
    once(child, "message").then(([message]) => message),
    stopped.then(([code]) => { throw new Error(`API stopped before listening (${code})`); }),
  ]);
  return async (path) => {
    const result = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5_000) });
    return result.status;
  };
}

test("API processes share one quota and keep independent scopes and deployments", { timeout: 20_000 }, async (t) => {
  const namespace = randomUUID();
  const [first, second, isolated] = await Promise.all([
    startApi(t, namespace),
    startApi(t, namespace),
    startApi(t, randomUUID()),
  ]);
  assert.equal(await first("/quota"), 204);
  assert.equal(await second("/quota"), 204);
  assert.equal(await first("/quota"), 429);
  assert.equal(await second("/quota"), 429);
  assert.equal(await second("/separate"), 204);
  assert.equal(await isolated("/quota"), 204);
  await new Promise((resolve) => setTimeout(resolve, 2_050));
  assert.equal(await second("/quota"), 204);
});

test("protected requests receive a service error if the shared limiter disconnects", { timeout: 20_000 }, async (t) => {
  const redis = new URL(process.env.RATE_LIMIT_REDIS_URL);
  const sockets = new Set();
  const proxy = createServer((client) => {
    const upstream = connect({ host: redis.hostname, port: Number(redis.port || 6379) });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const api = await startApi(t, randomUUID(), `redis://127.0.0.1:${proxy.address().port}`);
  assert.equal(await api("/quota"), 204);
  proxy.close();
  for (const socket of sockets) socket.destroy();
  assert.equal(await api("/quota"), 503);
});

test("Redis token bucket is atomic across processes, and account and IP scopes remain distinct", { timeout: 20_000 }, async (t) => {
  if (process.env.RATE_LIMIT_GLOBAL_ALGORITHM !== "token-bucket") return t.skip("token-bucket mode not requested");
  const namespace = randomUUID();
  const [first, second, isolated] = await Promise.all([
    startApi(t, namespace), startApi(t, namespace), startApi(t, randomUUID()),
  ]);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second)("/bucket")));
  assert.equal(results.filter(status => status === 204).length, 2);
  assert.equal(results.filter(status => status === 429).length, 18);
  assert.equal(await second("/account-bucket"), 204);
  assert.equal(await isolated("/bucket"), 204);
  await new Promise(resolve => setTimeout(resolve, 1150));
  assert.equal(await first("/bucket"), 204);
});
