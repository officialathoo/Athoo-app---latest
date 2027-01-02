import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";

test("scanner handles truncated and failed daemon responses without crashing; health probes coalesce", { timeout: 20000 }, async t => {
  let healthConnections = 0;
  const sockets = new Set<Socket>();
  // Fake ClamAV protocol peer; real ClamAV signature/EICAR verification is a separate CI job.
  const clamd = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let all = Buffer.alloc(0);
    socket.on("data", chunk => {
      all = Buffer.concat([all, chunk]);
      if (all.subarray(0, 6).toString() === "zPING\0") {
        healthConnections += 1;
        setTimeout(() => socket.end("PONG\0"), 100);
        return;
      }
      if (all.length < 14 || all.subarray(0, 10).toString() !== "zINSTREAM\0" || !all.subarray(-4).equals(Buffer.alloc(4))) return;
      if (all.includes("truncated")) socket.end("stream: OK");
      else if (all.includes("disconnect")) socket.destroy();
      else if (all.includes("infected")) socket.end("stream: Test FOUND\0");
      else socket.end("stream: OK\0");
    });
  });
  clamd.listen(0, "127.0.0.1");
  await once(clamd, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); clamd.close(); });
  const socketPort = (clamd.address() as { port: number }).port;
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const token = "scanner-test-only-01234567890123456789";
  const child = spawn(process.execPath, [new URL("../../services/upload-scanner/server.mjs", import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), CLAMD_HOST: "127.0.0.1", CLAMD_PORT: String(socketPort), SCANNER_TOKEN: token, SCANNER_TIMEOUT_MS: "5000", SCANNER_MAX_BYTES: "1024" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));
  await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => { throw Error("scanner exited during startup"); })]);
  const base = `http://127.0.0.1:${port}`;
  const health = await Promise.all(Array.from({ length: 12 }, () => fetch(base + "/healthz")));
  assert.ok(health.every(r => r.status === 200));
  assert.equal(healthConnections, 1);
  const scan = (body: string, bearer = token) => fetch(base + "/scan", { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body });
  const clean = await scan("clean");
  assert.equal(clean.status, 200);
  assert.deepEqual(await clean.json(), { clean: true });
  const infected = await scan("infected");
  assert.equal(infected.status, 200);
  assert.deepEqual(await infected.json(), { clean: false });
  assert.equal((await scan("truncated")).status, 503);
  assert.equal((await scan("disconnect")).status, 503);
  assert.equal((await scan("x".repeat(1025))).status, 413);
  assert.equal((await scan("clean", "wrong")).status, 401);
  assert.equal((await scan("clean")).status, 200);
  assert.equal(child.exitCode, null);
});
