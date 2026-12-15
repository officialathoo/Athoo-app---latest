import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("the production API sends and verifies a registration OTP with a non-UTC database session", async (t) => {
  let deliveredMessage;
  const transport = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveredMessage = { url: req.url, key: req.headers.apikey, ...JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ key: { id: "ci-evolution-message" } }));
  });
  transport.listen(0, "127.0.0.1");
  await once(transport, "listening");
  t.after(() => new Promise((resolve) => transport.close(resolve)));

  const port = 18001;
  const base = `http://127.0.0.1:${port}`;
  const api = spawn(process.execPath, [fileURLToPath(new URL("../../dist/index.mjs", import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      TRUST_PROXY: "1",
      OTP_DELIVERY_CHANNELS: "evolution_whatsapp",
      EVOLUTION_API_BASE_URL: `http://127.0.0.1:${transport.address().port}`,
      EVOLUTION_API_KEY: "ci-evolution-only",
      EVOLUTION_INSTANCE: "Athoo",
      EVOLUTION_OTP_MESSAGE_TEMPLATE: "Your code is {code}.",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(api, "exit");
  t.after(async () => {
    api.kill("SIGTERM");
    await exited;
  });

  let healthy = false;
  for (let attempt = 0; attempt < 40 && !healthy && api.exitCode === null; attempt++) {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    healthy = Boolean(response?.ok);
    if (response) await response.body?.cancel();
    if (!healthy) await setTimeout(250);
  }
  assert.ok(healthy, "the isolated API started with the migrated database");

  async function request(path, body) {
    const response = await fetch(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return [response.status, await response.json()];
  }

  const details = { phone: "03000000004", purpose: "registration", role: "customer" };
  const [sendStatus, sent] = await request("send-otp", details);
  assert.equal(sendStatus, 200, sent.code);
  assert.deepEqual(sent.deliveryChannels, ["evolution_whatsapp"]);
  assert.equal(Object.hasOwn(sent, "code"), false);
  assert.equal(deliveredMessage?.url, "/message/sendText/Athoo");
  assert.equal(deliveredMessage?.number, "923000000004");
  assert.equal(deliveredMessage?.key, "ci-evolution-only");
  const code = deliveredMessage?.text.match(/\b[0-9]{4}\b/)?.[0];
  assert.ok(code);
  const [verifyStatus, verified] = await request("verify-otp", { ...details, code });
  assert.equal(verifyStatus, 200, verified.code);
  assert.equal(verified.isNewUser, true);
  assert.ok(verified.registrationToken);
});
