import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CreateBucketCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";

const storeEndpoint = "http://127.0.0.1:18333";
const base = "http://127.0.0.1:18003";
const bucket = "athoo-audit-ci";

async function waitFor(callback, description) {
  for (let attempt = 0; attempt < 75; attempt++) {
    if (await callback().catch(() => false)) return;
    await setTimeout(400);
  }
  assert.fail(description);
}

test("staging upload, ClamAV and private downloads with isolated object storage", async (t) => {
  const fixtureDir = process.env.ATHOO_STORAGE_FIXTURES;
  assert.ok(fixtureDir);
  const { Pool } = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
  const bcrypt = createRequire(new URL("../../package.json", import.meta.url))("bcryptjs");
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => db.end());
  const store = new S3Client({
    endpoint: storeEndpoint, region: "us-east-1", forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: "athoo-ci-store", secretAccessKey: "athoo-ci-store-secret-only" },
  });
  t.after(() => store.destroy());
  await waitFor(async () => {
    try { await store.send(new CreateBucketCommand({ Bucket: bucket })); }
    catch (error) { if (error.name !== "BucketAlreadyOwnedByYou") throw error; }
    return true;
  }, "isolated S3 gateway did not create the test bucket");

  let scannerAvailable = true;
  let forwardedScans = 0;
  const scannerProxy = createServer({
    key: readFileSync(fixtureDir + "/scanner.key"),
    cert: readFileSync(fixtureDir + "/scanner.crt"),
  }, (incoming, outgoing) => {
    if (!scannerAvailable) {
      incoming.resume();
      incoming.on("end", () => outgoing.writeHead(503).end());
      return;
    }
    forwardedScans++;
    const upstream = request("http://127.0.0.1:18081" + incoming.url, {
      method: incoming.method, headers: incoming.headers,
    }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(503); outgoing.end(); });
    incoming.pipe(upstream);
  });
  scannerProxy.listen(0, "127.0.0.1");
  await once(scannerProxy, "listening");
  t.after(() => new Promise(resolve => scannerProxy.close(resolve)));

  const api = spawn(process.execPath, [fileURLToPath(new URL("../../dist/index.mjs", import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: "staging", PORT: "18003", PUSH_PROVIDER: "disabled",
      STORAGE_PROVIDER: "custom_s3", STORAGE_S3_ENDPOINT: storeEndpoint,
      STORAGE_S3_REGION: "us-east-1", STORAGE_S3_BUCKET: bucket, STORAGE_S3_FORCE_PATH_STYLE: "true",
      STORAGE_S3_USE_DEFAULT_CREDENTIALS: "false",
      STORAGE_S3_ACCESS_KEY_ID: "athoo-ci-store", STORAGE_S3_SECRET_ACCESS_KEY: "athoo-ci-store-secret-only",
      UPLOAD_SCANNER_URL: `https://127.0.0.1:${scannerProxy.address().port}/scan`,
      UPLOAD_SCANNER_TOKEN: "isolated-ci-antivirus-scan-token-only",
      UPLOAD_SCAN_MODE: "required", UPLOAD_SCANNER_TEMPORARY_BYPASS: "false",
      UPLOAD_LEGACY_READ_POLICY: "deny", NODE_EXTRA_CA_CERTS: fixtureDir + "/scanner.crt",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(api, "exit");
  t.after(async () => { if (api.exitCode === null) api.kill("SIGTERM"); await exited; });
  await waitFor(async () => {
    const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1000) });
    await response.body?.cancel();
    return response.ok;
  }, "staging API failed to become healthy");

  const password = "ci-storage-account-credential-only";
  const hash = await bcrypt.hash(password, 4);
  await db.query(`insert into users (id, name, phone, role, public_id, password, admin_role) values
    ('storage-ci-owner', 'Upload owner', '03000000251', 'customer', 'CS00251', $1, null),
    ('storage-ci-peer', 'Chat participant', '03000000252', 'customer', 'CS00252', $1, null),
    ('storage-ci-other', 'Unrelated customer', '03000000253', 'customer', 'CS00253', $1, null),
    ('storage-ci-support', 'Support reviewer', '03000000254', 'admin', 'AS00254', $1, 'support'),
    ('storage-ci-finance', 'Finance reviewer', '03000000255', 'admin', 'AS00255', $1, 'finance')`, [hash]);

  function call(path, { session, method, body } = {}) {
    return fetch(base + "/api" + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(session ? { authorization: "Bearer " + session.token, "x-athoo-device-id": session.device } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
  }
  async function expectStatus(response, status) {
    assert.equal(response.status, status, response.status === status ? response.url : await response.text());
    return response;
  }
  async function login(id, role) {
    const device = "isolated-storage-device-" + id;
    const response = await fetch(base + "/api/auth/" + (role === "admin" ? "admin-login" : "login"), {
      method: "POST", headers: { "content-type": "application/json", "x-athoo-device-id": device },
      body: JSON.stringify({ identifier: "0300000025" + id, role, password }), signal: AbortSignal.timeout(10_000),
    });
    const payload = await (await expectStatus(response, 200)).json();
    return { device, token: payload.token };
  }
  const [owner, peer, other, support, finance] = await Promise.all([
    login(1, "customer"), login(2, "customer"), login(3, "customer"),
    login(4, "admin"), login(5, "admin"),
  ]);
  const clean = readFileSync(fixtureDir + "/clean.png");
  const flagged = readFileSync(fixtureDir + "/flagged.png");
  const download = (objectPath, session) => call("/storage" + objectPath, { session });
  const head = objectPath => store.send(new HeadObjectCommand({ Bucket: bucket, Key: objectPath.slice("/objects/".length) }));
  const digest = data => createHash("sha256").update(data).digest("hex");

  async function startUpload(name, bytes, scope = "private") {
    const body = { size: bytes.length, contentType: "image/png" };
    const registered = await expectStatus(await call("/storage/uploads/request-url", {
      session: owner, body: { ...body, name, scope },
    }), 200);
    const signed = await registered.json();
    const signedUrl = new URL(signed.uploadURL);
    assert.equal(signedUrl.origin, storeEndpoint);
    assert.ok(signedUrl.searchParams.has("X-Amz-Signature"));
    assert.equal(signedUrl.searchParams.has("x-amz-checksum-crc32"), false);
    const uploaded = await fetch(signedUrl, {
      method: signed.method, headers: signed.headers, body: bytes,
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    await expectStatus(uploaded, 200);
    await uploaded.body?.cancel();
    assert.equal((await head(signed.objectPath)).ContentLength, bytes.length);
    const { rows: [record] } = await db.query(
      "select object_path, scan_path from upload_security_records where quarantine_path = $1", [signed.objectPath],
    );
    assert.ok(record);
    return {
      quarantine: signed.objectPath, final: record.object_path, locked: record.scan_path,
      complete: () => call("/storage/uploads/complete", { session: owner, body: { ...body, objectPath: signed.objectPath } }),
    };
  }

  await t.test("clean file is scanned once, promoted, and available only to approved readers", async () => {
    const upload = await startUpload("fixture-clean.png", clean);
    for (const objectPath of [upload.quarantine, upload.final]) {
      await expectStatus(await download(objectPath, owner), 404);
    }
    const previous = forwardedScans;
    const complete = await (await expectStatus(await upload.complete(), 200)).json();
    assert.equal(complete.objectPath, upload.final);
    assert.equal(complete.sha256, digest(clean));
    assert.equal(forwardedScans, previous + 1);
    assert.equal((await (await expectStatus(await upload.complete(), 200)).json()).duplicate, true);
    assert.equal(forwardedScans, previous + 1);
    await assert.rejects(head(upload.quarantine));
    await assert.rejects(head(upload.locked));
    const downloadResponse = await expectStatus(await download(upload.final, owner), 200);
    assert.equal(downloadResponse.headers.get("content-type"), "image/png");
    assert.equal(downloadResponse.headers.get("cache-control"), "private, no-store");
    assert.equal(digest(Buffer.from(await downloadResponse.arrayBuffer())), digest(clean));
    await expectStatus(await download(upload.final), 401);
    await expectStatus(await download(upload.final, other), 403);
    await expectStatus(await download(upload.final, support), 403);
    const ticket = await expectStatus(await call("/support", {
      session: owner, body: {
        subject: "Storage permission fixture",
        message: "An isolated support attachment for verification.",
        mediaUrls: [upload.final],
      },
    }), 201);
    await ticket.body?.cancel();
    await expectStatus(await download(upload.final, support), 200);
    await expectStatus(await download(upload.final, finance), 403);
  });

  await t.test("ClamAV rejects a harmless registered test signature and no bytes are published", async () => {
    const upload = await startUpload("fixture-flagged.png", flagged);
    const previous = forwardedScans;
    await expectStatus(await upload.complete(), 422);
    assert.equal(forwardedScans, previous + 1);
    const { rows: [record] } = await db.query(
      "select scan_status, rejection_reason from upload_security_records where object_path = $1", [upload.final],
    );
    assert.deepEqual(record, { scan_status: "rejected", rejection_reason: "malware_detected" });
    for (const objectPath of [upload.quarantine, upload.locked, upload.final]) await assert.rejects(head(objectPath));
    await expectStatus(await download(upload.final, owner), 404);
  });

  await t.test("scanner outage fails closed and retry promotes only after ClamAV returns", async () => {
    const upload = await startUpload("fixture-retry.png", clean);
    scannerAvailable = false;
    try {
      const failed = await expectStatus(await upload.complete(), 503);
      assert.equal((await failed.json()).code, "UPLOAD_SCAN_UNAVAILABLE");
      await assert.rejects(head(upload.final));
      await expectStatus(await download(upload.final, owner), 404);
    } finally {
      scannerAvailable = true;
    }
    await expectStatus(await upload.complete(), 200);
    await expectStatus(await download(upload.final, owner), 200);
  });

  await t.test("chat attachments and notification mutations respect account ownership", async () => {
    const upload = await startUpload("fixture-chat.png", clean, "shared");
    await expectStatus(await upload.complete(), 200);
    await db.query(`insert into chats (id, participant1_id, participant2_id, participant1_name, participant2_name, pair_key)
      values ('storage-ci-chat', 'storage-ci-owner', 'storage-ci-peer', 'Upload owner', 'Chat participant', 'storage-ci-owner-peer')`);
    await db.query(`insert into messages (id, chat_id, sender_id, sender_name, text, media_url)
      values ('storage-ci-message', 'storage-ci-chat', 'storage-ci-owner', 'Upload owner', 'Fixture', $1)`, [upload.final]);
    await expectStatus(await call("/chat/storage-ci-chat/messages", { session: peer }), 200);
    await expectStatus(await call("/chat/storage-ci-chat/messages", { session: other }), 403);
    await expectStatus(await call("/chat/storage-ci-chat/read", { session: other, method: "POST" }), 403);
    await expectStatus(await download(upload.final, peer), 200);
    await expectStatus(await download(upload.final, other), 403);

    await db.query(`insert into notifications (id, user_id, title, body)
      values ('storage-ci-notice', 'storage-ci-owner', 'Fixture', 'Private notification')`);
    await expectStatus(await call("/me/notifications/storage-ci-notice/read", { session: other, method: "PATCH" }), 200);
    await expectStatus(await call("/me/notifications/storage-ci-notice", { session: other, method: "DELETE" }), 200);
    const { rows } = await db.query("select is_read from notifications where id = 'storage-ci-notice'");
    assert.deepEqual(rows, [{ is_read: false }]);
    await expectStatus(await call("/me/notifications/storage-ci-notice/read", { session: owner, method: "PATCH" }), 200);
    const { rows: readRows } = await db.query("select is_read from notifications where id = 'storage-ci-notice'");
    assert.deepEqual(readRows, [{ is_read: true }]);
  });
});
