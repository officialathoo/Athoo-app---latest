import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { once } from "node:events";
import { requestTrace, traceFields, withJobTrace } from "../src/lib/requestTrace.ts";
import { matchedRouteLabel } from "../src/lib/runtimeMetrics.ts";

test("HTTP trace ids cannot be spoofed and remain isolated under concurrent async route and queue work", async () => {
  const app = express();
  app.use(requestTrace);
  const router = express.Router();
  router.get("/resource/:id", async (req, res) => {
    const before = traceFields().requestId;
    await new Promise(resolve => setTimeout(resolve, Number(req.params.id) % 9));
    const nested = await withJobTrace("isolated-job", "test", async () => {
      await Promise.resolve();
      return traceFields();
    });
    res.json({ before, after: traceFields().requestId, route: matchedRouteLabel(req.baseUrl, req.route.path), nested });
  });
  app.use("/api", router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const results = await Promise.all(Array.from({ length: 80 }, async (_, index) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/resource/${index}?private=secret`, { headers: { "X-Request-Id": "attacker-controlled" } });
      const trace = r.headers.get("x-request-id");
      const body = await r.json();
      assert.match(trace!, /^[0-9a-f-]{36}$/);
      assert.equal(body.before, trace);
      assert.equal(body.after, trace);
      assert.equal(body.route, "/api/resource/:id");
      assert.deepEqual(body.nested, { jobId: "isolated-job", jobName: "test" });
      return trace;
    }));
    assert.equal(new Set(results).size, 80);
    assert.deepEqual(traceFields(), {});
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
