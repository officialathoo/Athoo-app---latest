import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { fetchTextWithinDeadline, readRetryDelayMs } from "../../athoo-app/services/requestDeadline.ts";
import { apiErrorToMessage } from "../../athoo-app/lib/apiError.ts";

test("deadline includes an HTTP body that stalls after headers", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"partial":');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const started = performance.now();
    await assert.rejects(fetchTextWithinDeadline(`http://127.0.0.1:${address.port}`, {}, 160), /Request timed out/);
    assert.ok(performance.now() - started < 1500);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("deadline returns complete text and headers, honors cancellation and bounds uncooperative fetch", async () => {
  const complete = async () => new Response('{"ok":true}', { status: 200, headers: { "Retry-After": "7" } });
  const response = await fetchTextWithinDeadline("https://example.test", {}, 100, complete as typeof fetch);
  assert.equal(response.text, '{"ok":true}');
  assert.equal(response.headers.get("Retry-After"), "7");
  const stalled = (() => new Promise<Response>(() => {})) as typeof fetch;
  await assert.rejects(fetchTextWithinDeadline("https://example.test", {}, 20, stalled), /Request timed out/);
  const controller = new AbortController();
  const request = fetchTextWithinDeadline("https://example.test", { signal: controller.signal }, 1000, stalled);
  controller.abort();
  await assert.rejects(request, /Request cancelled/);
});

test("retry delay is jittered and throttling messages honor a bounded server retry time", () => {
  assert.equal(readRetryDelayMs(() => 0), 960);
  assert.equal(readRetryDelayMs(() => 0.5), 1200);
  assert.equal(readRetryDelayMs(() => 1), 1440);
  const error = Object.assign(new Error("Too many requests"), { status: 429, retryAfterSeconds: 7 });
  assert.equal(apiErrorToMessage(error), "Too many attempts. Please try again in 7 seconds.");
});
