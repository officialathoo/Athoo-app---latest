import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import express from "express";
import * as bcrypt from "bcryptjs";
import { db, pool } from "@workspace/db";
import { usersTable, otpsTable, adminBlacklistTable, authSessionsTable, emailVerificationChallengesTable } from "@workspace/db/schema";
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

test("email OTP admission, mailbox proof, concurrent resend and stale-address races are safe", { timeout: 45_000 }, async t => {
  const known = "ci-email-known@example.invalid", pending = "ci-email-pending@example.invalid";
  const unknown = "ci-email-unknown@example.invalid", blocked = "ci-email-blocked@example.invalid";
  const failed = "ci-email-failed@example.invalid", ambiguous = "ci-email-duplicate@example.invalid";
  const raceVerify = "ci-email-race-verify@example.invalid", raceLogin = "ci-email-race-login@example.invalid";
  const fixtures = [
    { id: "email-privacy-known", email: known, emailVerified: true },
    { id: "email-privacy-pending", email: pending, emailVerified: false },
    { id: "email-privacy-blocked", email: blocked, emailVerified: true },
    { id: "email-privacy-failed", email: failed, emailVerified: true },
    { id: "email-privacy-duplicate1", email: ambiguous, emailVerified: false },
    { id: "email-privacy-duplicate2", email: ambiguous, emailVerified: false },
    { id: "email-privacy-race-verify", email: raceVerify, emailVerified: false },
    { id: "email-privacy-race-login", email: raceLogin, emailVerified: true },
  ];
  await db.insert(usersTable).values(fixtures.map((item,i)=>({
    ...item, name:"CI email fixture", phone:"0300000084"+i, publicId:"C0084"+i,
    role:"customer", accountStatus:"active",
  })));
  await db.insert(adminBlacklistTable).values({ id:"email-privacy-blacklist", type:"email", value:blocked, isActive:true });
  const deliveries = new Map<string,string[]>();
  const transport = createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    assert.ok(fixtures.some(f=>f.email===body.to));
    const code=String(body.text).match(/\b\d{6}\b/)?.[0]||"";
    assert.match(code,/^\d{6}$/);
    deliveries.set(body.to,[...(deliveries.get(body.to)||[]),code]);
    res.writeHead(body.to===failed?503:200,{"content-type":"application/json"});
    res.end(JSON.stringify({id:"isolated-email-receipt"}));
  });
  transport.listen(0,"127.0.0.1"); await once(transport,"listening");
  const addr=transport.address(); assert.ok(addr&&typeof addr!=="string");
  const originalFetch=globalThis.fetch;
  const providerUrl="https://isolated-email.invalid/send";
  // Production adapter requires HTTPS. Only this synthetic origin is bridged
  // to a real loopback HTTP provider, with no external network access.
  t.mock.method(globalThis,"fetch",async (input: RequestInfo | URL, init?: RequestInit)=>{
    const url=String(input);
    if(url===providerUrl) return originalFetch("http://127.0.0.1:"+addr.port+"/send",init);
    assert.ok(url.startsWith("http://127.0.0.1:"),"non-fixture network request blocked");
    return originalFetch(input,init);
  });
  Object.assign(process.env,{
    NODE_ENV:"production",ALLOW_DEV_OTP_RESPONSE:"false",
    EMAIL_PROVIDER:"http_json",EMAIL_HTTP_ENDPOINT:providerUrl,
    EMAIL_FROM_ADDRESS:"fixture@example.invalid",EMAIL_HTTP_BODY_TEMPLATE_JSON:"",
    EMAIL_REGISTRATION_VERIFICATION_ENABLED:"true",
  });
  const app=express(); app.use(express.json()); app.use("/auth",authRouter);
  const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
  try {
    const listen=server.address(); assert.ok(listen&&typeof listen!=="string");
    let requestCount=0;
    const post=async(path:string,body:object)=>{
      requestCount++;
      const r=await fetch("http://127.0.0.1:"+listen.port+"/auth/email/"+path,{
        method:"POST",headers:{"content-type":"application/json","x-athoo-device-id":"isolated-email-privacy-device"},
        body:JSON.stringify(body),signal:AbortSignal.timeout(15_000),
      });
      return {status:r.status,body:await r.json()};
    };
    const send=(email:string,role="customer",verification=false)=>post(verification?"verification/send":"send-otp",{email,role});
    const verify=(email:string,code:string,role="customer",verification=false)=>post(verification?"verification/verify":"verify-otp",{email,role,code});
    const latest=(email:string)=>deliveries.get(email)?.at(-1)||"";
    const withoutMask=(r:any)=>{const {maskedEmail,...body}=r.body;return {status:r.status,body};};
    const open=async(email:string,purpose:string)=>db.query.emailVerificationChallengesTable.findFirst({
      where:and(eq(emailVerificationChallengesTable.email,email),eq(emailVerificationChallengesTable.purpose,purpose)),
      orderBy:(c,{desc})=>[desc(c.createdAt),desc(c.id)]
    });
    const age=async(email:string,purpose:string)=>{const row=await open(email,purpose);assert.ok(row);await pool.query("UPDATE email_verification_challenges SET created_at = (now() AT TIME ZONE 'UTC') - interval '1 hour' WHERE id=$1",[row.id]);};
    const start=performance.now();
    const burst=await Promise.all(Array.from({length:24},()=>send(known)));
    const sendElapsedMs=Math.round(performance.now()-start);
    const accepted=burst[0]; assert.equal(accepted.status,200);
    assert.deepEqual(Object.keys(accepted.body).sort(),["expiresInSeconds","maskedEmail","message","resendAfterSeconds","success"]);
    for(const r of burst) assert.deepEqual(r,accepted);
    assert.equal(deliveries.get(known)?.length,1);
    for(const r of [await send(unknown),await send(pending),await send(blocked),await send(known,"provider"),await send(ambiguous),await send(failed)]) assert.deepEqual(withoutMask(r),withoutMask(accepted));
    assert.equal(deliveries.size,2);
    assert.equal((await open(failed,"login"))?.invalidatedReason,"delivery_failed");
    const invalid=await verify(unknown,"123456");
    assert.equal(invalid.status,400); assert.equal(invalid.body.code,"EMAIL_OTP_INVALID");
    const incorrect=latest(known)==="123456"?"123457":"123456";
    for(const r of [await verify(known,latest(known),"provider"),await verify(pending,incorrect),await verify(blocked,incorrect),await verify(failed,latest(failed))]) assert.deepEqual(r,invalid);
    const started=performance.now();
    const guesses=await Promise.all(Array.from({length:24},()=>verify(known,incorrect)));
    const attemptElapsedMs=Math.round(performance.now()-started);
    for(const r of guesses) assert.deepEqual(r,invalid);
    const exhausted=await open(known,"login"); assert.ok(exhausted);
    assert.equal(exhausted.attempts,exhausted.maxAttempts);
    assert.equal(exhausted.invalidatedReason,"attempt_limit");
    assert.deepEqual(await verify(known,latest(known)),invalid);
    await age(known,"login");
    await send(known);
    const expiring=await open(known,"login"); assert.ok(expiring);
    await db.update(emailVerificationChallengesTable).set({expiresAt:new Date(Date.now()-1000)}).where(eq(emailVerificationChallengesTable.id,expiring.id));
    assert.deepEqual(await verify(known,latest(known)),invalid);
    await age(known,"login");
    await send(known);
    const results=await Promise.all(Array.from({length:12},()=>verify(known,latest(known))));
    assert.equal(results.filter(r=>r.status===200).length,1);
    assert.ok(results.find(r=>r.status===200)?.body.token);
    for(const r of results.filter(r=>r.status!==200)) assert.deepEqual(r,invalid);

    // No public alreadyVerified shortcut, no ambiguous-account selection.
    const verifyAdmission=await send(pending,"customer",true);
    for(const r of [await send(known,"customer",true),await send(unknown,"customer",true),await send(blocked,"customer",true),await send(ambiguous,"customer",true)]) assert.deepEqual(withoutMask(r),withoutMask(verifyAdmission));
    assert.equal(Object.hasOwn(verifyAdmission.body,"alreadyVerified"),false);
    assert.deepEqual(await verify(known,latest(known)==="123456"?"123457":"123456","customer",true),invalid);
    const already=await verify(known,latest(known),"customer",true);
    assert.deepEqual(already,{status:200,body:{success:true}});
    const mailbox=await verify(pending,latest(pending),"customer",true);
    assert.deepEqual(mailbox,{status:200,body:{success:true}});
    assert.equal((await db.query.usersTable.findFirst({where:eq(usersTable.id,"email-privacy-pending")}))?.emailVerified,true);
    assert.deepEqual(await verify(pending,latest(pending),"customer",true),invalid);
    await send(pending);
    assert.equal((await verify(pending,latest(pending))).status,200);

    // Hold a concurrent email change uncommitted while the old code is
    // consumed. Final proof must recheck the row after obtaining its lock.
    for(const [email,id,verification] of [[raceVerify,"email-privacy-race-verify",true],[raceLogin,"email-privacy-race-login",false]] as const){
      const purpose=verification?"verify_email":"login";
      await send(email,"customer",verification);
      const challenge=await open(email,purpose); assert.ok(challenge);
      const client=await pool.connect();
      try{
        await client.query("BEGIN");
        await client.query("UPDATE users SET email=$1,email_verified=false WHERE id=$2",["changed-"+email,id]);
        const request=verify(email,latest(email),"customer",verification);
        let consumed=false;
        for(let i=0;i<100;i++){
          const result=await pool.query("SELECT invalidated_reason FROM email_verification_challenges WHERE id=$1",[challenge.id]);
          if(result.rows[0]?.invalidated_reason==="verified"){consumed=true;break;}
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        await client.query("COMMIT");
        assert.ok(consumed,"old proof was consumed before the competing address change committed");
        assert.deepEqual(await request,invalid);
        const current=await db.query.usersTable.findFirst({where:eq(usersTable.id,id)});
        assert.equal(current?.emailVerified,false); assert.equal(current?.email,"changed-"+email);
        const sessions=await db.query.authSessionsTable.findMany({where:eq(authSessionsTable.userId,id)});
        assert.equal(sessions.length,0);
      }finally{await client.query("ROLLBACK").catch(()=>undefined);client.release();}
    }
    assert.equal(deliveries.has(unknown),false);assert.equal(deliveries.has(blocked),false);assert.equal(deliveries.has(ambiguous),false);
    console.log(JSON.stringify({emailOtpRequests:requestCount,burst:24,sendElapsedMs,attemptElapsedMs,parallelCorrect:12,successfulSessions:1,staleAddressRaceDenials:2,preProofResponsesUniform:true,ambiguousOrBlockedDelivery:false}));
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await new Promise<void>(resolve=>transport.close(()=>resolve()));
  }
});
