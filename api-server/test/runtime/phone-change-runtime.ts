import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import * as bcrypt from "bcryptjs";
import { db, pool } from "@workspace/db";
import { usersTable, phoneChangeRequestsTable, authSessionsTable, pushTokensTable } from "@workspace/db/schema";
import { eq, and, isNull, sql } from "drizzle-orm";
import accountRouter from "../../src/routes/account";
import { createSession } from "../../src/lib/session";
import { requestTrace } from "../../src/lib/requestTrace";
const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname, "127.0.0.1"); assert.equal(target.pathname, "/athoo_queue_ci");
after(() => pool.end());
test("phone change requires fresh proof, delivers to new phone, limits attempts, and atomically revokes sessions", {timeout: 90000}, async () => {
  const id = "phone-change-ci", password = "isolated-test-password";
  const oldPhone = "03000009771", newPhone = "03000009772", occupied = "03000009773";
  await db.insert(usersTable).values([
    {id, role:"customer", name:"Synthetic phone change", phone:oldPhone, password:await bcrypt.hash(password,10), publicId:"CI09771", accountStatus:"active"},
    {id:"phone-change-other-ci", role:"customer", name:"Synthetic other account", phone:occupied, publicId:"CI09773", accountStatus:"active"},
  ]);
  const getUser = async () => (await db.query.usersTable.findFirst({where:eq(usersTable.id,id)}))!;
  const device = "phone-change-ci-device";
  const session = await createSession(await getUser(),{deviceId:device});
  let deliveredCode = "", deliveredNumber = "", failDelivery = false;
  const sms = express();
  sms.use(express.json());
  sms.post("/sms",(req,res)=>{
    deliveredCode = String(req.body.message).match(/\b\d{6}\b/)?.[0] || "";
    deliveredNumber = req.body.to;
    res.sendStatus(failDelivery ? 503 : 200);
  });
  const smsServer = sms.listen(0,"127.0.0.1"); await once(smsServer,"listening");
  const smsAddr = smsServer.address(); assert.ok(smsAddr && typeof smsAddr !== "string");
  process.env.OTP_DELIVERY_CHANNELS = "http_sms";
  process.env.SMS_PROVIDER = "http_json";
  process.env.SMS_HTTP_ENDPOINT = "http://127.0.0.1:" + smsAddr.port + "/sms";
  process.env.SMS_HTTP_AUTH_VALUE = "synthetic-ci";
  const app = express(); app.use(requestTrace,express.json()); app.use("/account",accountRouter);
  const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  let requests = 0;
  const post = async (path:string,body:object,token=session.token) => {
    requests++;
    const response = await fetch("http://127.0.0.1:"+addr.port+"/account/"+(path.startsWith("step-up/") ? path : "phone/"+path),{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token,"x-athoo-device-id":device},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    return {status:response.status,body:await response.json()};
  };
  const clearCooldown = async () => db.update(phoneChangeRequestsTable).set({createdAt:new Date(Date.now()-120000)}).where(eq(phoneChangeRequestsTable.userId,id));
  try {
    assert.equal((await post("request",{newPhone})).body.code,"STEP_UP_REQUIRED");
    assert.equal((await post("request",{newPhone,password:"wrong"})).body.code,"PASSWORD_INCORRECT");
    assert.equal((await post("request",{newPhone:"foo03000009772",password})).status,400);
    assert.equal((await post("request",{newPhone:occupied,password})).status,409);
    failDelivery = true;
    assert.equal((await post("request",{newPhone,password})).status,503);
    const failed = await db.query.phoneChangeRequestsTable.findFirst({where:eq(phoneChangeRequestsTable.userId,id)});
    assert.ok(failed); assert.equal((await post("verify",{requestId:failed.id,code:deliveredCode})).status,400);
    await clearCooldown(); failDelivery = false;
    const oldProofIssued = await post("step-up/request",{action:"phone_change",channel:"phone"});
    assert.equal(oldProofIssued.status,200,JSON.stringify(oldProofIssued.body));
    assert.equal(deliveredNumber,"923000009771");
    const oldProof = await post("step-up/verify",{action:"phone_change",channel:"phone",code:deliveredCode});
    assert.equal(oldProof.status,200,JSON.stringify(oldProof.body));
    const issued = await post("request",{newPhone:"+923000009772",verificationToken:oldProof.body.verificationToken});
    assert.equal(issued.status,200,JSON.stringify(issued.body)); assert.equal(deliveredNumber,"923000009772"); assert.match(deliveredCode,/^\d{6}$/); assert.equal(issued.body.code,undefined);
    const challenge = issued.body.requestId;
    assert.equal((await post("request",{newPhone,password})).status,429);
    const wrong = deliveredCode === "123456" ? "654321" : "123456";
    const burst = await Promise.all(Array.from({length:7},()=>post("verify",{requestId:challenge,code:wrong})));
    assert.equal(burst.filter(r=>r.status===429).length,3);
    assert.equal((await post("verify",{requestId:challenge,code:deliveredCode})).status,429);
    assert.equal((await getUser()).phone,oldPhone);
    await clearCooldown();
    const next = await post("request",{newPhone,password}); assert.equal(next.status,200);
    assert.equal((await post("verify",{requestId:challenge,code:deliveredCode})).status,400);
    const newId = next.body.requestId;
    await db.insert(pushTokensTable).values({id:"phone-change-push-ci",userId:id,token:"ExpoPushToken[phone-change-ci]",deviceId:device});
    // Failure after user update must undo the OTP consume and session revocation.
    await db.execute(sql.raw("CREATE FUNCTION ci_phone_fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.user_id = 'phone-change-ci' THEN RAISE EXCEPTION 'synthetic phone rollback'; END IF; RETURN OLD; END $$"));
    await db.execute(sql.raw("CREATE TRIGGER ci_phone_fail_delete BEFORE DELETE ON push_tokens FOR EACH ROW EXECUTE FUNCTION ci_phone_fail_delete()"));
    try {
      assert.equal((await post("verify",{requestId:newId,code:deliveredCode})).status,500);
      assert.equal((await getUser()).phone,oldPhone);
      assert.equal((await db.query.phoneChangeRequestsTable.findFirst({where:eq(phoneChangeRequestsTable.id,newId)}))?.verified,false);
    } finally {
      await db.execute(sql.raw("DROP TRIGGER ci_phone_fail_delete ON push_tokens"));
      await db.execute(sql.raw("DROP FUNCTION ci_phone_fail_delete()"));
    }
    const results=await Promise.all(Array.from({length:10},()=>post("verify",{requestId:newId,code:deliveredCode})));
    assert.equal(results.filter(r=>r.status===200).length,1,JSON.stringify(results.map(r=>r.status)));
    assert.equal((await getUser()).phone,newPhone);
    assert.equal(await db.$count(authSessionsTable,and(eq(authSessionsTable.userId,id),isNull(authSessionsTable.revokedAt))),0);
    assert.equal(await db.$count(pushTokensTable,eq(pushTokensTable.userId,id)),0);
    console.log(JSON.stringify({requests,wrongCodeBurst:7,concurrentCorrectAttempts:10,winners:1,deliveryFailureRejected:true,rollbackVerified:true,oldSessionRevoked:true}));
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await new Promise<void>(resolve=>smsServer.close(()=>resolve()));
  }
});
