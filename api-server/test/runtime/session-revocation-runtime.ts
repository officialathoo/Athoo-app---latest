import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import * as bcrypt from "bcryptjs";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, pushTokensTable } from "@workspace/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import authRouter from "../../src/routes/auth";
import accountRouter from "../../src/routes/account";
import { createSession, revokeAllUserSessions, revokeSession, rotateSession } from "../../src/lib/session";
import { registerSessionConnection, unregisterSessionConnection } from "../../src/lib/sessionConnections";
import { resolveCurrentPushTokens } from "../../src/lib/notifications";
import { requestTrace } from "../../src/lib/requestTrace";

const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname,"127.0.0.1"); assert.equal(target.pathname,"/athoo_queue_ci");
after(() => pool.end());

test("credential change and revocation atomically remove private push ownership and fence newer sessions", {timeout:90_000}, async () => {
  const id = "session-revoke-ci", otherId = "session-revoke-other-ci";
  const password = "isolated-password-before";
  const hash = await bcrypt.hash(password,10);
  await db.insert(usersTable).values([
    {id,name:"Synthetic security account",phone:"03000009976",publicId:"C09976",role:"customer",accountStatus:"active",password:hash,biometricEnabled:true},
    {id:otherId,name:"Synthetic other account",phone:"03000009977",publicId:"C09977",role:"customer",accountStatus:"active",password:hash},
  ]);
  const getUser = async (userId=id) => {
    const row=await db.query.usersTable.findFirst({where:eq(usersTable.id,userId)});
    assert.ok(row); return row;
  };
  const deviceA="session-revoke-device-a", deviceB="session-revoke-device-b", otherDevice="session-revoke-other-device";
  const sessionId = (token:string) => JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString()).sessionId as string;
  const login = async (deviceId:string,userId=id) => createSession(await getUser(userId),{deviceId});
  const app=express();app.use(requestTrace,express.json());app.use("/api/auth",authRouter);app.use("/api/me/account",accountRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address&&typeof address!=="string");
  const base="http://127.0.0.1:"+address.port;
  const request = async (path:string, token:string, device:string, body:object, method="POST") => {
    const res=await fetch(base+path,{method,headers:{"content-type":"application/json",authorization:"Bearer "+token,"x-athoo-device-id":device},body:JSON.stringify(body),signal:AbortSignal.timeout(25000)});
    return {status:res.status,body:await res.json()};
  };
  const push = (token:string,device:string,value:string) => request("/api/auth/push-token",token,device,{expoPushToken:value,platform:"android"},"PATCH");
  const pushValues = async (userId=id) => [...((await resolveCurrentPushTokens([userId])).get(userId)||[])].sort();
  const assertCleared = async () => {
    assert.deepEqual(await pushValues(),[]);
    assert.equal((await getUser()).expoPushToken,null);
    assert.equal((await getUser()).biometricEnabled,false);
    assert.equal((await db.select().from(authSessionsTable).where(and(eq(authSessionsTable.userId,id),isNull(authSessionsTable.revokedAt)))).length,0);
  };
  const closed: string[]=[];
  const socket = (sid:string,label:string) => registerSessionConnection({readyState:1,close(){closed.push(label)}} as any,id,sid);
  const connections: any[]=[];
  try {
    const other=await login(otherDevice,otherId);
    assert.equal((await push(other.token,otherDevice,"ExpoPushToken[synthetic-other-token]")).status,200);
    const a=await login(deviceA);
    connections.push(socket(sessionId(a.token),"old"));
    assert.equal((await push(a.token,deviceA,"ExpoPushToken[synthetic-old-token]")).status,200);
    const b=await login(deviceB);
    connections.push(socket(sessionId(b.token),"replacement"));
    assert.deepEqual(closed,["old"]);
    assert.equal((await push(b.token,deviceB,"ExpoPushToken[synthetic-new-token]")).status,200);
    await revokeSession(sessionId(a.token),"late_old_device_cleanup");
    assert.deepEqual(closed,["old"]);
    assert.deepEqual(await pushValues(),["ExpoPushToken[synthetic-new-token]"]);
    assert.equal((await push(a.token,deviceA,"ExpoPushToken[synthetic-revoked-try]")).status,401);
    // A legacy mirror and secondary registration must both be cleared.
    await db.insert(pushTokensTable).values({id:"revocation-extra-ci",userId:id,token:"ExpoPushToken[synthetic-extra-token]",deviceId:deviceA});
    await db.update(usersTable).set({biometricEnabled:true}).where(eq(usersTable.id,id));
    assert.equal(await rotateSession(b.refreshToken,{deviceId:deviceA}),null);
    await assertCleared();
    assert.deepEqual(closed,["old","replacement"]);
    assert.deepEqual(await pushValues(otherId),["ExpoPushToken[synthetic-other-token]"]);
    // Explicit administrative revocation clears historical orphaned mappings too.
    await db.insert(pushTokensTable).values({id:"revocation-orphan-ci",userId:id,token:"ExpoPushToken[synthetic-orphan-token]"});
    await db.update(usersTable).set({expoPushToken:"ExpoPushToken[synthetic-orphan-token]"}).where(eq(usersTable.id,id));
    await revokeAllUserSessions(id,"synthetic_admin_revocation");
    await assertCleared();
    const c=await login(deviceA);
    assert.equal((await push(c.token,deviceA,"ExpoPushToken[synthetic-password-token]")).status,200);
    for(const malformed of [[],{"bad":"shape"},"short","é".repeat(37)]) {
      assert.equal((await request("/api/auth/set-password",c.token,deviceA,{currentPassword:password,newPassword:malformed})).status,400);
    }
    for(const path of ["/api/auth/set-password","/api/me/account/password"]) {
      const wrong=await request(path,c.token,deviceA,{oldPassword:"wrong-password",currentPassword:"wrong-password",newPassword:"synthetic-valid-password"});
      assert.equal(wrong.status,400);assert.equal(wrong.body.code,"CURRENT_PASSWORD_INVALID");
    }
    assert.deepEqual(await pushValues(),["ExpoPushToken[synthetic-password-token]"]);
    // Fault after password update and session revoke: everything rolls back.
    await db.execute(sql.raw("CREATE FUNCTION ci_fail_revocation_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.user_id = 'session-revoke-ci' THEN RAISE EXCEPTION 'synthetic rollback'; END IF; RETURN OLD; END; $$"));
    await db.execute(sql.raw("CREATE TRIGGER ci_fail_revocation_delete BEFORE DELETE ON push_tokens FOR EACH ROW EXECUTE FUNCTION ci_fail_revocation_delete()"));
    try {
      assert.equal((await request("/api/auth/set-password",c.token,deviceA,{currentPassword:password,newPassword:"synthetic-failure-password"})).status,500);
      assert.equal((await getUser()).password,hash);
      assert.deepEqual(await pushValues(),["ExpoPushToken[synthetic-password-token]"]);
      assert.ok(await db.query.authSessionsTable.findFirst({where:and(eq(authSessionsTable.id,sessionId(c.token)),isNull(authSessionsTable.revokedAt))}));
    } finally {
      await db.execute(sql.raw("DROP TRIGGER ci_fail_revocation_delete ON push_tokens"));
      await db.execute(sql.raw("DROP FUNCTION ci_fail_revocation_delete()"));
    }
    const attempts=Array.from({length:8},(_,i)=>({path:i%2?"/api/me/account/password":"/api/auth/set-password",newPassword:"synthetic-new-password-"+i}));
    const results=await Promise.all(attempts.map(({path,newPassword})=>request(path,c.token,deviceA,{oldPassword:password,currentPassword:password,newPassword})));
    const wins=results.flatMap((r,i)=>r.status===200?[i]:[]);
    assert.equal(wins.length,1,JSON.stringify(results.map(r=>r.status)));
    assert.ok(results.every(r=>[200,400,401,409].includes(r.status)));
    assert.ok(await bcrypt.compare(attempts[wins[0]].newPassword,(await getUser()).password!));
    await assertCleared();
    assert.equal(await rotateSession(c.refreshToken,{deviceId:deviceA}),null);
    const fresh=await login(deviceB);
    assert.equal((await push(fresh.token,deviceB,"ExpoPushToken[synthetic-final-token]")).status,200);
    const staleUser=await getUser();
    await db.update(usersTable).set({isBlocked:true}).where(eq(usersTable.id,id));
    await assert.rejects(createSession(staleUser,{deviceId:deviceA},undefined,{passwordHash:staleUser.password!}));
    await revokeAllUserSessions(id,"synthetic_block");
    await assertCleared();
    assert.deepEqual(await pushValues(otherId),["ExpoPushToken[synthetic-other-token]"]);
    console.log(JSON.stringify({competingPasswordChanges:attempts.length,winners:wins.length,rollbackVerified:true,staleDevicePreservedReplacement:true,invalidInputs:4,wrongPasswordRetainsSession:true,remoteRevocation:true,refreshMismatch:true,crossAccountIsolation:true,blockedStaleProofRejected:true}));
  } finally {
    connections.forEach(unregisterSessionConnection);
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
