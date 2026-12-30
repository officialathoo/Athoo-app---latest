import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, emailPreferencesTable, authSessionsTable, emailVerificationChallengesTable } from "@workspace/db/schema";
import { and, eq, sql } from "drizzle-orm";
import authRouter from "../../src/routes/auth";
import accountRouter from "../../src/routes/account";
import { signAccessToken, signPurposeToken } from "../../src/middlewares/auth";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());
const phone = (i: number) => "030000006" + String(i).padStart(2, "0");
const device = "isolated-registration-test";
const proof = (number: string, role: "customer" | "provider") =>
  signPurposeToken({userId: "registration:" + number, role, purpose: "registration_verified"}, "15m");

test("real registration races, referral accounting and mailbox claim are atomic", {timeout: 90_000}, async () => {
  process.env.EMAIL_PROVIDER = "disabled";
  process.env.EMAIL_REGISTRATION_VERIFICATION_ENABLED = "false";
  const referrer = {id:"registration-ci-referrer",name:"Synthetic referrer",phone:phone(99),publicId:"CIREF999",role:"customer",referralCode:"CI-REF-2026",referralCount:0};
  await db.insert(usersTable).values(referrer);
  const app=express(); app.use(express.json()); app.use("/auth",authRouter); app.use("/account",accountRouter);
  const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
  try {
    const addr=server.address(); assert.ok(addr&&typeof addr!=="string");
    const base="http://127.0.0.1:"+addr.port;
    let requests=0;
    const post=async(path:string,body:object,token?:string)=>{
      requests++;
      const r=await fetch(base+path,{method:"POST",headers:{"content-type":"application/json","x-athoo-device-id":device,...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(20_000)});
      return {status:r.status,body:await r.json()};
    };
    const payload=(number:string,extra:Record<string,unknown>={})=>({
      name:"Isolated registration",phone:number,role:"customer",termsAccepted:true,privacyAccepted:true,
      registrationToken:proof(number,"customer"),referralCode:referrer.referralCode,...extra
    });
    const register=(number:string,extra:Record<string,unknown>={})=>post("/auth/register",payload(number,extra));
    const begin=performance.now();
    const samePhone=await Promise.all(Array.from({length:12},()=>register(phone(0))));
    assert.equal(samePhone.filter(r=>r.status===200).length,1);
    const conflict=samePhone.find(r=>r.status===409);assert.ok(conflict);assert.equal(conflict.body.code,"REGISTRATION_DETAILS_CONFLICT");
    for(const r of samePhone.filter(r=>r.status!==200))assert.deepEqual(r,conflict);
    const email="registration-race@example.invalid";
    const sameEmail=await Promise.all(Array.from({length:16},(_,i)=>register(phone(i+1),{email:i%2?email.toUpperCase():email})));
    assert.equal(sameEmail.filter(r=>r.status===200).length,1);
    for(const r of sameEmail.filter(r=>r.status!==200))assert.deepEqual(r,conflict);
    assert.equal(await db.$count(usersTable,sql`lower(trim(${usersTable.email})) = ${email}`),1);
    const distinct=await Promise.all(Array.from({length:12},(_,i)=>register(phone(i+30))));
    assert.ok(distinct.every(r=>r.status===200&&r.body.token&&r.body.refreshToken));
    const invalid=await register(phone(50),{registrationToken:proof(phone(51),"customer")});
    assert.equal(invalid.status,403);
    const providerExtra={role:"provider",fatherName:"Synthetic parent",cnicNumber:"0000000000001",
      cnicLifetime:true,services:["Synthetic service"],policeIssuedAt:new Date(Date.now()-86400000).toISOString().slice(0,10),
      policeExpiresAt:new Date(Date.now()+30*86400000).toISOString().slice(0,10)};
    const cnic=await Promise.all(Array.from({length:8},(_,i)=>register(phone(i+60),{...providerExtra,registrationToken:proof(phone(i+60),"provider")})));
    assert.equal(cnic.filter(r=>r.status===200).length,1);
    for(const r of cnic.filter(r=>r.status!==200))assert.deepEqual(r,conflict);
    assert.equal(await db.$count(usersTable,eq(usersTable.cnicNumber,providerExtra.cnicNumber)),1);
    const countBefore=(await db.query.usersTable.findFirst({where:eq(usersTable.id,referrer.id)}))?.referralCount;
    assert.equal(countBefore,15);

    // A synthetic account email proof and registration compete for the same
    // normalized email. Actual route+database code must permit only one claim.
    const account={id:"registration-ci-email-owner",name:"Synthetic email owner",phone:phone(80),publicId:"CIREF880",role:"customer",email:"registration-old@example.invalid",emailVerified:true};
    await db.insert(usersTable).values(account);
    const sid="registration-ci-email-session";
    await db.insert(authSessionsTable).values({id:sid,userId:account.id,refreshTokenHash:"registration-fixture-session-hash",deviceId:device,expiresAt:new Date(Date.now()+300000)});
    const target="registration-cross-race@example.invalid", code="246810";
    const hashSecret=String(process.env.EMAIL_OTP_HASH_SECRET||process.env.OTP_HASH_SECRET||process.env.JWT_SECRET||"").trim();
    assert.ok(hashSecret);
    await db.insert(emailVerificationChallengesTable).values({id:randomUUID(),userId:account.id,email:target,role:"customer",purpose:"email_change",codeHash:createHmac("sha256",hashSecret).update(`${account.id}|${target}|email_change|${code}`).digest("hex"),expiresAt:new Date(Date.now()+300000)});
    const race=await Promise.all([register(phone(81),{email:target}),post("/account/email/verify",{newEmail:target,code},signAccessToken(account,sid))]);
    assert.equal(race.filter(r=>r.status===200).length,1);
    assert.equal(race.filter(r=>r.status===409).length,1);
    assert.equal(await db.$count(usersTable,sql`lower(trim(${usersTable.email})) = ${target}`),1);
    const expectedReferrals=15+(race[0].status===200?1:0);

    // Isolated DB fault injection: fail session creation after commit. User
    // remains registered and is instructed to sign in; replay cannot increment.
    await pool.query(`CREATE FUNCTION ci_fail_registration_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id AND phone='${phone(90)}') THEN RAISE EXCEPTION 'isolated session fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ci_fail_registration_session BEFORE INSERT ON auth_sessions FOR EACH ROW EXECUTE FUNCTION ci_fail_registration_session()`);
    try {
      const committed=await register(phone(90));
      assert.equal(committed.status,503);assert.equal(committed.body.code,"REGISTRATION_CREATED_SIGN_IN");
      assert.deepEqual(await register(phone(90)),conflict);
      assert.ok(await db.query.usersTable.findFirst({where:eq(usersTable.phone,phone(90))}));
    } finally {await pool.query("DROP TRIGGER ci_fail_registration_session ON auth_sessions; DROP FUNCTION ci_fail_registration_session()");}
    // A dependent insert failure must undo the account itself and any referral
    // credit, not leave a partial registration.
    await pool.query(`CREATE FUNCTION ci_fail_registration_preferences() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id AND phone='${phone(91)}') THEN RAISE EXCEPTION 'isolated preferences fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ci_fail_registration_preferences BEFORE INSERT ON email_preferences FOR EACH ROW EXECUTE FUNCTION ci_fail_registration_preferences()`);
    try {
      const failed=await register(phone(91));
      assert.equal(failed.status,500);
      assert.equal(await db.$count(usersTable,eq(usersTable.phone,phone(91))),0);
    } finally {await pool.query("DROP TRIGGER ci_fail_registration_preferences ON email_preferences; DROP FUNCTION ci_fail_registration_preferences()");}
    const referrals=await db.query.usersTable.findMany({where:eq(usersTable.referredBy,referrer.id),columns:{id:true}});
    assert.equal(referrals.length,expectedReferrals+1);
    assert.equal((await db.query.usersTable.findFirst({where:eq(usersTable.id,referrer.id)}))?.referralCount,referrals.length);
    for(const user of referrals)assert.equal(await db.$count(emailPreferencesTable,eq(emailPreferencesTable.userId,user.id)),1);
    console.log(JSON.stringify({registrationRequests:requests,duplicatePhoneBurst:12,duplicateEmailBurst:16,distinctReferralBurst:12,duplicateCnicBurst:8,mailboxRaceSingleOwner:true,committedSessionFault:true,dependentWriteRollback:true,referralCount:referrals.length,elapsedMs:Math.round(performance.now()-begin)}));
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});
