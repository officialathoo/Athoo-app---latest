import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const read = (path: string) => fs.readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("booking summaries aggregate in PostgreSQL and invoice numbers use a sequence", () => {
  const bookings = read("api-server/src/routes/bookings.ts");
  assert.match(bookings, /count\(\*\)::int/);
  assert.match(bookings, /providerValue/);
  assert.doesNotMatch(bookings, /bookings\.filter\(\(b\) => b\.status/);
  assert.match(bookings, /nextval\('athoo_invoice_number_seq'\)/);
  assert.doesNotMatch(bookings, /countResult.*from\(invoicesTable\)/s);
});

test("high-volume chat and notification lists are cursor paginated", () => {
  const chat = read("api-server/src/routes/chat.ts");
  const me = read("api-server/src/routes/me.ts");
  assert.match(chat, /Invalid chat cursor/);
  assert.match(chat, /hasMore, nextCursor/);
  assert.match(me, /Invalid notification cursor/);
  assert.match(me, /count\(\*\)::int/);
  assert.match(me, /hasMore, nextCursor/);
});

test("micro-cache keys only public audience and discards stale fills after writes", () => {
  const app = read("api-server/src/app.ts");
  assert.match(app, /if \(req\.headers\.authorization \|\| req\.headers\.cookie\) return false/);
  assert.match(app, /public:v1:\$\{req\.path\}:\$\{audience\}/);
  assert.match(app, /generation === microCacheGeneration/);
  assert.match(app, /microCache\.clear\(\)/);
  assert.match(app, /\["POST", "PUT", "PATCH", "DELETE"\]/);
});

test("performance migration adds sequence and covering indexes", () => {
  const migration = read("deploy/migrations/20260712_release_performance_scalability.sql");
  assert.match(migration, /CREATE SEQUENCE IF NOT EXISTS athoo_invoice_number_seq/);
  assert.match(migration, /bookings_customer_status_price_idx/);
  assert.match(migration, /notifications_user_unread_created_idx/);
  assert.match(migration, /chats_participant1_last_message_idx/);
});

test("repeatable performance smoke has concurrency, p95 and error-rate gates", () => {
  const script = read("scripts/tools/performance-smoke.mjs");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts["performance:smoke"], "node ./scripts/tools/performance-smoke.mjs");
  assert.match(script, /PERF_CONCURRENCY/);
  assert.match(script, /PERF_P95_LIMIT_MS/);
  assert.match(script, /PERF_ERROR_RATE_LIMIT/);
  assert.match(script, /Remote performance targets must use HTTPS/);
});

test("staging performance smoke rejects a different environment before measuring routes", async (t) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url || "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ release: { environment: "production" } }));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  await assert.rejects(
    promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../../scripts/tools/performance-smoke.mjs", import.meta.url)),
    ], {
      env: {
        ...process.env,
        PERF_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        PERF_EXPECTED_DEPLOYMENT_ENVIRONMENT: "audit-staging",
        PERF_REQUESTS_PER_ROUTE: "1",
        PERF_ROUTES: "/api/categories",
      },
    }),
    /Performance target did not report the expected deployment environment/,
  );
  assert.deepEqual(requests, ["/api/healthz"]);
});
