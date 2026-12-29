import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import express from "express";
import * as bcrypt from "bcryptjs";
import { db, pool } from "@workspace/db";
import { usersTable, otpsTable, adminBlacklistTable, authSessionsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import authSelectedRecoveryRouter from "../../src/routes/authSelectedRecovery";
import authRouter from "../../src/routes/auth";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("real password and reset HTTP routes conceal account details while preserving recovery", async () => {
  const phone = "03000000821";
  const email = "isolated-recovery@example.invalid";
  const unknownPhone = "03000000829";
  const password = "isolated-recovery-fixture-password";
  const passwordHash = await bcrypt.hash(password, 10);
  await db.insert(usersTable).values([
    { id: "privacy-customer", name: "CI Recovery", phone, email, emailVerified: true, publicId: "C00821", role: "customer", accountStatus: "active", password: passwordHash },
    { id: "privacy-otp-only", name: "CI OTP only", phone: "03000000822", publicId: "C00822", role: "customer", accountStatus: "active" },
    { id: "privacy-blocked", name: "CI suspended", phone: "03000000823", publicId: "C00823", role: "customer", accountStatus: "active", password: passwordHash },
  ]);
  await db.insert(adminBlacklistTable).values({ id: "privacy-blacklist", type: "phone", value: "03000000823", isActive: true });
  let code = "";
  let deliveries = 0;
  const transport = createServer(async (req,res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.number, "923000000821");
    code = String(body.text).match(/\b\d{4}\b/)?.[0] || "";
    deliveries++;
    res.writeHead(201, {"content-type":"application/json"});
    res.end(JSON.stringify({key:{id:"isolated-transport"}}));
  });
  transport.listen(0,"127.0.0.1"); await once(transport,"listening");
  const transportAddress = transport.address();
  assert.ok(transportAddress && typeof transportAddress !== "string");
  process.env.EVOLUTION_API_BASE_URL = "http://127.0.0.1:" + transportAddress.port;
  process.env.EVOLUTION_API_KEY = "isolated-evolution-fixture";
  process.env.EVOLUTION_INSTANCE = "Athoo";
  process.env.EVOLUTION_OTP_MESSAGE_TEMPLATE = "Your code is {code}.";
  process.env.OTP_DELIVERY_MODE = "first_success";
  process.env.EMAIL_PROVIDER = "smtp";
  process.env.SMTP_HOST = ""; // Never send real email in this fixture.
  const app = express();
  app.use(express.json());
  app.use("/auth",authSelectedRecoveryRouter,authRouter);
  const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
  try {
    const listen = server.address(); assert.ok(listen && typeof listen !== "string");
    const post = async (path: string, body: object) => {
      const r = await fetch("http://127.0.0.1:" + listen.port + "/auth/" + path,{method:"POST",headers:{"content-type":"application/json","x-athoo-device-id":"isolated-auth-privacy-device"},body:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});
      return {status:r.status, body:await r.json()};
    };
    const login = (identifier: string, role = "customer", supplied = "wrong-fixture-password") => post("login",{identifier,role,password:supplied});
    const known = await login(phone);
    assert.equal(known.status,401);
    for (const response of [await login(unknownPhone),await login(phone,"provider"),await login("03000000822"),await login("03000000823")]) assert.deepEqual(response,known);
    assert.equal((await login(phone,"provider",password)).body.code,"ACCOUNT_ROLE_MISMATCH");
    assert.equal((await login("03000000823","customer",password)).body.code,"ACCOUNT_SUSPENDED");
    const logged = await login(phone,"customer",password);
    assert.equal(logged.status,200);
    const send = (identifier: string, role = "customer") => post("forgot-password/send-otp",{identifier,role});
    const verify = (challengeToken: string, otp: string) => post("forgot-password/verify-otp",{challengeToken,code:otp});
    const [knownEmail,unknownEmail] = [await send(email),await send("missing@example.invalid")];
    const strip = (r: any) => { const {challengeToken,...rest}=r.body; return {status:r.status, ...rest}; };
    assert.deepEqual(strip(knownEmail),strip(unknownEmail));
    const unknown = await send(unknownPhone);
    const wrongRole = await send(phone,"provider");
    const blocked = await send("03000000823");
    const good = await send(phone);
    const resend = await send(phone);
    assert.equal(deliveries,1);
    assert.ok(/^\d{4}$/.test(code));
    const all = [knownEmail,unknownEmail,unknown,wrongRole,blocked,good,resend];
    const lengths = new Set<number>();
    for (const r of all) {
      assert.deepEqual(strip(r),strip(good));
      assert.equal(r.status,200);
      const claim = JSON.parse(Buffer.from(r.body.challengeToken.split(".")[1],"base64url").toString());
      assert.match(claim.userId,/^reset-challenge-v2:/);
      assert.doesNotMatch(JSON.stringify(claim),/0300000082|example\.invalid/);
      lengths.add(r.body.challengeToken.length);
      assert.equal(Object.hasOwn(r.body,"code"),false);
    }
    assert.equal(lengths.size,1);
    assert.notEqual(good.body.challengeToken,resend.body.challengeToken);
    const incorrect = code === "1234" ? "1235" : "1234";
    const expected = await verify(good.body.challengeToken,incorrect);
    assert.equal(expected.status,400);
    for (const r of [unknownEmail,unknown,wrongRole,blocked]) assert.deepEqual(await verify(r.body.challengeToken,code),expected);
    const active = await db.query.otpsTable.findFirst({where:and(eq(otpsTable.phone,phone),eq(otpsTable.purpose,"password_reset"),eq(otpsTable.used,false))});
    assert.ok(active);
    for (let attempt=1;attempt<active.maxAttempts;attempt++) assert.deepEqual(await verify(resend.body.challengeToken,incorrect),expected);
    assert.deepEqual(await verify(good.body.challengeToken,code),expected);
    const exhausted = await db.query.otpsTable.findFirst({where:eq(otpsTable.id,active.id)});
    assert.equal(exhausted?.invalidatedReason,"attempt_limit");
    assert.equal(exhausted?.attempts,active.maxAttempts);
    const expiring = await send(phone);
    assert.equal(deliveries,2);
    const expiration = await db.query.otpsTable.findFirst({where:and(eq(otpsTable.phone,phone),eq(otpsTable.purpose,"password_reset"),eq(otpsTable.used,false))});
    assert.ok(expiration);
    await db.update(otpsTable).set({expiresAt:new Date(Date.now()-1000)}).where(eq(otpsTable.id,expiration.id));
    assert.deepEqual(await verify(expiring.body.challengeToken,code),expected);
    assert.equal((await db.query.otpsTable.findFirst({where:eq(otpsTable.id,expiration.id)}))?.invalidatedReason,"expired");
    const next = await send(phone);
    assert.equal(deliveries,3);
    const nextCode = code;
    assert.deepEqual(await verify(good.body.challengeToken,nextCode),expected);
    const verified = await verify(next.body.challengeToken,nextCode);
    assert.equal(verified.status,200);
    assert.ok(verified.body.resetToken);
    const reset = await post("forgot-password/reset",{resetToken:verified.body.resetToken,newPassword:"isolated-new-recovery-password"});
    assert.equal(reset.status,200);
    const sessions=await db.query.authSessionsTable.findMany({where:eq(authSessionsTable.userId,"privacy-customer")});
    assert.ok(sessions.length > 0 && sessions.every(session=>session.revokedAt));
    assert.equal((await post("forgot-password/reset",{resetToken:verified.body.resetToken,newPassword:"isolated-other-password"})).status,400);
    assert.equal((await login(phone,"customer",password)).status,401);
    assert.equal((await login(phone,"customer","isolated-new-recovery-password")).status,200);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM otps WHERE phone = ANY($1)",[[unknownPhone,"03000000823"]])).rows[0].count,0);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await new Promise<void>(resolve=>transport.close(()=>resolve()));
  }
});

test("phone login and registration OTPs conceal pre-proof account state; eligible flow, cooldown and failed delivery remain safe", { timeout: 30_000 }, async () => {
  const phone = "03000000831", unknown = "03000000832", blocked = "03000000833";
  const failed = "03000000834", newPhone = "03000000835", provider = "03000000836";
  await db.insert(usersTable).values([
    { id: "phone-privacy-login", name: "CI phone login", phone, publicId: "C00831", role: "customer", accountStatus: "active" },
    { id: "phone-privacy-blocked", name: "CI phone blocked", phone: blocked, publicId: "C00833", role: "customer", accountStatus: "active" },
    { id: "phone-privacy-failed", name: "CI phone failure", phone: failed, publicId: "C00834", role: "customer", accountStatus: "active" },
    { id: "phone-privacy-provider", name: "CI phone provider", phone: provider, publicId: "P00836", role: "provider", accountStatus: "active" },
  ]);
  await db.insert(adminBlacklistTable).values({ id: "phone-privacy-blacklist", type: "phone", value: blocked, isActive: true });
  const deliveries = new Map<string, string[]>();
  const transport = createServer(async (req,res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const destination = "0" + String(body.number).slice(2);
    assert.ok([phone, failed, newPhone, provider].includes(destination), "unexpected destination");
    const code = String(body.text).match(/\b\d{4}\b/)?.[0] || "";
    assert.match(code, /^\d{4}$/);
    deliveries.set(destination, [...(deliveries.get(destination) || []), code]);
    res.writeHead(destination === failed ? 503 : 201, {"content-type":"application/json"});
    res.end(JSON.stringify({key:{id:"isolated-transport"}}));
  });
  transport.listen(0,"127.0.0.1"); await once(transport,"listening");
  const transportAddress = transport.address();
  assert.ok(transportAddress && typeof transportAddress !== "string");
  Object.assign(process.env, {
    NODE_ENV: "production",
    ALLOW_DEV_OTP_RESPONSE: "false",
    EVOLUTION_API_BASE_URL: "http://127.0.0.1:" + transportAddress.port,
    EVOLUTION_API_KEY: "isolated-phone-fixture",
    EVOLUTION_INSTANCE: "Athoo",
    EVOLUTION_OTP_MESSAGE_TEMPLATE: "Your code is {code}.",
    OTP_DELIVERY_MODE: "first_success",
    OTP_DELIVERY_CHANNELS: "evolution_whatsapp",
    EMAIL_PROVIDER: "smtp",
    SMTP_HOST: "",
  });
  const app = express();
  app.use(express.json());
  app.use("/auth", authRouter);
  const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
  try {
    const listen = server.address(); assert.ok(listen && typeof listen !== "string");
    let requestCount = 0;
    const post = async (path: string, body: object) => {
      requestCount++;
      const r = await fetch("http://127.0.0.1:" + listen.port + "/auth/" + path,{
        method:"POST",headers:{"content-type":"application/json","x-athoo-device-id":"isolated-phone-privacy-device"},
        body:JSON.stringify(body),signal:AbortSignal.timeout(10_000),
      });
      return {status:r.status, body:await r.json()};
    };
    const send = (number: string, role = "customer", purpose = "login") => post("send-otp", {phone:number,role,purpose});
    const verify = (number: string, code: string, role = "customer", purpose = "login") => post("verify-otp", {phone:number,code,role,purpose});
    const latestCode = (number: string) => deliveries.get(number)?.at(-1) || "";
    const activeOtp = (number: string, purpose = "login") => db.query.otpsTable.findFirst({
      where:and(eq(otpsTable.phone,number),eq(otpsTable.purpose,purpose),eq(otpsTable.used,false)),
    });

    // 24 requests against the same real phone, with an actual provider fixture.
    const burstAt = performance.now();
    const burst = await Promise.all(Array.from({length:24},()=>send(phone)));
    const sendElapsedMs = Math.round(performance.now()-burstAt);
    const accepted = burst[0];
    assert.equal(accepted.status,200);
    assert.equal(accepted.body.success,true);
    assert.deepEqual(Object.keys(accepted.body).sort(),["expiresInSeconds","message","purpose","resendAfterSeconds","success"]);
    for (const response of burst) assert.deepEqual(response,accepted);
    assert.equal(deliveries.get(phone)?.length,1);
    for (const response of [await send(unknown),await send(blocked),await send(phone,"provider"),await send(provider,"customer"),await send(failed)]) {
      assert.deepEqual(response,accepted);
    }
    assert.equal(deliveries.size,2);
    assert.equal(deliveries.get(failed)?.length,1);
    const failedOtp=await db.query.otpsTable.findFirst({where:and(eq(otpsTable.phone,failed),eq(otpsTable.purpose,"login"))});
    assert.equal(failedOtp?.used,true);
    assert.equal(failedOtp?.invalidatedReason,"delivery_failed");

    const goodCode=latestCode(phone);
    const incorrect = goodCode === "1234" ? "1235" : "1234";
    const generic=await verify(unknown,incorrect);
    assert.equal(generic.status,400);
    assert.equal(generic.body.code,"OTP_INVALID");
    for (const result of [await verify(blocked,incorrect),await verify(phone,goodCode,"provider"),await verify(failed,latestCode(failed))]) {
      assert.deepEqual(result,generic);
    }
    const reserved=await activeOtp(phone);
    assert.ok(reserved);
    const attemptAt = performance.now();
    const guesses = await Promise.all(Array.from({length:24},()=>verify(phone,incorrect)));
    const attemptElapsedMs = Math.round(performance.now()-attemptAt);
    for (const result of guesses) assert.deepEqual(result,generic);
    const exhausted=await db.query.otpsTable.findFirst({where:eq(otpsTable.id,reserved.id)});
    assert.equal(exhausted?.attempts,reserved.maxAttempts);
    assert.equal(exhausted?.invalidatedReason,"attempt_limit");
    assert.deepEqual(await verify(phone,goodCode),generic);

    assert.deepEqual(await send(phone),accepted);
    const expiring=await activeOtp(phone); assert.ok(expiring);
    await db.update(otpsTable).set({expiresAt:new Date(Date.now()-1000)}).where(eq(otpsTable.id,expiring.id));
    assert.deepEqual(await verify(phone,latestCode(phone)),generic);
    assert.equal((await db.query.otpsTable.findFirst({where:eq(otpsTable.id,expiring.id)}))?.invalidatedReason,"expired");
    assert.deepEqual(await send(phone),accepted);
    const consumed = await Promise.all(Array.from({length:12},()=>verify(phone,latestCode(phone))));
    const logged=consumed.filter(r=>r.status===200);
    assert.equal(logged.length,1);
    assert.ok(logged[0].body.token && logged[0].body.refreshToken);
    assert.equal(logged[0].body.user.id,"phone-privacy-login");
    for (const result of consumed.filter(r=>r.status!==200)) assert.deepEqual(result,generic);
    const providerResponse=await send(provider,"provider");
    assert.deepEqual(providerResponse,accepted);
    const providerLogin=await verify(provider,latestCode(provider),"provider");
    assert.equal(providerLogin.status,200);
    assert.equal(providerLogin.body.user.id,"phone-privacy-provider");

    // Registration of a genuinely new phone still yields a role-bound token.
    // A registered phone receives a phone-only proof, then an accurate sign-in hint.
    const newRegistration=await send(newPhone,"customer","registration");
    const duplicate=await send(phone,"provider","registration");
    const blockedRegistration=await send(blocked,"customer","registration");
    assert.deepEqual(duplicate,newRegistration);
    assert.deepEqual(blockedRegistration,newRegistration);
    assert.deepEqual(await verify(phone,incorrect,"customer","registration"),generic);
    const duplicateVerified=await verify(phone,latestCode(phone),"provider","registration");
    assert.equal(duplicateVerified.status,409);
    assert.equal(duplicateVerified.body.code,"ACCOUNT_ALREADY_EXISTS");
    assert.equal(duplicateVerified.body.existingRole,"customer");
    assert.equal(Object.hasOwn(duplicateVerified.body,"registrationToken"),false);
    const registrationVerified=await verify(newPhone,latestCode(newPhone),"customer","registration");
    assert.equal(registrationVerified.status,200);
    assert.ok(registrationVerified.body.registrationToken);
    assert.equal(registrationVerified.body.isNewUser,true);
    assert.deepEqual(await verify(newPhone,latestCode(newPhone),"customer","registration"),generic);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM otps WHERE phone = ANY($1)",[[unknown,blocked]])).rows[0].count,0);
    assert.equal(deliveries.has(unknown),false);
    assert.equal(deliveries.has(blocked),false);
    console.log(JSON.stringify({phoneOtpRequests:requestCount,burst:24,sendElapsedMs,attemptElapsedMs,parallelCorrect:12,successfulSessions:logged.length,preProofResponsesUniform:true,failedDeliveryInvalidated:true,noUnknownOrBlockedDelivery:true}));
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await new Promise<void>(resolve=>transport.close(()=>resolve()));
  }
});
